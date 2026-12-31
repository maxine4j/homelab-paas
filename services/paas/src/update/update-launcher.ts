import type { UiPaasUpdateAttempt } from "@homelab-paas/shared-contracts";

import { DockerClientError } from "../docker/docker-client.ts";
import type {
	CreateControlPlaneUpdaterOptions,
	DockerControlPlaneContainer,
	DockerControlPlaneHostConfig,
	DockerControlPlaneImage,
} from "../docker/types.ts";
import type { IVersionDiscovery } from "../releases/version-discovery.ts";
import { createLogger } from "../util/logger.ts";
import type { BootstrapSnapshot, UpdateRecovery } from "./types.ts";
import { updateImagePattern } from "./types.ts";

interface ILaunchDocker {
	inspectControlPlane(id: string): Promise<DockerControlPlaneContainer | null>;
	inspectControlPlaneImage(reference: string): Promise<DockerControlPlaneImage | null>;
	startContainer(id: string): Promise<void>;
	/** Removes without force, so a concurrent successful start cannot be removed. */
	removeContainer(id: string): Promise<void>;
	pruneUnused(): Promise<number>;
}

interface ILaunchInfrastructure {
	controlPlaneUpdaterName(): string;
	inspectControlPlaneContainer(): Promise<{ id: string }>;
	createControlPlaneUpdater(options: Omit<CreateControlPlaneUpdaterOptions, "name" | "labels">): Promise<string>;
}

interface ILaunchStore {
	readLatest(): Promise<UiPaasUpdateAttempt | undefined>;
	writeLatest(attempt: UiPaasUpdateAttempt): Promise<void>;
	readRecovery(attemptId: string): Promise<UpdateRecovery | undefined>;
}

export class UpdateLaunchError extends Error {
	constructor(
		readonly code: "active" | "ineligible" | "unavailable",
		options?: ErrorOptions,
	) {
		const messages = {
			active: "An update reservation or unresolved recovery already exists",
			ineligible: "The selected image is not the current eligible update",
			unavailable: "Control-plane update is unavailable",
		};
		super(messages[code], options);
		this.name = UpdateLaunchError.name;
	}
}

export interface IUpdateLauncher {
	/** Reserves and starts an independent helper for the currently eligible image. */
	launch(image: string): Promise<{ attemptId: string }>;
	/** Serializes host-wide Docker cleanup with admission. Undefined means cleanup was deferred. */
	pruneUnused(): Promise<number | undefined>;
}

const helperTargets = ["/etc/homelab-paas", "/var/homelab-paas", "/var/run/docker.sock"];
const neverStarted = /^0001-01-01T00:00:00(?:\.0+)?Z$/;

export class UpdateLauncher implements IUpdateLauncher {
	private readonly log = createLogger(UpdateLauncher.name);
	private gate = Promise.resolve();

	constructor(
		private readonly docker: ILaunchDocker,
		private readonly infrastructure: ILaunchInfrastructure,
		private readonly store: ILaunchStore,
		private readonly bootstrap: { snapshot(): Promise<BootstrapSnapshot> },
		private readonly versions: IVersionDiscovery,
		private readonly clusterId: string,
		private readonly createAttemptId: () => string,
		private readonly now: () => number,
	) {}

	async launch(image: string): Promise<{ attemptId: string }> {
		try {
			return await this.serialize(async () => {
				if (await this.hasReservationOrRecovery()) throw new UpdateLaunchError("active");
				await this.checkSelection(image);
				const { id } = await this.infrastructure.inspectControlPlaneContainer();
				const prior = await this.preflight(id);
				const host = this.helperHost(prior.host);
				const attemptId = this.createAttemptId();
				const startedAt = new Date(this.now()).toISOString();
				const attempt: UiPaasUpdateAttempt = {
					attemptId,
					image,
					phase: "preparing",
					startedAt,
					updatedAt: startedAt,
				};
				const helperId = await this.reserve(prior, attemptId, host);
				try {
					await this.store.writeLatest(attempt);
				} catch (cause) {
					try {
						await this.docker.removeContainer(helperId);
					} catch (err) {
						this.log.error({ err, attemptId }, "Could not release unstarted update helper");
					}
					throw cause;
				}
				try {
					await this.docker.startContainer(helperId);
				} catch (cause) {
					this.log.warn({ err: cause, attemptId }, "Could not confirm update helper start");
					try {
						if (await this.resolveStartFailure(helperId, prior.imageId, attempt)) return { attemptId };
					} catch (err) {
						this.log.error({ err, attemptId }, "Could not resolve update helper start");
					}
					throw cause;
				}
				return { attemptId };
			});
		} catch (cause) {
			if (cause instanceof UpdateLaunchError) throw cause;
			throw new UpdateLaunchError("unavailable", { cause });
		}
	}

