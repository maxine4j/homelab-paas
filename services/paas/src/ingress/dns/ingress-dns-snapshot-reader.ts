import { isDeepStrictEqual } from "node:util";

import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../../config/paas-config.ts";
import type { ConfirmedIngressRoutes, Endpoint } from "../../reconciler/networking/types.ts";
import type { IIngressDnsPolicy } from "./ingress-dns-policy.ts";
import type { IngressDnsSnapshot } from "./types.ts";

export interface IIngressDnsSnapshotReader {
	/** Returns undefined when routing or the effective endpoint inventory is uncertain. */
	read(): Promise<IngressDnsSnapshot | undefined>;
}

export class IngressDnsSnapshotReader implements IIngressDnsSnapshotReader {
	constructor(
		private readonly config: IPaasConfig,
		private readonly policy: IIngressDnsPolicy,
		private readonly confirmed: () => ConfirmedIngressRoutes | undefined,
		private readonly effective: () => Promise<Record<string, Endpoint>>,
		private readonly isPaused: (serviceId: string) => Promise<boolean>,
		private readonly gatewayEnabled: () => boolean,
		private readonly gatewayStatus: () => UiTailscaleStatus,
	) {}

	async read(): Promise<IngressDnsSnapshot | undefined> {
		const confirmed = this.confirmed();
		if (!confirmed) return undefined;
		const services = this.config.getServices();
		const paused = new Set<string>();
		for (const service of Object.keys(services)) {
			if (await this.isPaused(service)) paused.add(service);
		}
		const effective = await this.effective();
		if (!confirmed.isCurrent() || !isDeepStrictEqual(effective, confirmed.routes)) return undefined;
		const ingress = this.config.getIngressConfig();
		const tls = this.config.getTlsConfig();
		const authEnabled = Boolean(ingress.httpsPort && tls && this.config.getAuthConfig());
		const status = this.gatewayStatus();
		const gateway = this.gatewayEnabled()
			? status.state === "enrolled" && status.forwardingReady && confirmed.gatewayReady
				? "ready"
				: "uncertain"
			: confirmed.gatewayReady
				? "uncertain"
				: "disabled";
		const expected = new Map([...confirmed.expected].filter(([service]) => Object.hasOwn(services, service)));
		return {
			isCurrent: confirmed.isCurrent,
			intent: this.policy.project({
				baseDomain: ingress.baseDomain,
				managementNetwork: ingress.management.network,
				authEnabled,
				routes: Object.fromEntries(
					Object.entries(effective).filter(([, endpoint]) => !endpoint.auth || authEnabled),
				),
				expected,
				pausedOrRemoved: (service) => paused.has(service) || !Object.hasOwn(services, service),
				gateway,
				addresses: status.addresses,
				enabled: tls?.dns.reconcileTailscale === true,
			}),
		};
	}
}
