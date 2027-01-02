import type { IngressNetwork } from "@homelab-paas/shared-contracts";

import type { Endpoint } from "../reconciler/networking/types.ts";

export const INGRESS_HTTP_PORT = 80;
export const INGRESS_HTTPS_PORT = 443;

export const ingressDomain = (baseDomain: string, network: IngressNetwork): string =>
	`${network === "tailscale" ? "internal" : "public"}.${baseDomain}`;

export const serviceHostname = (serviceId: string, baseDomain: string, network: IngressNetwork): string =>
	`${serviceId}.${ingressDomain(baseDomain, network)}`;

export const resourceHostnames = (
	id: string,
	endpoint: Pick<Endpoint, "primary" | "network">,
	baseDomain: string,
): [string, string] | [string] => {
	const [resourceId, serviceId] = id.split(".");
	if (!resourceId || !serviceId) throw new Error("Expected a resource-scoped ingress route ID");
	const resource = `${resourceId}--${serviceHostname(serviceId, baseDomain, endpoint.network)}`;
	return endpoint.primary ? [resource, serviceHostname(serviceId, baseDomain, endpoint.network)] : [resource];
};

export const authHostname = (baseDomain: string, network: IngressNetwork): string =>
	serviceHostname("auth", baseDomain, network);

export const managementHostname = (baseDomain: string): string => serviceHostname("paas", baseDomain, "tailscale");
