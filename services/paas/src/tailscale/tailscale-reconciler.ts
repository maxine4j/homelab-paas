import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../config/paas-config.ts";
import { createLogger } from "../util/logger.ts";
import type { ISleep } from "../util/sleep.ts";
import { UnsafeTailscaleTopology, type ITailscaleDocker } from "./tailscale-docker.ts";
import type { ITailscaleEnrollment } from "./tailscale-enrollment.ts";

export interface ITailscaleManagement {
	getStatus(): UiTailscaleStatus;
}

interface GatewayConfig {
	getReconciliationConfig(): ReturnType<IPaasConfig["getReconciliationConfig"]>;
}

export class TailscaleReconciler implements ITailscaleManagement {
	private readonly log = createLogger(TailscaleReconciler.name);
	private status: UiTailscaleStatus = {
		state: "outage",
		addresses: [],
		forwardingReady: false,
		reason: "gateway-unavailable",
		observedAt: undefined,
	};
	private pending = false;
	private running: Promise<void> | undefined;
	private timer: AbortController | undefined;
	private stopped = false;
	private failures = 0;
	private retryAt = 0;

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

	trigger(): void {
		if (this.stopped) return;
		this.pending = true;
		if (this.running) return;
		const delay = this.retryAt - this.clock();
		if (delay > 0) {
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
				else if (this.failures) this.schedule(Math.max(1, this.retryAt - this.clock()));
				else
					this.schedule(
						["waiting-for-key", "enrolling", "pending-approval"].includes(this.status.state)
							? 2_000
							: 15_000,
					);
			});
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.timer?.abort();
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
		const previousReason = this.status.reason;
		const previousForwarding = this.status.forwardingReady;
		const previousState = this.status.state;
		const previousAddresses = [...this.status.addresses].sort().join(",");
		const observedAt = new Date(this.clock()).toISOString();
		try {
			const { gateway, ...observed } = await this.enrollment.observe(() => {
				this.status = {
					state: "enrolling",
					reason: "enrollment-unsettled",
					addresses: [],
					forwardingReady: false,
					observedAt,
				};
			});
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
		} catch (error) {
			await this.networking.setGatewayAddress(undefined).catch(() => {});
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
