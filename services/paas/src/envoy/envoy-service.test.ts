import { expect, test, vi } from "vitest";

import type { Endpoint } from "../reconciler/networking/types.ts";
import { authSocket, platformSocket, staticSocket } from "../store/internal-storage.ts";
import { ingressTlsDirectory } from "../store/platform-paths.ts";
import { testConfig } from "../util/test/config.ts";
import { EnvoyService } from "./envoy-service.ts";
import { EnvoyClientError, type EnvoyConfiguration } from "./types.ts";

const web: Endpoint = {
	address: "10.0.0.2",
	port: 3000,
	healthcheckPath: "/ready",
	network: "internet",
	auth: false,
	primary: true,
};
const site: Endpoint = {
	address: "127.0.0.1",
	port: 8081,
	network: "tailscale",
	auth: true,
	primary: false,
	static: true,
};
const bridge = "172.27.0.2";
const authFilter = "envoy.filters.http.ext_authz";
const headersFilter = "envoy.filters.http.header_mutation";
const config = testConfig({ services: { demo: { remote: "local", descriptorPath: "/demo.yaml" } } });
const fixture = () => {
	const apply = vi.fn(async (_value: EnvoyConfiguration, _verify?: boolean) => {});
	const bootstrap = vi.fn(async () => {});
	const bindings = vi.fn(async (_enabled: boolean) => {});
	const envoy = new EnvoyService({ apply, bootstrap }, config, undefined, bindings);
	const snapshot = () => apply.mock.lastCall![0];
	return { apply, bootstrap, bindings, envoy, snapshot };
};

interface Route {
	match: { path?: string; prefix?: string };
	route?: { cluster: string; timeout: string; idle_timeout?: string; upgrade_configs?: unknown[] };
	redirect?: object;
	direct_response?: object;
}
interface VirtualHost {
	name: string;
	domains: string[];
	routes: Route[];
}
interface Listener {
	address: object;
	filter_chains: {
		transport_socket?: object;
		filters: {
			typed_config: {
				route_config: { virtual_hosts: VirtualHost[] };
				http_filters: { name: string; typed_config: unknown }[];
				access_log: unknown[];
			};
		}[];
	}[];
}
const listener = (snapshot: EnvoyConfiguration, name: string): Listener =>
	snapshot.listeners.find((value) => value.name === name)! as unknown as Listener;
const manager = (snapshot: EnvoyConfiguration, name: string) =>
	listener(snapshot, name).filter_chains[0]!.filters[0]!.typed_config;
const hosts = (snapshot: EnvoyConfiguration, name: string) => manager(snapshot, name).route_config.virtual_hosts;
const domains = (snapshot: EnvoyConfiguration, name: string) => hosts(snapshot, name).flatMap((host) => host.domains);

test("only published internet workloads request public ports and only protected ones enable public login", async () => {
	const f = fixture();
	await f.envoy.bootstrap();
	expect(f.apply).not.toHaveBeenCalled();
	expect(f.bindings).not.toHaveBeenCalled();
	expect(f.bootstrap).toHaveBeenCalledOnce();
	await f.envoy.configureRoutes({}, false, bridge, true);
	expect(f.snapshot().listeners.map(({ name }) => name)).toEqual([`tailscale-http-${bridge}`, `tailscale-${bridge}`]);
	expect(domains(f.snapshot(), `tailscale-${bridge}`)).toContain("paas.internal.example.test");
	expect(domains(f.snapshot(), `tailscale-${bridge}`)).toContain("auth.internal.example.test");

	await f.envoy.configureRoutes({ "private.demo": site }, false, bridge, true);
	expect(f.snapshot().listeners.some(({ name }) => name === "https")).toBe(false);

	await f.envoy.configureRoutes({ "app.demo": web, "private.demo": site }, false, bridge, true);
	expect(domains(f.snapshot(), "https")).toEqual([
		"app--demo.public.example.test",
		"app--demo.public.example.test:443",
		"demo.public.example.test",
		"demo.public.example.test:443",
	]);
	await f.envoy.configureRoutes({ "app.demo": { ...web, auth: true }, "private.demo": site }, true, bridge, true);
	expect(domains(f.snapshot(), "https")).toContain("auth.public.example.test");
	expect(domains(f.snapshot(), `tailscale-${bridge}`)).toEqual([
		`envoy-target:18443`,
		"auth.internal.example.test",
		"paas.internal.example.test",
		"private--demo.internal.example.test",
		"private--demo.internal.example.test:443",
	]);
	expect(f.apply.mock.lastCall?.[1]).toBe(true);
	expect(f.bindings.mock.invocationCallOrder.at(-1)).toBeLessThan(f.apply.mock.invocationCallOrder.at(-1)!);

	await f.envoy.configureRoutes({ "app.demo": web }, false, bridge, true);
	expect(domains(f.snapshot(), "https")).not.toContain("auth.public.example.test");
	await f.envoy.configureRoutes({ "app.removed": web }, false, bridge, true);
	expect(f.snapshot().listeners.some(({ name }) => name === "https")).toBe(false);
	expect(f.bindings.mock.calls.flat()).toEqual([false, false, true, true, true, false]);
});

