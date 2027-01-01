import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";

import type { ISleep } from "../util/sleep.ts";
import type { ITailscaleDocker } from "./tailscale-docker.ts";
import type { ITailscaleStorage } from "./tailscale-storage.ts";
import type { DaemonStatus, EnrollmentRecord, GatewayEndpoint } from "./types.ts";

type Claim = { revision: string; authKey?: string };
type Observation = Pick<UiTailscaleStatus, "state" | "reason" | "addresses"> & { gateway?: GatewayEndpoint };

export interface ITailscaleEnrollment {
	observe(claim: Claim, recovery?: string): Promise<Observation>;
}

export class TailscaleEnrollment implements ITailscaleEnrollment {
	constructor(
		private readonly docker: ITailscaleDocker,
		private readonly storage: ITailscaleStorage,
		private readonly consume: (revision: string, key: string) => Promise<boolean>,
		private readonly clusterId: string,
		private readonly clock: () => number,
		private readonly archiveSuffix: () => string,
		private readonly sleep: ISleep,
	) {}

	async observe(claim: Claim, recovery?: string): Promise<Observation> {
		let record = await this.storage.readRecord();
		const hasState = await this.storage.hasState();
		const wasRegistered = record?.phase === "registered" || record?.phase === "approval";
		const missing = record?.phase === "lost" || (wasRegistered && !hasState);
		if (missing) {
			if (record?.phase !== "lost") await this.storage.writeRecord(this.record("lost", record?.nodeId));
			await this.docker.remove();
			if (!recovery) return { state: "recovery-required", reason: "identity-lost", addresses: [] };
			await this.storage.archiveState(this.archiveSuffix());
		}
		await this.storage.prepare();
		const gateway = await this.docker.ensure();
		let daemon = missing ? await this.waitForLogin(gateway.id) : await this.docker.observe(gateway.id);

		if (!record && daemon.state === "NeedsLogin" && daemon.hasNodeKey) {
			if (!this.rejected(daemon)) return { state: "outage", reason: "coordinator-unavailable", addresses: [] };
			await this.storage.writeRecord(this.record("registered", daemon.nodeId));
			return { state: "recovery-required", reason: "identity-rejected", addresses: [] };
		}
		const rejected = wasRegistered && this.rejected(daemon);
		const bootstrap = !wasRegistered && daemon.state === "NeedsLogin";
		if (recovery && (missing || rejected || (bootstrap && record?.phase === "failed"))) {
			if (!(await this.docker.coordinatorAvailable(gateway.id)))
				return { state: "outage", reason: "coordinator-unavailable", addresses: [] };
			record = await this.submit(gateway.id, recovery, !missing && (rejected || daemon.hasNodeKey));
			daemon = await this.docker.observe(gateway.id);
		} else if (bootstrap && (record === undefined || record.phase === "claiming") && claim.authKey) {
			if (!(await this.docker.coordinatorAvailable(gateway.id)))
				return { state: "outage", reason: "coordinator-unavailable", addresses: [] };
			await this.storage.writeRecord(this.record("claiming"));
			if (!(await this.consume(claim.revision, claim.authKey)))
				throw new Error("Tailscale configuration changed");
			record = await this.submit(gateway.id, claim.authKey, false);
			daemon = await this.docker.observe(gateway.id);
		}

		if (daemon.state === "NeedsMachineAuth") {
			if (record?.phase !== "approval") await this.storage.writeRecord(this.record("approval", daemon.nodeId));
			return { state: "pending-approval", reason: "device-approval", addresses: [] };
		}
		if ((record?.phase === "registered" || record?.phase === "approval") && this.rejected(daemon))
			return { state: "recovery-required", reason: "identity-rejected", addresses: [] };
		if (daemon.state === "Running" && daemon.nodeId && daemon.addresses.length && !this.rejected(daemon)) {
			if (record?.phase === "registered" && record.nodeId && record.nodeId !== daemon.nodeId) {
				await this.storage.writeRecord(this.record("lost", record.nodeId));
				await this.docker.remove();
				return { state: "recovery-required", reason: "identity-lost", addresses: [] };
			}
			if (record?.phase !== "registered" || record.nodeId !== daemon.nodeId)
				await this.storage.writeRecord(this.record("registered", daemon.nodeId));
			if (daemon.online) return { state: "enrolled", reason: "ready", addresses: daemon.addresses, gateway };
			return { state: "outage", reason: "coordinator-unavailable", addresses: daemon.addresses, gateway };
		}
		if (daemon.state !== "NeedsLogin") return { state: "outage", reason: "daemon-unavailable", addresses: [] };
		if (record?.phase === "registered" || record?.phase === "approval")
			return { state: "outage", reason: "coordinator-unavailable", addresses: [] };
		if (!record) return { state: "waiting-for-key", reason: "bootstrap-key-required", addresses: [] };
		if (record.phase === "submitted" && this.clock() < (record.settleAfter ?? Infinity))
			return { state: "enrolling", reason: "enrollment-unsettled", addresses: [] };
		if (!(await this.docker.coordinatorAvailable(gateway.id)))
			return { state: "outage", reason: "coordinator-unavailable", addresses: [] };
		if (record.phase !== "failed") await this.storage.writeRecord(this.record("failed"));
		return { state: "recovery-required", reason: "enrollment-failed", addresses: [] };
	}

	private rejected(daemon: DaemonStatus): boolean {
		return (
			(daemon.state === "NeedsLogin" && daemon.hasAuthUrl)
			|| (daemon.keyExpiry !== undefined && daemon.keyExpiry <= this.clock())
		);
	}

	private async waitForLogin(id: string): Promise<DaemonStatus> {
		for (let attempt = 0; attempt < 8; attempt++) {
			const status = await this.docker.observe(id).catch(() => undefined);
			if (status?.state === "NeedsLogin") return status;
			await this.sleep(250);
		}
		throw new Error("Tailscale daemon is not ready for recovery");
	}

	private async submit(id: string, authKey: string, reauthenticate: boolean): Promise<EnrollmentRecord> {
		const record = { ...this.record("submitted"), settleAfter: this.clock() + 60_000 };
		await this.storage.writeRecord(record);
		try {
			await this.docker.submit(id, authKey, reauthenticate);
		} catch {
			// The daemon may have accepted the key before the exec connection failed.
		}
		return record;
	}

	private record(phase: EnrollmentRecord["phase"], nodeId?: string): EnrollmentRecord {
		return { version: 1, clusterId: this.clusterId, phase, nodeId };
	}
}
