import type { UiPaasUpdateAttempt, UiPaasUpdateFailureCode, UiPaasUpdatePhase } from "@homelab-paas/shared-contracts";
import { z } from "zod";

import { DockerClientError } from "../docker/docker-client.ts";
import type {
	DockerControlPlaneConfig,
	DockerControlPlaneContainer,
	DockerControlPlaneImage,
} from "../docker/types.ts";
import { createLogger } from "../util/logger.ts";
import type { ISleep } from "../util/sleep.ts";
import { parseYaml } from "../util/yaml.ts";
import { BootstrapStoreError, type IBootstrapStore } from "./bootstrap-store.ts";
import type { IContainerHealth } from "./container-health.ts";
import type { BootstrapSnapshot } from "./types.ts";
import type { IUpdateStore } from "./update-store.ts";

interface IUpdateDocker {
	inspectControlPlane(id: string): Promise<DockerControlPlaneContainer | null>;
	inspectControlPlaneImage(reference: string): Promise<DockerControlPlaneImage | null>;
	pullImage(reference: string): Promise<void>;
	stopContainer(id: string, timeoutSeconds: number): Promise<void>;
	renameContainer(id: string, name: string): Promise<void>;
	startContainer(id: string): Promise<void>;
	removeContainer(id: string): Promise<void>;
}

interface IReplacement {
	createControlPlaneReplacement(
		previous: DockerControlPlaneContainer,
		oldImage: DockerControlPlaneImage,
		image: string,
		explicit: DockerControlPlaneConfig,
	): Promise<string>;
}

interface Reservation {
	attemptId: string;
	clusterId: string;
	priorId: string;
	helperHostname: string;
}

interface Replacement {
	prior: DockerControlPlaneContainer;
	snapshot: BootstrapSnapshot;
	retiredName: string;
	imageId: string;
	candidateId?: string;
	createRequested: boolean;
}

const attemptLabel = "homelab-paas.update-attempt";
const bootstrapService = z.object({ services: z.object({ paas: z.record(z.string(), z.unknown()) }) });
const overrideKeys = {
	command: "command",
	entrypoint: "entrypoint",
	user: "user",
	workingDirectory: "working_dir",
	stopSignal: "stop_signal",
	stopTimeout: "stop_grace_period",
} as const;
const healthcheckKeys = {
	test: "test",
	interval: "interval",
	timeout: "timeout",
	retries: "retries",
	startPeriod: "start_period",
	startInterval: "start_interval",
} as const;

export interface IUpdateRunner {
	/** Executes the matching reserved attempt and persists its outcome before exiting. */
	run(reservation: Reservation): Promise<UiPaasUpdatePhase>;
}

export class UpdateRunner implements IUpdateRunner {
	private readonly log = createLogger(UpdateRunner.name);

	constructor(
		private readonly docker: IUpdateDocker,
		private readonly prepareReplacement: (
			clusterId: string,
			prior: DockerControlPlaneContainer,
		) => Promise<IReplacement>,
		private readonly store: Pick<
			IUpdateStore,
			"readLatest" | "writeLatest" | "writeRecovery" | "removeRecovery" | "isReleased" | "removeRelease"
		>,
		private readonly bootstrap: IBootstrapStore,
		private readonly health: IContainerHealth,
		private readonly now: () => number,
		private readonly sleep: ISleep,
	) {}

