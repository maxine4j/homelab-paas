import { isDeepStrictEqual } from "node:util";

import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../../config/paas-config.ts";
import type { ConfirmedIngressRoutes, Endpoint } from "../../reconciler/networking/types.ts";
import { INGRESS_HTTPS_PORT, resourceHostnames } from "../ingress-hostnames.ts";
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
		private readonly gatewayStatus: () => UiTailscaleStatus,
		private readonly publicIngress: IPublicIngressClient,
	) {}

	async read(): Promise<IngressDnsSnapshot | undefined> {
		const revision = this.config.getRevision();
		const confirmed = this.confirmed();
		if (!confirmed) return undefined;
		const services = this.config.getServices();
		const paused = new Set<string>();
		for (const service of Object.keys(services)) {
			if (await this.isPaused(service)) paused.add(service);
		}
		const effective = await this.effective();
		const isCurrent = () => confirmed.isCurrent() && this.config.getRevision() === revision;
		if (!isCurrent() || !isDeepStrictEqual(effective, confirmed.routes)) return undefined;
		const pausedOrRemoved = (serviceId: string) => paused.has(serviceId) || !Object.hasOwn(services, serviceId);
		const { baseDomain } = this.config.getIngressConfig();
		const publicResource = Object.entries(effective).find(([id, endpoint]) => {
			const serviceId = id.split(".").at(1);
			return endpoint.network === "internet" && serviceId !== undefined && !pausedOrRemoved(serviceId);
		});
		const publicIngressTarget =
			this.config.getDnsConfig().publicIngressTarget
			?? (publicResource
				? await this.publicIngress.discover(
						resourceHostnames(...publicResource, baseDomain)[0],
						INGRESS_HTTPS_PORT,
					)
				: undefined);
		if (!isCurrent()) return undefined;
		const status = this.gatewayStatus();
		const gatewayReady = status.state === "enrolled" && status.forwardingReady && confirmed.gatewayReady;
		return {
			isCurrent,
			intent: this.policy.project({
				baseDomain,
				routes: effective,
				expected: confirmed.expected,
				pausedOrRemoved,
				gatewayReady,
				addresses: status.addresses,
				publicIngressTarget,
			}),
		};
	}
}
