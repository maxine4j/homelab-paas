import type { Endpoint } from "./types.ts";

export const routeBindingHeader = "x-paas-route-binding";

export const routeBinding = (id: string, endpoint: Endpoint): string =>
	`${id};v1-${endpoint.public ? "public" : "private"}${endpoint.static ? "-static" : ""}`;

export const boundEndpoint = (endpoints: Record<string, Endpoint>, hostId: string, binding: string) => {
	const entry = Object.entries(endpoints).find(
		([id, endpoint]) =>
			routeBinding(id, endpoint) === binding
			&& (id === hostId || (endpoint.primary && id.split(".").at(1) === hostId)),
	);
	return entry;
};