test("redirect listeners contain only their own hostnames and the gateway probe", async () => {
	const f = fixture();
	await f.envoy.configureRoutes({ "app.demo": { ...web, auth: true }, "site.demo": site }, false, bridge, true);
	const snapshot = f.snapshot();
	expect(listener(snapshot, "http").address).toEqual({ socket_address: { address: "0.0.0.0", port_value: 80 } });
	expect(listener(snapshot, "https").address).toEqual({ socket_address: { address: "0.0.0.0", port_value: 443 } });
	expect(listener(snapshot, `tailscale-http-${bridge}`).address).toEqual({
		socket_address: { address: bridge, port_value: 18080 },
	});
	expect(listener(snapshot, `tailscale-${bridge}`).address).toEqual({
		socket_address: { address: bridge, port_value: 18443 },
	});
	expect(domains(snapshot, "http")).toEqual([
		"auth.public.example.test",
		"auth.public.example.test:80",
		"app--demo.public.example.test",
		"app--demo.public.example.test:80",
		"demo.public.example.test",
		"demo.public.example.test:80",
	]);
	expect(domains(snapshot, `tailscale-http-${bridge}`)).toContain("paas.internal.example.test");
	expect(domains(snapshot, `tailscale-http-${bridge}`)).toContain("auth.internal.example.test");
	for (const name of ["http", `tailscale-http-${bridge}`]) {
		expect(
			hosts(snapshot, name)
				.flatMap(({ routes }) => routes)
				.every(({ redirect }) => redirect),
		).toBe(true);
		const redirects = hosts(snapshot, name).find(({ name }) => name === "redirect")!;
		expect(redirects.routes).toEqual([{ match: { prefix: "/" }, redirect: { https_redirect: true } }]);
		expect(manager(snapshot, name).http_filters.some(({ name }) => name === authFilter)).toBe(false);
	}
	const pending = await f.envoy.configureRoutes({ "site.demo": site }, true, bridge, false);
	expect(pending).toBeUndefined();
	expect(domains(f.snapshot(), `tailscale-${bridge}`)).toEqual(["envoy-target:18443"]);
});

