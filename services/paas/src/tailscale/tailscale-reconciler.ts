import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../config/paas-config.ts";
import { createLogger } from "../util/logger.ts";
import type { ISleep } from "../util/sleep.ts";
import { UnsafeTailscaleTopology, type ITailscaleDocker } from "./tailscale-docker.ts";
import type { ITailscaleEnrollment } from "./tailscale-enrollment.ts";

export interface ITailscaleManagement {
	getStatus(): UiTailscaleStatus;
	requestRecovery(authKey: string): boolean;
}

interface GatewayConfig {
	getTailscaleClaim(): { revision: string; authKey?: string } | undefined;
	getReconciliationConfig(): ReturnType<IPaasConfig["getReconciliationConfig"]>;
}

export class TailscaleReconciler implements ITailscaleManagement {
	private readonly log = createLogger(TailscaleReconciler.name);
	private status: UiTailscaleStatus = {
		state: "disabled",
		addresses: [],
		forwardingReady: false,
		reason: "disabled",
		observedAt: undefined,
	};
	private pending = false;
	private running: Promise<void> | undefined;
	private timer: AbortController | undefined;
	private stopped = false;
	private lastEnabled: boolean | undefined;
	private failures = 0;
	private retryAt = 0;
	private recovery: string | undefined;

	constructor(
		private readonly config: GatewayConfig,
		private readonly docker: ITailscaleDocker,
		private readonly enrollment: ITailscaleEnrollment,
		private readonly networking: {
			setGatewayAddress(address: string | undefined, probe?: () => Promise<boolean>): Promise<void>;
		},
		private readonly sleep: ISleep,
		private readonly clock: () => number,
		private readonly forwardingChanged?: () => void,
		private readonly dnsStatusChanged?: () => void,
	) {}

	getStatus(): UiTailscaleStatus {
		return structuredClone(this.status);
	}

	canEnroll(): boolean {
		return !this.stopped && !this.running && !this.recovery && this.status.state === "waiting-for-key";
	}

	requestRecovery(authKey: string): boolean {
		if (
			this.stopped
			|| !this.config.getTailscaleClaim()
			|| this.status.state !== "recovery-required"
			|| this.recovery !== undefined
			|| this.running
		)
			return false;
		this.recovery = authKey;
		this.trigger();
		return true;
	}

	trigger(): void {
		if (this.stopped) return;
		this.pending = true;
		if (this.running) return;
		const enabled = this.config.getTailscaleClaim() !== undefined;
		const delay = enabled === this.lastEnabled ? this.retryAt - this.clock() : 0;
		if (delay > 0 && !this.recovery) {
			if (!this.timer) this.schedule(delay);
			return;
		}
		this.timer?.abort();
		this.timer = undefined;
		this.running = Promise.resolve()
			.then(async () => {
				this.pending = false;
				await this.run();
			})
			.finally(() => {
				this.running = undefined;
				if (this.stopped) return;
				if (this.pending) this.trigger();
				else if (this.config.getTailscaleClaim() || this.failures)
					this.schedule(this.failures ? Math.max(1, this.retryAt - this.clock()) : 30_000);
			});
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.timer?.abort();
		this.recovery = undefined;
		await this.running;
	}

	private schedule(delay: number): void {
		const timer = new AbortController();
		this.timer = timer;
		void this.sleep(delay, timer.signal).then(
			() => {
				if (timer.signal.aborted) return;
				this.timer = undefined;
				this.trigger();
			},
			() => {
				if (this.timer === timer) this.timer = undefined;
			},
		);
	}

	private async run(): Promise<void> {
		const claim = this.config.getTailscaleClaim();
		const enabled = claim !== undefined;
		if (this.lastEnabled !== enabled) {
			this.lastEnabled = enabled;
			this.failures = 0;
			this.retryAt = 0;
		}
		const recovery = this.recovery;
		this.recovery = undefined;
		const previousReason = this.status.reason;
		const previousForwarding = this.status.forwardingReady;
		const previousState = this.status.state;
		const previousAddresses = [...this.status.addresses].sort().join(",");
		const observedAt = new Date(this.clock()).toISOString();
		try {
			if (!claim) {
				const withdrawal = await Promise.allSettled([
					this.networking.setGatewayAddress(undefined),
					this.docker.remove(),
				]);
				const failure = withdrawal.find((result) => result.status === "rejected");
				if (failure) throw failure.reason;
				this.status = {
					state: "disabled",
					reason: "disabled",
					addresses: [],
					forwardingReady: false,
					observedAt,
				};
			} else {
				const { gateway, ...observed } = await this.enrollment.observe(claim, recovery);
				let forwardingReady = false;
				await this.networking.setGatewayAddress(
					gateway?.envoyAddress,
					gateway
						&& (async () => {
							forwardingReady =
								observed.state === "enrolled" && (await this.docker.forwardingReady(gateway.id));
							return forwardingReady;
						}),
				);
				this.status = { ...observed, forwardingReady, observedAt };
				if (observed.state === "enrolled" && !forwardingReady)
					this.status = { ...this.status, state: "outage", reason: "forwarding-unavailable" };
			}
		} catch (error) {
			if (claim) await this.networking.setGatewayAddress(undefined).catch(() => {});
			this.status = {
				state: "outage",
				reason: error instanceof UnsafeTailscaleTopology ? error.reason : "gateway-unavailable",
				addresses: [],
				forwardingReady: false,
				observedAt,
			};
		}
		if (previousForwarding !== this.status.forwardingReady) this.forwardingChanged?.();
		if (
			previousForwarding !== this.status.forwardingReady
			|| previousState !== this.status.state
			|| previousAddresses !== [...this.status.addresses].sort().join(",")
		)
			this.dnsStatusChanged?.();
		if (this.status.state === "outage") {
			if (previousReason !== this.status.reason)
				this.log.warn(
					{ reason: this.status.reason },
					"Tailscale gateway is degraded; reconciliation will retry",
				);
			const bounds = this.config.getReconciliationConfig();
			this.retryAt =
				this.clock()
				+ 1000
					* Math.min(
						bounds.maxRetryBackoffSeconds,
						bounds.retryBackoffSeconds * 2 ** Math.min(this.failures++, 52),
					);
		} else {
			this.failures = 0;
			this.retryAt = 0;
		}
	}
}