	async pruneUnused(): Promise<number | undefined> {
		return this.serialize(async () => {
			if (await this.hasReservationOrRecovery()) return undefined;
			return this.docker.pruneUnused();
		});
	}

	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.gate.then(operation);
		this.gate = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private async hasReservationOrRecovery(): Promise<boolean> {
		// The name is the Docker reservation, including while create/start or auto-removal is in progress.
		if (await this.docker.inspectControlPlane(this.infrastructure.controlPlaneUpdaterName())) return true;
		// Read status after observing Docker absence so a helper that just exited cannot hide its last write.
		const latest = await this.store.readLatest();
		if (!latest) return false;
		if (["replacing", "checking-health", "rolling-back", "rollback-failed"].includes(latest.phase)) return true;
		return (await this.store.readRecovery(latest.attemptId)) !== undefined;
	}

	private async checkSelection(image: string): Promise<void> {
		if (!updateImagePattern.test(image)) throw new UpdateLaunchError("ineligible");
		const release = await this.versions.discover();
		if (release.status === "discovery-failed") throw new UpdateLaunchError("unavailable");
		if (release.status !== "update-available" || release.candidate.image !== image)
			throw new UpdateLaunchError("ineligible");
	}

	private async preflight(id: string): Promise<DockerControlPlaneContainer> {
		const prior = await this.docker.inspectControlPlane(id);
		const test = prior?.config.healthcheck?.test;
		if (
			!prior?.running
			|| prior.id !== id
			|| !this.hasRole(prior, "control-plane")
			|| prior.health?.status !== "healthy"
			|| !test
			|| test.length < 2
			|| (test.at(0) !== "CMD" && test.at(0) !== "CMD-SHELL")
		) {
			throw new Error("Cannot identify a healthy control plane with a Docker health check");
		}
		const snapshot = await this.bootstrap.snapshot();
		if ((await this.docker.inspectControlPlaneImage(snapshot.image))?.id !== prior.imageId)
			throw new Error("Installed pin does not resolve to the running control-plane image");
		return prior;
	}

	private helperHost(host: DockerControlPlaneHostConfig): DockerControlPlaneHostConfig {
		const binds: string[] = [];
		const mounts: NonNullable<DockerControlPlaneHostConfig["mounts"]> = [];
		for (const target of helperTargets) {
			const short = (host.binds ?? []).filter((bind) => bind.split(":").at(1) === target);
			const long = (host.mounts ?? []).filter((mount) => mount.target === target);
			if (short.length + long.length !== 1) throw new Error("Expected one bind for each updater mount");

			const bind = short.at(0);
			const mount = long.at(0);
			const flags = bind?.split(":").at(2)?.split(",") ?? [];
			if (flags.includes("Z")) throw new Error("Updater mounts must support shared SELinux access");
			if (target !== "/var/run/docker.sock" && (flags.includes("ro") || mount?.readOnly))
				throw new Error("Updater configuration and state binds must be writable");
			if (bind) binds.push(bind);
			if (mount) mounts.push(mount);
		}
		return {
			binds,
			...(mounts.length > 0 && { mounts }),
			securityOptions: host.securityOptions?.filter((option) => /^label[=:]/.test(option)),
		};
	}

	private async reserve(
		prior: DockerControlPlaneContainer,
		attemptId: string,
		host: DockerControlPlaneHostConfig,
	): Promise<string> {
		try {
			return await this.infrastructure.createControlPlaneUpdater({
				imageId: prior.imageId,
				entrypoint: ["node", "dist/update/updater-main.js"],
				args: [attemptId, this.clusterId, prior.id],
				host,
			});
		} catch (cause) {
			if (cause instanceof DockerClientError && cause.kind === "conflict")
				throw new UpdateLaunchError("active", { cause });
			throw cause;
		}
	}

	private async resolveStartFailure(
		helperId: string,
		imageId: string,
		attempt: UiPaasUpdateAttempt,
	): Promise<boolean> {
		const name = this.infrastructure.controlPlaneUpdaterName();
		const helper = await this.docker.inspectControlPlane(name);
		if (helper) {
			if (
				helper.id !== helperId
				|| helper.name !== name
				|| helper.imageId !== imageId
				|| !this.hasRole(helper, "control-plane-updater")
			)
				throw new Error("Update reservation identity changed after start request");
			if (helper.running || !neverStarted.test(helper.startedAt)) return true;
			// Removing by ID without force also rules out a start that wins the race with this inspection.
			await this.docker.removeContainer(helperId);
		}
		const latest = await this.store.readLatest();
		if (latest?.attemptId !== attempt.attemptId) throw new Error("Update attempt changed after start request");
		if (latest.phase !== "preparing") return true;
		await this.store.writeLatest({
			...attempt,
			phase: "failed",
			failureCode: "launch-failed",
			updatedAt: new Date(Math.max(Date.parse(attempt.updatedAt), this.now())).toISOString(),
		});
		return false;
	}

	private hasRole(container: DockerControlPlaneContainer, role: string): boolean {
		return (
			container.config.labels?.["homelab-paas.cluster"] === this.clusterId
			&& container.config.labels["homelab-paas.role"] === role
		);
	}
}