test.each(["internet", "tailscale"] as const)(
	"uses TLS, sanitized identity and scoped authorization on %s",
	async (network) => {
		const f = fixture();
		await f.envoy.configureRoutes({ "app.demo": { ...web, network, auth: true } }, false, bridge);
		const snapshot = f.snapshot();
		const name = network === "internet" ? "https" : `tailscale-${bridge}`;
		const hcm = manager(snapshot, name);
		expect(listener(snapshot, name).filter_chains[0]?.transport_socket).toMatchObject({
			name: "envoy.transport_sockets.tls",
			typed_config: {
				common_tls_context: {
					tls_certificate_sds_secret_configs: [
						{
							name: "ingress",
							sds_config: { path_config_source: { path: `${ingressTlsDirectory}/sds.yaml` } },
						},
					],
				},
			},
		});
		expect(hcm.http_filters.map(({ name }) => name)).toEqual([
			headersFilter,
			authFilter,
			"envoy.filters.http.router",
		]);
		expect(hcm.http_filters.at(0)?.typed_config).toMatchObject({
			mutations: {
				request_mutations: [
					"x-webauth-user",
					"x-webauth-email",
					"x-webauth-fullname",
					"x-paas-passkey-client-address",
					"x-paas-route-binding",
				].map((remove) => ({ remove })),
				response_mutations: [{ append: { header: { key: "strict-transport-security" } } }],
			},
		});
		expect(hcm.http_filters.at(1)?.typed_config).toMatchObject({
			failure_mode_allow: false,
			clear_route_cache: false,
			http_service: {
				server_uri: { timeout: "2s" },
				path_prefix: "/auth/check",
			},
		});
		const auth = hosts(snapshot, name).find(({ name }) => name === "auth")!;
		expect(auth.routes.map(({ match }) => match.path ?? match.prefix)).toEqual([
			"/auth/login",
			"/auth/status",
			"/auth/passkey/options",
			"/auth/passkey/verify",
			"/auth/logout",
			"/auth-assets/",
		]);
		expect(auth).toMatchObject({
			typed_per_filter_config: { [authFilter]: { disabled: true } },
			routes: expect.arrayContaining([
				expect.objectContaining({
					match: { path: "/auth/passkey/options" },
					request_headers_to_add: [
						{
							header: {
								key: "x-paas-passkey-client-address",
								value: "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%",
							},
							append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
						},
					],
				}),
			]),
		});
		expect(snapshot.clusters).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					load_assignment: expect.objectContaining({
						endpoints: [
							{ lb_endpoints: [{ endpoint: { address: { pipe: { path: authSocket(network) } } } }] },
						],
					}),
				}),
			]),
		);
		expect(JSON.stringify(hcm.access_log)).toContain("%REQ_WITHOUT_QUERY(:PATH)%");
	},
);

test("keeps ordinary timeouts and supports workload and management WebSocket upgrades", async () => {
	const f = fixture();
	await f.envoy.configureRoutes({ "app.demo": web, "site.demo": site }, false, bridge);
	const snapshot = f.snapshot();
	const external = hosts(snapshot, "https").find(({ name }) => name === "app.demo")!;
	expect(external.routes).toMatchObject([
		{
			route: {
				cluster: "service-app.demo",
				timeout: "0s",
				idle_timeout: "300s",
				upgrade_configs: [{ upgrade_type: "websocket", enabled: true }],
			},
		},
		{ route: { cluster: "service-app.demo", timeout: "60s" } },
	]);
	expect(external).toMatchObject({ request_headers_to_remove: ["x-paas-route-binding"] });
	const managed = hosts(snapshot, `tailscale-${bridge}`).find(({ name }) => name === "management")!;
	expect(managed.routes).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				match: { path: "/api/ui/live" },
				route: expect.objectContaining({
					timeout: "0s",
					upgrade_configs: [{ upgrade_type: "websocket", enabled: true }],
				}),
			}),
		]),
	);
	expect(managed).toMatchObject({ typed_per_filter_config: { [authFilter]: { disabled: true } } });
	const cluster = (name: string) => snapshot.clusters.find((value) => value.name === name);
	expect(cluster("paas-tailscale")).toMatchObject({
		load_assignment: {
			endpoints: [{ lb_endpoints: [{ endpoint: { address: { pipe: { path: platformSocket("tailscale") } } } }] }],
		},
	});
	expect(cluster("service-app.demo")).toMatchObject({
		health_checks: [{ interval: "5s", no_traffic_interval: "5s", http_health_check: { path: "/ready" } }],
		load_assignment: {
			endpoints: [
				{
					lb_endpoints: [
						{
							endpoint: {
								address: {
									socket_address: { address: "10.0.0.2", port_value: 3000 },
								},
							},
						},
					],
				},
			],
		},
	});
	expect(cluster("tailscale-static-private-service-site.demo")).toMatchObject({
		load_assignment: {
			endpoints: [{ lb_endpoints: [{ endpoint: { address: { pipe: { path: staticSocket("tailscale") } } } }] }],
		},
	});
	expect(cluster("tailscale-static-private-service-site.demo")).not.toHaveProperty("health_checks");
});

test.each([{ address: "not-an-ip" }, { port: 0 }, { port: 65536 }, { port: 1.5 }, { healthcheckPath: "bad" }])(
	"rejects invalid published destinations before changing public bindings: %j",
	async (change) => {
		const f = fixture();
		await expect(f.envoy.configureRoutes({ "app.demo": { ...web, ...change } })).rejects.toThrow(EnvoyClientError);
		expect(f.bindings).not.toHaveBeenCalled();
		expect(f.apply).not.toHaveBeenCalled();
	},
);
