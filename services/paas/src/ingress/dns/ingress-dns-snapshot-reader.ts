import { isDeepStrictEqual } from "node:util";

import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../../config/paas-config.ts";
import type { ConfirmedIngressRoutes, Endpoint } from "../../reconciler/networking/types.ts";
import { resourceHostnames } from "../ingress-hostnames.ts";
import type { IIngressDnsPolicy } from "./ingress-dns-policy.ts";
import type { IPublicIngressClient } from "./public-ingress-client.ts";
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
		private readonly publicIngress: IPublicIngressClient,
	) {}

	async read(): Promise<IngressDnsSnapshot | undefined> {
		const revision = this.config.getRevision();
		const confirmed = this.confirmed();
		const management = confirmed?.platform?.management;
		if (!confirmed || !management) return undefined;
		const services = this.config.getServices();
		const paused = new Set<string>();
		for (const service of Object.keys(services)) {
			if (await this.isPaused(service)) paused.add(service);
		}
		const effective = await this.effective();
		const isCurrent = () => confirmed.isCurrent() && this.config.getRevision() === revision;
		if (!isCurrent() || !isDeepStrictEqual(effective, confirmed.routes)) return undefined;
		const ingress = this.config.getIngressConfig();
		const tls = this.config.getTlsConfig();
		const auth = confirmed.platform?.auth;
		const routes = Object.fromEntries(Object.entries(effective).filter(([, endpoint]) => !endpoint.auth || auth));
		const publicPlatform = [auth, management].find((host) => host?.network === "internet");
		const publicResource = Object.entries(routes).find(([, endpoint]) => endpoint.network === "internet");
		const publicHost = publicPlatform
			? new URL(publicPlatform.origin).hostname
			: publicResource && resourceHostnames(...publicResource, ingress.baseDomain)[0];
		const automatic = tls?.dns.reconcileIngress === true;
		const publicIngressTarget = automatic
			? (tls.dns.publicIngressTarget
				?? (publicHost && ingress.httpsPort
					? await this.publicIngress.discover(publicHost, ingress.httpsPort)
					: undefined))
			: undefined;
		if (!isCurrent()) return undefined;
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
			isCurrent,
			intent: this.policy.project({
				baseDomain: ingress.baseDomain,
				managementNetwork: management.network,
				authNetwork: auth?.network,
				routes,
				expected,
				pausedOrRemoved: (service) => paused.has(service) || !Object.hasOwn(services, service),
				gateway,
				addresses: status.addresses,
				enabled: tls?.dns.reconcileTailscale === true,
				automatic,
				publicIngressTarget,
			}),
		};
	}
}
