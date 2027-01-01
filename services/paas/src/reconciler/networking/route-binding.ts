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
	port: number,
	defaultPort: number,
): string | undefined => {
	const authority = host.toLowerCase();
	const portSuffix = `:${port}`;
	const hostname = authority.endsWith(portSuffix)
		? authority.slice(0, -portSuffix.length)
		: port === defaultPort
			? authority
			: undefined;
	const domainSuffix = `.${baseDomain}`;
	if (!hostname?.endsWith(domainSuffix)) return undefined;
	const identity = hostname.slice(0, -domainSuffix.length);
	const parts = identity.split(".");
	return identity !== "auth"
		&& parts.length <= 2
		&& parts.every((part) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(part))
		? identity
		: undefined;
};
