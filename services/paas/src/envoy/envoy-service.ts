import { isIP } from "node:net";

import type { IPaasConfig } from "../config/paas-config.ts";
import { passkeyClientAddressHeader } from "../ingress/auth/types.ts";
import { INGRESS_HTTP_PORT, INGRESS_HTTPS_PORT, resourceHostnames } from "../ingress/ingress-hostnames.ts";
import type { IInternetIngressProxy } from "../ingress/internet-ingress-proxy.ts";
import { platformAuthPaths } from "../ingress/platform-http.ts";
import { selectPlatformIngress } from "../ingress/platform-ingress.ts";
import { hasPublishedInternetRoutes } from "../ingress/public-routing-intent.ts";
import type { PlatformAuthority, PlatformIngress } from "../ingress/types.ts";
import { routeBinding, routeBindingHeader } from "../reconciler/networking/route-binding.ts";
import type { Endpoint } from "../reconciler/networking/types.ts";
import { authSocket, platformSocket, staticSocket } from "../store/internal-storage.ts";
import { ingressTlsDirectory } from "../store/platform-paths.ts";
import type { IEnvoyClient } from "./envoy-client.ts";
import { EnvoyClientError } from "./types.ts";

export interface IEnvoyService {
	/** Seed missing discovery before accepting startup traffic. Rejects with EnvoyClientError. */
	waitForDrain?(): Promise<void>;
	revokeInternetRoutes?(ids: readonly string[]): Promise<void>;
	bootstrap(): Promise<void>;
	/** Replace service routes and confirm activation. Rejects with EnvoyClientError. */
	configureRoutes(
		endpoints: Record<string, Endpoint>,
		verify?: boolean,
		gatewayAddress?: string,
		gatewayReady?: boolean,
		platform?: PlatformIngress,
	): Promise<void>;
}

/** Generates external routing, authorization and filesystem SDS configuration. */
export class EnvoyService implements IEnvoyService {
	constructor(
		private readonly client: IEnvoyClient,
		private readonly config: IPaasConfig,
		private readonly internetProxy?: IInternetIngressProxy,
		private readonly setPublicBindings?: (publicIngress: boolean) => Promise<void>,
	) {}

	async revokeInternetRoutes(ids: readonly string[]): Promise<void> {
		await this.internetProxy?.revoke(ids);
	}

	async waitForDrain(): Promise<void> {
		if (!this.client.waitForDrain) throw new EnvoyClientError();
		await this.client.waitForDrain();
	}

	async bootstrap(): Promise<void> {
		await this.client.bootstrap();
	}

	async configureRoutes(
		endpoints: Record<string, Endpoint>,
		verify = false,
		gatewayAddress?: string,
		gatewayReady = true,
		platform = selectPlatformIngress(this.config, endpoints),
	): Promise<void> {
		if (gatewayAddress !== undefined && isIP(gatewayAddress) !== 4) throw new EnvoyClientError();
		const services = this.config.getServices();
		const eligible = Object.entries(endpoints)
			.filter(([id]) => {
				const [resource, service, extra] = id.split(".");
				return resource && service && extra === undefined && Object.hasOwn(services, service);
			})
			.sort(([a], [b]) => a.localeCompare(b));
		const internet = eligible.filter(([, endpoint]) => endpoint.network === "internet");
		const tailscale =
			gatewayAddress && gatewayReady ? eligible.filter(([, endpoint]) => endpoint.network === "tailscale") : [];
		const entries = [...internet, ...tailscale].sort(([a], [b]) => a.localeCompare(b));
		for (const [, endpoint] of entries) {
			if (
				!isIP(endpoint.address)
				|| !Number.isInteger(endpoint.port)
				|| endpoint.port < 1
				|| endpoint.port > 65535
				|| (endpoint.healthcheckPath != null && !endpoint.healthcheckPath.startsWith("/"))
			)
				throw new EnvoyClientError();
		}
		const retained = new Set<string>();
		const workloadClusters = [];
		for (const [id, endpoint] of entries) {
			const staticPath = endpoint.static ? staticSocket(endpoint.network) : undefined;
			const target = staticPath ? { path: staticPath } : { host: endpoint.address, port: endpoint.port };
			const directAddress = staticPath ? { pipe: { path: staticPath } } : socket(endpoint.address, endpoint.port);
			const names = [id];
			if (this.internetProxy && endpoint.network === "internet" && endpoint.primary)
				names.push(id.split(".").at(1)!);
			for (const name of names) {
				const path =
					endpoint.network === "internet" ? await this.internetProxy?.prepare(name, id, target) : undefined;
				if (path) retained.add(path);
				workloadClusters.push({
					"@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
					name: workloadCluster(name, endpoint),
					type: "STATIC",
					connect_timeout: "2s",
					common_lb_config: { healthy_panic_threshold: { value: 0 } },
					load_assignment: assignment(
						workloadCluster(name, endpoint),
						path ? { pipe: { path } } : directAddress,
					),
					...(endpoint.healthcheckPath
						? {
								health_checks: [
									{
										timeout: "2s",
										interval: "5s",
										no_traffic_interval: "5s",
										unhealthy_threshold: 1,
										healthy_threshold: 1,
										http_health_check: { path: endpoint.healthcheckPath },
									},
								],
							}
						: {}),
				});
			}
		}
		const clusters = [
			...(["internet", "tailscale"] as const).map((network) => ({
				"@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
				name: platformCluster(network),
				type: "STATIC",
				connect_timeout: "2s",
				load_assignment: assignment(platformCluster(network), { pipe: { path: platformSocket(network) } }),
			})),
			...(["internet", "tailscale"] as const).map((network) => ({
				"@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
				name: authCluster(network),
				type: "STATIC",
				connect_timeout: "2s",
				load_assignment: assignment(authCluster(network), { pipe: { path: authSocket(network) } }),
			})),
			...workloadClusters,
		];
		await this.setPublicBindings?.(hasPublishedInternetRoutes(endpoints, services));
		await this.client.apply(
			{
				clusters,
				listeners: this.secureListeners(internet, tailscale, platform, gatewayAddress, gatewayReady),
			},
			verify,
		);
		this.internetProxy?.retain(retained);
	}

