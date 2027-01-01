import { isIP } from "node:net";

import type { IPaasConfig } from "../config/paas-config.ts";
import { passkeyClientAddressHeader } from "../ingress/auth/types.ts";
import { routeBinding, routeBindingHeader } from "../reconciler/networking/route-binding.ts";
import type { Endpoint } from "../reconciler/networking/types.ts";
import { ingressAuthSocketPath, staticIngressSocketPath } from "../store/internal-storage.ts";
import type { IEnvoyClient } from "./envoy-client.ts";
import { EnvoyClientError } from "./types.ts";

export interface IEnvoyService {
	/** Seed missing discovery before accepting startup traffic. Rejects with EnvoyClientError. */
	bootstrap(): Promise<void>;
	/** Replace service routes and confirm activation. Rejects with EnvoyClientError. */
	configureRoutes(endpoints: Record<string, Endpoint>, verify?: boolean, gatewayAddress?: string): Promise<void>;
}

/** Generates external routing, authorization and filesystem SDS configuration. */
export class EnvoyService implements IEnvoyService {
	constructor(
		private readonly client: IEnvoyClient,
		private readonly config: IPaasConfig,
	) {}

	async bootstrap(): Promise<void> {
		await this.client.bootstrap();
	}

	async configureRoutes(endpoints: Record<string, Endpoint>, verify = false, gatewayAddress?: string): Promise<void> {
		if (gatewayAddress !== undefined && isIP(gatewayAddress) !== 4) throw new EnvoyClientError();
		const gateway = gatewayAddress ? [this.gatewayListener(gatewayAddress)] : [];
		const ingress = this.config.getIngressConfig();
		const entries = Object.entries(endpoints).sort(([a], [b]) => a.localeCompare(b));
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
		const clusters = [
			{
				"@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
				name: "paas",
				type: "STRICT_DNS",
				connect_timeout: "2s",
				load_assignment: assignment("paas", socket("paas", 8080)),
			},
			...(ingress.httpsPort
				? [
						{
							"@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
							name: "paas-auth",
							type: "STATIC",
							connect_timeout: "2s",
							load_assignment: assignment("paas-auth", { pipe: { path: ingressAuthSocketPath } }),
						},
					]
				: []),
			...entries.map(([id, endpoint]) => ({
				"@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster",
				name: workloadCluster(id, endpoint),
				type: "STATIC",
				connect_timeout: "2s",
				common_lb_config: { healthy_panic_threshold: { value: 0 } },
				load_assignment: assignment(
					workloadCluster(id, endpoint),
					endpoint.static
						? { pipe: { path: staticIngressSocketPath } }
						: socket(endpoint.address, endpoint.port),
				),
				...(endpoint.healthcheckPath
					? {
							health_checks: [
								{
									timeout: "2s",
									interval: "5s",
									unhealthy_threshold: 1,
									healthy_threshold: 1,
									http_health_check: { path: endpoint.healthcheckPath },
								},
							],
						}
					: {}),
			})),
		];
		if (ingress.httpsPort) {
			await this.client.apply({ clusters, listeners: [...this.secureListeners(entries), ...gateway] }, verify);
			return;
		}
		if (entries.some(([, endpoint]) => endpoint.public === false)) throw new EnvoyClientError();
		await this.client.apply(
			{
				clusters,
				listeners: [
					...gateway,
					{
						"@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
						name: "http",
						address: socket("0.0.0.0", ingress.httpPort),
						filter_chains: [
							{
								filters: [
									{
										name: "envoy.filters.network.http_connection_manager",
										typed_config: {
											"@type":
												"type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
											stat_prefix: "http",
											access_log: this.accessLogs(),
											upgrade_configs: [{ upgrade_type: "websocket", enabled: false }],
											route_config: {
												name: "services",
												virtual_hosts: [
													{
														...virtualHost("paas", ingress.baseDomain, "paas"),
														routes: [
															this.liveRoute(),
															this.lifecycleRoute(),
															{
																match: { prefix: "/" },
																route: { cluster: "paas", timeout: requestTimeout },
															},
														],
													},
													...entries.map(([id, endpoint]) => this.resourceHost(id, endpoint)),
												],
											},
											http_filters: [
												this.ingressHeaders(false),
												{
													name: "envoy.filters.http.router",
													typed_config: {
														"@type":
															"type.googleapis.com/envoy.extensions.filters.http.router.v3.Router",
													},
												},
											],
										},
									},
								],
							},
						],
					},
				],
			},
			verify,
		);
	}

