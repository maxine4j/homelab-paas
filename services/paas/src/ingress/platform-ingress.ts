import type { IPaasConfig } from "../config/paas-config.ts";
import type { Endpoint } from "../reconciler/networking/types.ts";
import { authHostname, resourceHostnames } from "./ingress-hostnames.ts";
import type { PlatformAuthority, PlatformIngress } from "./types.ts";

const ingressAuthority = (host: string, port: number, defaultPort: number): string =>
	port === defaultPort ? host : `${host}:${port}`;

export const selectPlatformIngress = (config: IPaasConfig, routes: Record<string, Endpoint>): PlatformIngress => {
	const { baseDomain, management, httpsPort, httpPort } = config.getIngressConfig();
	const authenticated = Boolean(httpsPort && config.getTlsConfig() && config.getAuthConfig());
	const select = (host: string, network: PlatformAuthority["network"]): PlatformAuthority => {
		const port = network === "tailscale" ? 8443 : (httpsPort ?? httpPort);
		const authority = ingressAuthority(host, port, httpsPort ? 443 : 80);
		return { network, authority, origin: `${httpsPort ? "https" : "http"}://${authority}` };
	};
	const services = config.getServices();
	const publicLogin =
		management.network === "internet"
		|| Object.entries(routes).some(
			([id, route]) =>
				route.network === "internet" && route.auth && Object.hasOwn(services, id.split(".").at(-1)!),
		);
	return {
		management: select(baseDomain, management.network),
		auth: authenticated ? select(authHostname(baseDomain), publicLogin ? "internet" : "tailscale") : undefined,
		probe: authenticated
			? management.network === "internet"
				? select(`paas-tailnet-probe.${baseDomain}`, "tailscale")
				: select(`paas-internet-probe.${baseDomain}`, "internet")
			: undefined,
	};
};

export const validIngressReturn = (
	value: unknown,
	config: IPaasConfig,
	policy: PlatformIngress,
	routes: Readonly<Record<string, Endpoint>>,
): string | undefined => {
	if (typeof value !== "string") return undefined;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.username || url.password || url.host === policy.auth?.authority)
			return undefined;
		if (url.host === policy.management?.authority) return url.href;
		const { baseDomain, httpsPort } = config.getIngressConfig();
		if (!httpsPort) return undefined;
		const services = config.getServices();
		return Object.entries(routes).some(
			([id, endpoint]) =>
				Object.hasOwn(services, id.split(".").at(-1)!)
				&& resourceHostnames(id, endpoint, baseDomain).some(
					(host) =>
						url.host === ingressAuthority(host, endpoint.network === "tailscale" ? 8443 : httpsPort, 443),
				),
		)
			? url.href
			: undefined;
	} catch {
		return undefined;
	}
};
