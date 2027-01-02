import { createLogger } from "../util/logger.ts";
import type { IEnvoyDocker } from "./envoy-docker.ts";

export interface IEnvoyReconciler {
	trigger(checkHealth?: boolean): void;
	stop(): Promise<void>;
}

/** Coalesces Docker events while repairs and route verification are in flight. */
export class EnvoyReconciler implements IEnvoyReconciler {
	private readonly log = createLogger(EnvoyReconciler.name);
	private identity: string | undefined;
	private running: Promise<void> | undefined;
	private pending = false;
	private checkHealth = false;
	private stopped = false;

	constructor(
		private readonly docker: IEnvoyDocker,
		private readonly repaired: () => Promise<void>,
	) {}

	trigger(checkHealth = false): void {
		if (this.stopped) return;
		this.pending = true;
		this.checkHealth ||= checkHealth;
		this.start();
	}

	async stop(): Promise<void> {
		this.stopped = true;
		await this.running;
	}

	private start(): void {
		if (this.stopped || this.running || !this.pending) return;
		this.running = this.reconcile().finally(() => {
			this.running = undefined;
			this.start();
		});
	}

	private async reconcile(): Promise<void> {
		const checkHealth = this.checkHealth;
		this.pending = false;
		this.checkHealth = false;
		try {
			const identity = await this.docker.ensure({ checkHealth });
			if (identity !== this.identity && !this.stopped) {
				await this.repaired();
				this.identity = identity;
			}
		} catch (err) {
			this.log.error({ err }, "Managed Envoy reconciliation failed; will retry");
		}
	}
}