	private gatewayListener(address: string) {
		return {
			"@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
			name: `tailscale-health-${address}`,
			address: socket(address, 18443),
			// Envoy can load the persisted snapshot before Docker repairs its bridge attachment.
			freebind: true,
			filter_chains: [
				{
					filters: [
						{
							name: "envoy.filters.network.http_connection_manager",
							typed_config: {
								"@type":
									"type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
								stat_prefix: "tailscale_health",
								route_config: {
									name: "tailscale-health",
									virtual_hosts: [
										{
											name: "health",
											domains: ["*"],
											routes: [{ match: { prefix: "/" }, direct_response: { status: 204 } }],
										},
									],
								},
								http_filters: [
									{
										name: "envoy.filters.http.router",
										typed_config: {
											"@type":
												"type.googleapis.com/envoy.extensions.filters.http.router.v3.Router",
										},
									},
								],
							},
						},
					],
				},
			],
		};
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

	private resourceHost(id: string, endpoint: Endpoint) {
		const cluster = workloadCluster(id, endpoint);
		const host = virtualHost(id, `${id}.${this.config.getIngressConfig().baseDomain}`, cluster);
		const serviceId = id.split(".").at(1);
		if (serviceId && endpoint.primary) {
			const alias = `${serviceId}.${this.config.getIngressConfig().baseDomain}`;
			host.domains.push(alias, `${alias}:*`);
		}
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

	private lifecycleRoute() {
		return {
			match: {
				safe_regex: { google_re2: {}, regex: "/api/ui/services/[^/]+/(pause|resume)" },
				headers: [{ name: ":method", string_match: { exact: "POST" } }],
			},
			route: { cluster: "paas", timeout: "0s", idle_timeout: "0s" },
		};
	}

	private liveRoute() {
		return {
			match: { path: "/api/ui/live" },
			route: {
				cluster: "paas",
				timeout: "0s",
				idle_timeout: "0s",
				upgrade_configs: [{ upgrade_type: "websocket", enabled: true }],
			},
		};
	}

	private secureListeners(entries: [string, Endpoint][]) {
		const ingress = this.config.getIngressConfig();
		const disabled = {
			"envoy.filters.http.ext_authz": {
				"@type": "type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthzPerRoute",
				disabled: true,
			},
		};
		const authHost = {
			name: "auth",
			domains: [`auth.${ingress.baseDomain}`, `auth.${ingress.baseDomain}:*`],
			routes: [
				{ path: "/oauth/github/login" },
				{ path: "/auth/callback" },
				{ path: "/auth/login" },
				{ path: "/auth/passkey/options" },
				{ path: "/auth/passkey/verify" },
				{ prefix: "/assets/" },
			].map((match) => ({
				match,
				route: { cluster: "paas", timeout: requestTimeout },
				typed_per_filter_config: disabled,
				...("path" in match && match.path === "/auth/passkey/options"
					? {
							request_headers_to_add: [
								{
									header: {
										key: passkeyClientAddressHeader,
										value: "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%",
									},
									append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
								},
							],
						}
					: {}),
			})),
		};
		const httpFilters = [
			{
				name: "envoy.filters.http.ext_authz",
				typed_config: {
					"@type": "type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthz",
					failure_mode_allow: false,
					clear_route_cache: false,
					allowed_headers: { patterns: [{ exact: "cookie" }, { exact: routeBindingHeader }] },
					http_service: {
						server_uri: { uri: "http://paas-auth", cluster: "paas-auth", timeout: "2s" },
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
			},
			{
				name: "envoy.filters.http.router",
				typed_config: { "@type": "type.googleapis.com/envoy.extensions.filters.http.router.v3.Router" },
			},
		];
		const manager = (name: "redirect" | "https", virtualHosts: unknown[], filters: unknown[]) => ({
			name: "envoy.filters.network.http_connection_manager",
			typed_config: {
				"@type":
					"type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager",
				stat_prefix: name,
				access_log: this.accessLogs(),
				upgrade_configs: [{ upgrade_type: "websocket", enabled: false }],
				route_config: { name, virtual_hosts: virtualHosts },
				http_filters: [this.ingressHeaders(name === "https"), ...filters],
				...(name === "https"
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
		});
		return [
			{
				"@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
				name: "http",
				address: socket("0.0.0.0", ingress.httpPort),
				filter_chains: [
					{
						filters: [
							manager(
								"redirect",
								[
									{
										name: "redirect",
										domains: ["*"],
										routes: [
											{
												match: { prefix: "/" },
												redirect: {
													https_redirect: true,
													port_redirect: ingress.httpsPort,
												},
											},
										],
									},
								],
								httpFilters.slice(1),
							),
						],
					},
				],
			},
			{
				"@type": "type.googleapis.com/envoy.config.listener.v3.Listener",
				name: "https",
				address: socket("0.0.0.0", ingress.httpsPort!),
				filter_chains: [
					{
						transport_socket: {
							name: "envoy.transport_sockets.tls",
							typed_config: {
								"@type":
									"type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext",
								common_tls_context: {
									tls_certificate_sds_secret_configs: [
										{
											name: "ingress",
											sds_config: {
												path_config_source: { path: "/var/homelab-paas/_paas/envoy/sds.yaml" },
											},
										},
									],
								},
							},
						},
						filters: [
							manager(
								"https",
								[
									authHost,
									{
										...virtualHost("management", ingress.baseDomain, "paas"),
										routes: [
											this.liveRoute(),
											this.lifecycleRoute(),
											{
												match: { prefix: "/api/ui/" },
												route: { cluster: "paas", timeout: requestTimeout },
											},
											...["/api/", "/auth/", "/oauth/", "/health"].map((prefix) => ({
												match: { prefix },
												direct_response: { status: 404 },
											})),
											{
												match: { prefix: "/" },
												route: { cluster: "paas", timeout: requestTimeout },
											},
										],
									},
									...entries.map(([id, endpoint]) => this.resourceHost(id, endpoint)),
								],
								httpFilters,
							),
						],
					},
				],
			},
		];
	}
}

/** Ordinary proxied ingress requests get 60 seconds for a complete upstream response. */
const requestTimeout = "60s";
// CDS can activate ahead of LDS. A cluster replacement must preserve the old route's policy and transport.
const workloadCluster = (id: string, endpoint: Endpoint) =>
	`${endpoint.static ? "static-" : ""}${endpoint.public ? "" : "private-"}service-${id}`;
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
	domains: [domain, `${domain}:*`],
	routes: [{ match: { prefix: "/" }, route: { cluster, timeout: requestTimeout } }],
});
