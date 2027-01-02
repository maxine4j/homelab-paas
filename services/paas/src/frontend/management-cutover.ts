import type { IngressNetwork, UiManagementCutover } from "@homelab-paas/shared-contracts";

import { ConfigEditError } from "../config/paas-config.ts";
import type { ManagementSession } from "../ingress/auth/types.ts";
import { managementProbePath } from "../ingress/platform-http.ts";
import type { PlatformAuthority, PlatformIngress } from "../ingress/types.ts";
import type { CutoverAttempt } from "./types.ts";

interface CutoverConfig {
	getRevision(): string;
	saveManagementNetwork(revision: string, network: IngressNetwork, claimProof: () => boolean): Promise<void>;
}

interface CutoverNetworking {
	isGatewayReady(): boolean;
	applyManagementCutover(
		target: IngressNetwork,
		save: () => Promise<void>,
		handoff: () => Promise<void>,
	): Promise<void>;
}

export interface IManagementCutover {
	prepare(session: ManagementSession, revision: string, network: IngressNetwork): UiManagementCutover;
	prove(attemptId: string, session: ManagementSession, source: string, probe: PlatformAuthority): boolean;
	apply(attemptId: string, session: () => ManagementSession | undefined, handoff: () => Promise<void>): Promise<void>;
}

export class ManagementCutover implements IManagementCutover {
	private readonly attempts = new Map<string, CutoverAttempt>();

	constructor(
		private readonly config: CutoverConfig,
		private readonly networking: CutoverNetworking,
		private readonly ingress: () => PlatformIngress,
		private readonly clock: () => number,
		private readonly randomId: () => string,
	) {}

	prepare(session: ManagementSession, revision: string, network: IngressNetwork): UiManagementCutover {
		const { management, probe } = this.ingress();
		const now = this.clock();
		for (const [id, attempt] of this.attempts) {
			if (attempt.expiresAt <= now) this.attempts.delete(id);
		}
		if (
			!session.sessionId
			|| !management
			|| probe?.network !== network
			|| network === management.network
			|| revision !== this.config.getRevision()
			|| this.attempts.size >= 256
			|| (network === "tailscale" && !this.networking.isGatewayReady())
		)
			throw new ConfigEditError("conflict");
		const attemptId = this.randomId();
		const expiresAt = now + 120_000;
		const targetOrigin = new URL(management.origin);
		targetOrigin.port = new URL(probe.origin).port;
		this.attempts.set(attemptId, {
			sessionId: session.sessionId,
			source: management,
			probe,
			revision,
			expiresAt,
			proved: false,
		});
		return {
			attemptId,
			expiresAt,
			network,
			targetOrigin: targetOrigin.origin,
			probeUrl: probe.origin + managementProbePath,
		};
	}

	prove(attemptId: string, session: ManagementSession, source: string, probe: PlatformAuthority): boolean {
		const attempt = this.attempts.get(attemptId);
		if (
			!attempt
			|| attempt.proved
			|| probe !== attempt.probe
			|| source !== attempt.source.origin
			|| !this.valid(attempt, session)
		)
			return false;
		attempt.proved = true;
		return true;
	}

	apply(
		attemptId: string,
		session: () => ManagementSession | undefined,
		handoff: () => Promise<void>,
	): Promise<void> {
		const attempt = this.attempts.get(attemptId);
		if (!attempt?.proved || !this.valid(attempt, session())) throw new ConfigEditError("conflict");
		return this.networking.applyManagementCutover(
			attempt.probe.network,
			() =>
				this.config.saveManagementNetwork(attempt.revision, attempt.probe.network, () => {
					if (this.attempts.get(attemptId) !== attempt || !this.valid(attempt, session())) return false;
					return this.attempts.delete(attemptId);
				}),
			handoff,
		);
	}

	private valid(attempt: CutoverAttempt, session: ManagementSession | undefined): boolean {
		const { management, probe } = this.ingress();
		return (
			session?.sessionId === attempt.sessionId
			&& this.clock() < attempt.expiresAt
			&& management === attempt.source
			&& probe === attempt.probe
			&& this.config.getRevision() === attempt.revision
			&& (probe.network !== "tailscale" || this.networking.isGatewayReady())
		);
	}
}
