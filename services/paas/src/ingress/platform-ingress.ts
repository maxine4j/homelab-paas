import type { IngressNetwork } from "@homelab-paas/shared-contracts";
import { maxPasskeyDestinationLength } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../config/paas-config.ts";
import type { Endpoint } from "../reconciler/networking/types.ts";
import { authHostname, managementHostname, resourceHostnames } from "./ingress-hostnames.ts";
import type { PlatformAuthority, PlatformIngress } from "./types.ts";

const authority = (host: string, network: IngressNetwork): PlatformAuthority => ({
	network,
	authority: host,
	origin: `https://${host}`,
});

export const selectPlatformIngress = (
	config: IPaasConfig,
	routes: Readonly<Record<string, Endpoint>>,
): PlatformIngress => {
	const { baseDomain } = config.getIngressConfig();
	const services = config.getServices();
	const publicLogin = Object.entries(routes).some(([id, route]) => {
		const serviceId = id.split(".").at(1);
		return (
			route.network === "internet" && route.auth && serviceId !== undefined && Object.hasOwn(services, serviceId)
		);
	});
	return {
		management: authority(managementHostname(baseDomain), "tailscale"),
		internalAuth: authority(authHostname(baseDomain, "tailscale"), "tailscale"),
		publicAuth: publicLogin ? authority(authHostname(baseDomain, "internet"), "internet") : undefined,
	};
};

export const validIngressReturn = (
	value: unknown,
	config: IPaasConfig,
	network: IngressNetwork,
	routes: Readonly<Record<string, Endpoint>>,
): string | undefined => {
	if (typeof value !== "string" || value.length > maxPasskeyDestinationLength || /[\\\s\p{Cc}]/u.test(value))
		return undefined;
	const url = URL.parse(value);
	const requestedOrigin = /^https:\/\/([^/?#]+)/.exec(value)?.[0];
	if (!url || url.origin !== requestedOrigin || url.protocol !== "https:" || url.username || url.password)
		return undefined;
	const { baseDomain } = config.getIngressConfig();
	const services = config.getServices();
	const matches = Object.entries(routes).some(([id, endpoint]) => {
		const serviceId = id.split(".").at(1);
		return (
			endpoint.network === network
			&& endpoint.auth
			&& serviceId !== undefined
			&& Object.hasOwn(services, serviceId)
			&& resourceHostnames(id, endpoint, baseDomain).includes(url.host)
		);
	});
	return matches ? url.href : undefined;
};