	async run(reservation: Reservation): Promise<UiPaasUpdatePhase> {
		const attempt = await this.store.readLatest();
		if (!attempt || attempt.attemptId !== reservation.attemptId || attempt.phase !== "preparing")
			throw new Error("Updater does not match the reserved attempt");
		const helperName = `paas-${reservation.clusterId}-control-plane-updater`;
		const helper = await this.docker.inspectControlPlane(helperName);
		if (
			!helper?.running
			|| helper.name !== helperName
			|| helper.id.slice(0, 12) !== reservation.helperHostname
			|| !this.hasRole(helper, reservation.clusterId, "control-plane-updater")
		) {
			throw new Error("Updater container does not hold the reservation");
		}

		let replacement: Replacement | undefined;
		let recoveryWritten = false;
		let failure: UiPaasUpdateFailureCode = "launch-failed";
		try {
			await this.waitForRelease(attempt.attemptId);
			failure = "docker-unavailable";
			const prior = await this.inspectPrior(reservation, helper.imageId);
			const oldImage = await this.docker.inspectControlPlaneImage(prior.imageId);
			if (oldImage?.id !== prior.imageId) throw new Error("Prior control-plane image is unavailable");
			const replacer = await this.prepareReplacement(reservation.clusterId, prior);
			failure = "bootstrap-unavailable";
			const snapshot = await this.bootstrap.snapshot();
			const explicit = this.explicitOverrides(snapshot, prior.config, attempt.attemptId);
			if ((await this.docker.inspectControlPlaneImage(snapshot.image))?.id !== prior.imageId)
				throw new Error("Installed pin does not resolve to the running control-plane image");

			failure = "storage-failed";
			await this.store.writeRecovery(attempt.attemptId, {
				priorContainerId: prior.id,
				priorImageId: prior.imageId,
				priorContainerName: prior.name,
				bootstrapBytes: snapshot.bytes,
			});
			recoveryWritten = true;
			await this.record(attempt, "pulling");
			failure = "pull-failed";
			await this.docker.pullImage(attempt.image);
			const selected = await this.docker.inspectControlPlaneImage(attempt.image);
			if (!selected) throw new Error("Pulled control-plane image is unavailable");

			failure = "docker-unavailable";
			const current = await this.inspectPrior(reservation, prior.imageId);
			if (current.name !== prior.name || current.startedAt !== prior.startedAt)
				throw new Error("Control-plane identity changed after snapshot");
			failure = "bootstrap-changed";
			if (!Buffer.from(snapshot.bytes).equals((await this.bootstrap.snapshot()).bytes))
				throw new Error("Installed bootstrap changed after snapshot");
			failure = "storage-failed";
			await this.record(attempt, "replacing");
			replacement = {
				prior: current,
				snapshot,
				retiredName: `paas-${reservation.clusterId}-retired-${attempt.attemptId}`,
				imageId: selected.id,
				createRequested: false,
			};
			failure = "stop-failed";
			await this.docker.stopContainer(current.id, this.stopTimeout(current));
			failure = "rename-failed";
			await this.docker.renameContainer(current.id, replacement.retiredName);
			failure = "create-failed";
			replacement.createRequested = true;
			replacement.candidateId = await replacer.createControlPlaneReplacement(
				current,
				oldImage,
				attempt.image,
				explicit,
			);
			failure = "start-failed";
			await this.docker.startContainer(replacement.candidateId);
			failure = "storage-failed";
			await this.record(attempt, "checking-health");
			failure = "health-failed";
			const healthFailure = await this.health.wait(replacement.candidateId, selected.id);
			if (healthFailure) {
				failure = healthFailure;
				throw new Error("Replacement did not pass Docker health");
			}
			failure = "bootstrap-write-failed";
			await this.bootstrap.writePin(snapshot.bytes, attempt.image);
			failure = "storage-failed";
			await this.record(attempt, "succeeded");
		} catch (err) {
			if (err instanceof BootstrapStoreError && err.code === "changed") failure = "bootstrap-changed";
			this.log.error({ err, attemptId: attempt.attemptId, failure }, "Control-plane update failed");
			if (replacement) return this.rollback(attempt, replacement, failure);
			await this.record(attempt, "failed", failure);
			if (failure === "launch-failed") await this.store.removeRelease(attempt.attemptId);
			if (recoveryWritten) await this.cleanRecovery(attempt);
			return "failed";
		}

		// The pin and terminal status are committed. Keep recovery information if retirement cleanup fails.
		try {
			await this.docker.removeContainer(replacement.prior.id);
			await this.cleanRecovery(attempt);
		} catch (err) {
			this.log.error({ err, attemptId: attempt.attemptId }, "Could not remove retired control plane");
		}
		return "succeeded";
	}

	private async waitForRelease(attemptId: string): Promise<void> {
		const deadline = this.now() + 30_000;
		while (this.now() < deadline) {
			if ((await this.store.isReleased(attemptId)) && this.now() < deadline) {
				await this.store.removeRelease(attemptId);
				return;
			}
			const remaining = deadline - this.now();
			if (remaining > 0) await this.sleep(Math.min(100, remaining));
		}
		throw new Error("Update acceptance was not released before the deadline");
	}

	private async rollback(
		attempt: UiPaasUpdateAttempt,
		replacement: Replacement,
		failure: UiPaasUpdateFailureCode,
	): Promise<UiPaasUpdatePhase> {
		try {
			await this.record(attempt, "rolling-back", failure);
		} catch (err) {
			this.log.error({ err, attemptId: attempt.attemptId }, "Could not record rollback progress");
		}
		let candidateRemoved = false;
		let containerRestored = false;
		let pinRestored = false;
		let alreadyHealthy = false;
		const { prior, snapshot } = replacement;
		try {
			await this.removeCandidate(attempt, replacement);
			candidateRemoved = true;
		} catch (err) {
			this.log.error({ err, attemptId: attempt.attemptId }, "Could not remove update candidate");
		}
		try {
			const old = await this.docker.inspectControlPlane(prior.id);
			if (
				!old
				|| old.id !== prior.id
				|| old.imageId !== prior.imageId
				|| (old.name !== prior.name && old.name !== replacement.retiredName)
			)
				throw new Error("Prior control plane cannot be identified for rollback");
			if (old.name !== prior.name) await this.docker.renameContainer(prior.id, prior.name);
			alreadyHealthy = old.running && old.startedAt === prior.startedAt && old.health?.status === "healthy";
			if (!alreadyHealthy) await this.docker.startContainer(prior.id);
			containerRestored = true;
		} catch (err) {
			this.log.error({ err, attemptId: attempt.attemptId }, "Could not restart prior control plane");
		}
		try {
			await this.bootstrap.restore(snapshot.bytes, attempt.image);
			pinRestored = true;
		} catch (err) {
			this.log.error({ err, attemptId: attempt.attemptId }, "Could not restore prior bootstrap pin");
		}
		if (containerRestored && !alreadyHealthy) {
			try {
				containerRestored = !(await this.health.wait(prior.id, prior.imageId));
			} catch (err) {
				containerRestored = false;
				this.log.error({ err, attemptId: attempt.attemptId }, "Could not verify prior control-plane health");
			}
		}
		if (!candidateRemoved || !containerRestored || !pinRestored) {
			await this.record(attempt, "rollback-failed", "restore-failed");
			return "rollback-failed";
		}
		await this.record(attempt, "rolled-back", failure);
		await this.cleanRecovery(attempt);
		return "rolled-back";
	}

