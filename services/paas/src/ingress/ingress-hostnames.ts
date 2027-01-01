import type { Endpoint } from "../reconciler/networking/types.ts";

export const resourceHostnames = (
	id: string,
	endpoint: Pick<Endpoint, "primary">,
	baseDomain: string,
): [string, string] | [string] => {
	const serviceId = id.split(".").at(1);
	const resource = `${id}.${baseDomain}`;
	return serviceId && endpoint.primary ? [resource, `${serviceId}.${baseDomain}`] : [resource];
};

export const authHostname = (baseDomain: string): string => `auth.${baseDomain}`;
