import type { Endpoint } from "../reconciler/networking/types.ts";

/** The validated route inventory excludes paused services and pending withdrawals. */
export const hasPublishedInternetRoutes = (
	routes: Readonly<Record<string, Endpoint>>,
	services: Readonly<Record<string, unknown>>,
): boolean =>
	Object.entries(routes).some(([id, endpoint]) => {
		const [resource, service, extra] = id.split(".");
		return (
			endpoint.network === "internet"
			&& Boolean(resource && service && extra === undefined && Object.hasOwn(services, service))
		);
	});