	private async removeCandidate(attempt: UiPaasUpdateAttempt, replacement: Replacement): Promise<void> {
		let id = replacement.candidateId;
		if (!id && replacement.createRequested) {
			// A create request can have committed even if its response timed out.
			const candidate = await this.docker.inspectControlPlane(replacement.prior.name);
			if (
				candidate
				&& candidate.id !== replacement.prior.id
				&& candidate.imageId === replacement.imageId
				&& candidate.config.labels?.[attemptLabel] === attempt.attemptId
			)
				id = candidate.id;
		}
		if (!id) return;
		try {
			await this.docker.stopContainer(id, this.stopTimeout(replacement.prior));
			await this.docker.removeContainer(id);
		} catch (err) {
			if (!(err instanceof DockerClientError && err.kind === "not-found")) throw err;
		}
	}

	private async inspectPrior(reservation: Reservation, imageId: string): Promise<DockerControlPlaneContainer> {
		const prior = await this.docker.inspectControlPlane(reservation.priorId);
		if (
			!prior?.running
			|| prior.id !== reservation.priorId
			|| prior.imageId !== imageId
			|| prior.health?.status !== "healthy"
			|| !this.hasRole(prior, reservation.clusterId, "control-plane")
		) {
			throw new Error("Running control plane no longer matches the reservation");
		}
		return prior;
	}

	private hasRole(container: DockerControlPlaneContainer, clusterId: string, role: string): boolean {
		return (
			container.config.labels?.["homelab-paas.cluster"] === clusterId
			&& container.config.labels["homelab-paas.role"] === role
		);
	}

	private explicitOverrides(
		snapshot: BootstrapSnapshot,
		effective: DockerControlPlaneConfig,
		attemptId: string,
	): DockerControlPlaneConfig {
		const service = bootstrapService.parse(
			parseYaml(Buffer.from(snapshot.bytes).toString("utf8"), "docker-compose.yaml"),
		).services.paas;
		const overrides = Object.fromEntries(
			Object.entries(overrideKeys)
				.filter(([, composeKey]) => service[composeKey] != null)
				.map(([key]) => [key, effective[key as keyof typeof overrideKeys]]),
		);
		const keys = (raw: unknown): string[] => {
			if (Array.isArray(raw))
				return z
					.array(z.string())
					.parse(raw)
					.map((entry) => entry.split("=", 1)[0] ?? "");
			return Object.keys(z.record(z.string(), z.unknown()).parse(raw ?? {}));
		};
		const health = keys(service["healthcheck"]);
		const labels = new Set(keys(service["labels"]));
		return {
			...overrides,
			env: Object.fromEntries(keys(service["environment"]).map((key) => [key, effective.env?.[key]])),
			labels: {
				...Object.fromEntries(Object.entries(effective.labels ?? {}).filter(([key]) => labels.has(key))),
				[attemptLabel]: attemptId,
			},
			healthcheck: Object.fromEntries(
				Object.entries(healthcheckKeys)
					.filter(([, composeKey]) => health.includes(composeKey))
					.map(([key]) => [key, effective.healthcheck?.[key as keyof typeof healthcheckKeys]]),
			),
		};
	}

	private stopTimeout(container: DockerControlPlaneContainer): number {
		const timeout = container.config.stopTimeout ?? 10;
		return timeout >= 0 ? timeout : 10;
	}

	private async record(
		attempt: UiPaasUpdateAttempt,
		phase: UiPaasUpdatePhase,
		failureCode?: UiPaasUpdateFailureCode,
	): Promise<void> {
		const updatedAt = new Date(Math.max(Date.parse(attempt.startedAt), this.now())).toISOString();
		await this.store.writeLatest({ ...attempt, phase, updatedAt, failureCode });
		if (phase === "succeeded" || phase === "rolled-back")
			this.log.info({ attemptId: attempt.attemptId, phase }, "Control-plane update outcome");
	}

	private async cleanRecovery(attempt: UiPaasUpdateAttempt): Promise<void> {
		try {
			await this.store.removeRecovery(attempt.attemptId);
		} catch (err) {
			this.log.error({ err, attemptId: attempt.attemptId }, "Could not remove update recovery record");
		}
	}
}