	private ingressHeaders(https: boolean) {
		return {
			name: "envoy.filters.http.header_mutation",
			typed_config: {
				"@type": "type.googleapis.com/envoy.extensions.filters.http.header_mutation.v3.HeaderMutation",
				mutations: {
					request_mutations: [
						"x-webauth-user",
						"x-webauth-email",
						"x-webauth-fullname",
						passkeyClientAddressHeader,
						routeBindingHeader,
					].map((remove) => ({
						remove,
					})),
					response_mutations: [https ? { append: hstsHeader } : { remove: hstsHeader.header.key }],
				},
			},
		};
	}

	private accessLogs() {
		return [
			{
				name: "envoy.access_loggers.stdout",
				typed_config: {
					"@type": "type.googleapis.com/envoy.extensions.access_loggers.stream.v3.StdoutAccessLog",
					log_format: {
						json_format: {
							component: "ingress",
							time: "%START_TIME%",
							method: "%REQ(:METHOD)%",
							host: "%REQ(:AUTHORITY)%",
							path: "%REQ_WITHOUT_QUERY(:PATH)%",
							status: "%RESPONSE_CODE%",
							durationMs: "%DURATION%",
							upstreamCluster: "%UPSTREAM_CLUSTER%",
							responseFlags: "%RESPONSE_FLAGS%",
							responseCodeDetails: "%RESPONSE_CODE_DETAILS%",
						},
						formatters: [
							{
								name: "envoy.formatter.req_without_query",
								typed_config: {
									"@type":
										"type.googleapis.com/envoy.extensions.formatter.req_without_query.v3.ReqWithoutQuery",
								},
							},
						],
					},
				},
			},
		];
	}

	private resourceHosts(id: string, endpoint: Endpoint) {
		const [hostname, alias] = resourceHostnames(id, endpoint, this.config.getIngressConfig().baseDomain);
		const own = this.resourceHost(id, endpoint, id, hostname);
		if (!alias) return [own];
		if (this.internetProxy && endpoint.network === "internet")
			return [own, this.resourceHost(id, endpoint, id.split(".").at(1)!, alias)];
		own.domains.push(alias, `${alias}:${INGRESS_HTTPS_PORT}`);
		return [own];
	}

	private resourceHost(id: string, endpoint: Endpoint, route: string, hostname: string) {
		const cluster = workloadCluster(route, endpoint);
		const host = virtualHost(route, hostname, cluster);
		return {
			...host,
			typed_per_filter_config: {
				"envoy.filters.http.header_mutation": {
					"@type":
						"type.googleapis.com/envoy.extensions.filters.http.header_mutation.v3.HeaderMutationPerRoute",
					mutations: {
						request_mutations: [
							{
								append: {
									header: { key: routeBindingHeader, value: routeBinding(id, endpoint) },
									append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
								},
							},
						],
					},
				},
			},
			...(endpoint.static ? {} : { request_headers_to_remove: [routeBindingHeader] }),
			...(endpoint.static
				? {}
				: {
						routes: [
							{
								match: {
									prefix: "/",
									headers: [
										{ name: "upgrade", string_match: { exact: "websocket", ignore_case: true } },
									],
								},
								route: {
									cluster,
									timeout: "0s",
									idle_timeout: "300s",
									upgrade_configs: [{ upgrade_type: "websocket", enabled: true }],
								},
							},
							...host.routes,
						],
					}),
		};
	}

