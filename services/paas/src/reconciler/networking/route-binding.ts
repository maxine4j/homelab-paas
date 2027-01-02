import { resourceIdSchema, serviceIdSchema } from "@homelab-paas/shared-contracts";

import { INGRESS_HTTPS_PORT, ingressDomain } from "../../ingress/ingress-hostnames.ts";
import type { Endpoint } from "./types.ts";

export const routeBindingHeader = "x-paas-route-binding";

export const routeBinding = (id: string, endpoint: Endpoint): string =>
	`${id};v2-${endpoint.network}-${endpoint.auth ? "session" : "anonymous"}-${endpoint.static ? "static" : "web"}`;

export const boundEndpoint = (
	endpoints: Record<string, Endpoint>,
	hostId: string,
	binding: string,
	network: Endpoint["network"],
) => {
	const entry = Object.entries(endpoints).find(
		([id, endpoint]) =>
			endpoint.network === network
			&& routeBinding(id, endpoint) === binding
			&& (id === hostId || (endpoint.primary && id.split(".").at(1) === hostId)),
	);
	return entry;
};

export const workloadHostId = (
	host: string,
	baseDomain: string,
	network: Endpoint["network"],
): string | undefined => {
	const portSuffix = `:${INGRESS_HTTPS_PORT}`;
	const hostname = host.endsWith(portSuffix) ? host.slice(0, -portSuffix.length) : host;
	const domainSuffix = `.${ingressDomain(baseDomain, network)}`;
	if (!hostname.endsWith(domainSuffix)) return undefined;
	const identity = hostname.slice(0, -domainSuffix.length);
	const parts = identity.split("--");
	if (parts.length === 1) return serviceIdSchema.safeParse(identity).success ? identity : undefined;
	const [resource, service] = parts;
	return parts.length === 2 && resourceIdSchema.safeParse(resource).success && serviceIdSchema.safeParse(service).success
		? `${resource}.${service}`
		: undefined;
};