	private lifecycleRoute(cluster: string) {
		return {
			match: {
				safe_regex: { google_re2: {}, regex: "/api/ui/services/[^/]+/(pause|resume)" },
				headers: [{ name: ":method", string_match: { exact: "POST" } }],
			},
			route: { cluster, timeout: "0s", idle_timeout: "0s" },
		};
	}

	private liveRoute(cluster: string) {
		return {
			match: { path: "/api/ui/live" },
			route: {
				cluster,
				timeout: "0s",
				idle_timeout: "0s",
				upgrade_configs: [{ upgrade_type: "websocket", enabled: true }],
			},
		};
	}

	private authorizationFilter(network: Endpoint["network"]) {
		return {
			name: "envoy.filters.http.ext_authz",
			typed_config: {
				"@type": "type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthz",
				failure_mode_allow: false,
				clear_route_cache: false,
				allowed_headers: { patterns: [{ exact: "cookie" }, { exact: routeBindingHeader }] },
				http_service: {
					server_uri: { uri: "http://paas-auth", cluster: authCluster(network), timeout: "2s" },
					path_prefix: "/auth/check",
					authorization_response: {
						// Envoy 1.37 also selects denied-response headers from this list.
						allowed_upstream_headers: {
							patterns: [
								"cookie",
								"location",
								"x-webauth-user",
								"x-webauth-email",
								"x-webauth-fullname",
							].map((exact) => ({ exact })),
						},
						allowed_client_headers: { patterns: [{ exact: "location" }] },
					},
				},
			},
		};
	}

	private secureListeners(
		entries: [string, Endpoint][],
		tailscale: [string, Endpoint][],
		platform: PlatformIngress,
		gatewayAddress: string | undefined,
		gatewayReady: boolean,
	) {
		const { baseDomain } = this.config.getIngressConfig();
		const peerAddress = {
			request_headers_to_add: [
				{
					header: {
						key: passkeyClientAddressHeader,
						value: "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%",
					},
					append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
				},
			],
		};
		const authHost = (authority: PlatformAuthority) => {
			const cluster = platformCluster(authority.network);
			return {
				name: "auth",
				domains: [authority.authority],
				typed_per_filter_config: authDisabled,
				routes: [...platformAuthPaths.map((path) => ({ path })), { prefix: "/auth-assets/" }].map((match) => ({
					match,
					route: { cluster, timeout: requestTimeout },
					...("path" in match && match.path === "/auth/passkey/options" ? peerAddress : {}),
				})),
			};
		};
		const platformHosts = (network: Endpoint["network"]) => {
			if (network === "internet") {
				return platform.publicAuth?.network === "internet" && entries.some(([, endpoint]) => endpoint.auth)
					? [authHost(platform.publicAuth)]
					: [];
			}
			if (!gatewayReady) return [];
			const cluster = platformCluster(network);
			return [
				...(platform.internalAuth?.network === "tailscale" ? [authHost(platform.internalAuth)] : []),
				...(platform.management?.network === "tailscale"
					? [
							{
								name: "management",
								domains: [platform.management.authority],
								typed_per_filter_config: authDisabled,
								routes: [
									this.liveRoute(cluster),
									this.lifecycleRoute(cluster),
									{
										match: { path: "/auth/passkey/options" },
										route: { cluster, timeout: requestTimeout },
										...peerAddress,
									},
									{ match: { prefix: "/" }, route: { cluster, timeout: requestTimeout } },
								],
							},
						]
					: []),
			];
		};
		const router = {
			name: "envoy.filters.http.router",
			typed_config: { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" },
		};
		const manager = (
			name: "redirect" | "https" | "tailscale" | "tailscale-redirect",
			virtualHosts: unknown[],
			filters: unknown[],
		) => {
			const secure = name === "https" || name === "tailscale";
			return {
				name: "envoy.filters.network.http_connection_manager",
				typed_config: {
					"@type":
						"type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
					stat_prefix: name,
					access_log: this.accessLogs(),
					upgrade_configs: [{ upgrade_type: "websocket", enabled: false }],
					route_config: { name, virtual_hosts: virtualHosts },
					http_filters: [this.ingressHeaders(secure), ...filters],
					...(secure
						? {
								// Cover local replies sent before the response filter can run.
								local_reply_config: {
									mappers: [
										{
											filter: {
												status_code_filter: {
													comparison: { op: "GE", value: { default_value: 100 } },
												},
											},
											headers_to_add: [hstsHeader],
										},
									],
								},
							}
						: {}),
				},
			};
		};
		const redirectHosts = (network: Endpoint["network"], workloads: [string, Endpoint][]) => {
			const domains = [
				...platformHosts(network).map(({ domains }) => domains[0]!),
				...workloads.flatMap(([id, endpoint]) => resourceHostnames(id, endpoint, baseDomain)),
			].flatMap((hostname) => [hostname, `${hostname}:${INGRESS_HTTP_PORT}`]);
			return domains.length
				? [
						{
							name: "redirect",
							domains,
							routes: [{ match: { prefix: "/" }, redirect: { https_redirect: true } }],
						},
					]
				: [];
		};
		const gatewayHealth = (port: number) => ({
			name: "health",
			domains: [`envoy-target:${port}`],
			routes: [
				{
					match: { path: "/_paas/tailscale-ready" },
					...(port === 18080
						? { redirect: { https_redirect: true, port_redirect: 18443 } }
						: { direct_response: { status: 204 } }),
				},
			],
		});
		return [
			...(entries.length
				? [
						{
							"@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
							name: "http",
							address: socket("0.0.0.0", INGRESS_HTTP_PORT),
							filter_chains: [
								{
									filters: [manager("redirect", redirectHosts("internet", entries), [router])],
								},
							],
						},
						{
							"@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
							name: "https",
							address: socket("0.0.0.0", INGRESS_HTTPS_PORT),
							filter_chains: [
								{
									transport_socket: tlsTransport,
									filters: [
										manager(
											"https",
											[
												...platformHosts("internet"),
												...entries.flatMap(([id, endpoint]) =>
													this.resourceHosts(id, endpoint),
												),
											],
											[this.authorizationFilter("internet"), router],
										),
									],
								},
							],
						},
					]
				: []),
			...(gatewayAddress
				? [
						{
							"@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
							name: `tailscale-http-${gatewayAddress}`,
							address: socket(gatewayAddress, 18080),
							freebind: true,
							filter_chains: [
								{
									filters: [
										manager(
											"tailscale-redirect",
											[gatewayHealth(18080), ...redirectHosts("tailscale", tailscale)],
											[router],
										),
									],
								},
							],
						},
						{
							"@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
							name: `tailscale-${gatewayAddress}`,
							address: socket(gatewayAddress, 18443),
							freebind: true,
							filter_chains: [
								{
									transport_socket: tlsTransport,
									filters: [
										manager(
											"tailscale",
											[
												{ ...gatewayHealth(18443), typed_per_filter_config: authDisabled },
												...(gatewayReady ? platformHosts("tailscale") : []),
												...tailscale.flatMap(([id, endpoint]) =>
													this.resourceHosts(id, endpoint),
												),
											],
											[this.authorizationFilter("tailscale"), router],
										),
									],
								},
							],
						},
					]
				: []),
		];
	}
}

const authDisabled = {
	"envoy.filters.http.ext_authz": {
		"@type": "type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthzPerRoute",
		disabled: true,
	},
};

const tlsTransport = {
	name: "envoy.transport_sockets.tls",
	typed_config: {
		"@type": "type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext",
		common_tls_context: {
			tls_certificate_sds_secret_configs: [
				{
					name: "ingress",
					sds_config: {
						path_config_source: { path: `${ingressTlsDirectory}/sds.yaml` },
					},
				},
			],
		},
	},
};
const authCluster = (network: Endpoint["network"]) => (network === "internet" ? "paas-auth" : "paas-auth-tailscale");
const platformCluster = (network: Endpoint["network"]) => (network === "internet" ? "paas" : "paas-tailscale");

/** Ordinary proxied ingress requests get 60 seconds for a complete upstream response. */
const requestTimeout = "60s";
// CDS can activate ahead of LDS. A cluster replacement must preserve the old route's policy and transport.
const workloadCluster = (id: string, endpoint: Endpoint) =>
	`${endpoint.network === "tailscale" ? "tailscale-" : ""}${endpoint.static ? "static-" : ""}${endpoint.auth ? "private-" : ""}service-${id}`;
const hstsHeader = {
	header: { key: "strict-transport-security", value: "max-age=31536000" },
	append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
};
const socket = (address: string, port: number) => ({ socket_address: { address, port_value: port } });
const assignment = (name: string, address: ReturnType<typeof socket> | { pipe: { path: string } }) => ({
	cluster_name: name,
	endpoints: [{ lb_endpoints: [{ endpoint: { address } }] }],
});
const virtualHost = (name: string, domain: string, cluster: string) => ({
	name,
	domains: [domain, `${domain}:${INGRESS_HTTPS_PORT}`],
	routes: [{ match: { prefix: "/" }, route: { cluster, timeout: requestTimeout } }],
});
