import { expect, test } from "vitest";

import { testConfig } from "../util/test/config.ts";
import { EnvoyService } from "./envoy-service.ts";
import { EnvoyClientError, type EnvoyConfiguration } from "./types.ts";

interface RouteAction {
	cluster?: string;
	timeout?: string;
	idle_timeout?: string;
	upgrade_configs?: { upgrade_type: string; enabled: boolean }[];
}

interface TestRoute {
	match: unknown;
	route?: RouteAction;
	redirect?: unknown;
	direct_response?: { status: number };
}

interface TestVirtualHost {
	name: string;
	domains: string[];
	routes: TestRoute[];
}

const configuredHosts = (configuration: EnvoyConfiguration | undefined, includeRedirect = false): TestVirtualHost[] => {
	const listeners = JSON.parse(JSON.stringify(configuration?.listeners)) as {
		filter_chains: {
			filters: { typed_config: { route_config?: { virtual_hosts: TestVirtualHost[] } } }[];
		}[];
	}[];
	return listeners
		.flatMap((listener) =>
			listener.filter_chains
				.flatMap((chain) =>
					chain.filters.map((filter) => filter.typed_config.route_config?.virtual_hosts ?? []),
				)
				.flat(),
		)
		.filter(({ name }) => includeRedirect || name !== "redirect");
};

/** Ordinary routes are proxied routes without long-lived stream or upgrade overrides. */
const ordinaryRoutes = (hosts: TestVirtualHost[]): TestRoute[] =>
	hosts
		.flatMap((host) => host.routes)
		.filter((route) => route.route && !route.route.idle_timeout && !route.route.upgrade_configs);

test("places management and auth independently and excludes tailnet names from the public redirect", async () => {
	let configuration: EnvoyConfiguration | undefined;
	const service = new EnvoyService(
		{
			bootstrap: async () => {},
			apply: async (value) => {
				configuration = value;
			},
		},
		testConfig({
			ingress: {
				baseDomain: "example.test",
				httpPort: 8081,
				httpsPort: 9443,
				management: { network: "tailscale" },
			},
			services: { demo: { remote: "local", branch: "main", descriptorPath: "/demo.yaml" } },
		}),
	);
	const hosts = (name: string) =>
		configuredHosts(
			{
				clusters: [],
				listeners: configuration!.listeners.filter((listener) => listener.name === name),
			},
			true,
		);
	const web = { address: "10.0.0.2", port: 3000, network: "internet" as const, auth: true };
	const routes = { "app.demo": web, "private.demo": { ...web, network: "tailscale" as const, primary: true } };
	await service.configureRoutes(routes, false, "172.27.0.2", true);
	expect(hosts("http").flatMap((host) => host.domains)).toEqual([
		"auth.example.test",
		"auth.example.test:*",
		"app.demo.example.test",
		"app.demo.example.test:*",
	]);
	expect(hosts("https").map((host) => host.name)).toEqual(["management-probe", "auth", "app.demo"]);
	const probe = hosts("https").find(({ name }) => name === "management-probe")!;
	expect(probe.domains).toEqual(["paas-internet-probe.example.test:9443"]);
	expect(probe.routes.map(({ match }) => match)).toEqual(
		["OPTIONS", "POST"].map((method) => ({
			path: "/_paas/management-cutover/probe",
			headers: [{ name: ":method", string_match: { exact: method } }],
		})),
	);
	const gateway = "tailscale-172.27.0.2";
	expect(hosts(gateway).map((host) => host.name)).toEqual(["health", "management", "private.demo"]);
	const management = hosts(gateway).find(({ name }) => name === "management")!;
	expect(management.domains).toEqual(["example.test"]);
	expect(
		management.routes.filter((route) => route.route).every((route) => route.route!.cluster === "paas-tailscale"),
	).toBe(true);
	const tailnetHttp = "tailscale-http-172.27.0.2";
	expect(configuration?.listeners.find(({ name }) => name === tailnetHttp)).toMatchObject({
		address: { socket_address: { address: "172.27.0.2", port_value: 18080 } },
	});
	expect(hosts(tailnetHttp).find(({ name }) => name === "redirect")).toMatchObject({
		domains: [
			"example.test",
			"example.test:80",
			"private.demo.example.test",
			"private.demo.example.test:80",
			"demo.example.test",
			"demo.example.test:80",
		],
		routes: [{ redirect: { https_redirect: true } }],
	});
	expect(hosts("http")[0]?.routes).toMatchObject([{ redirect: { https_redirect: true, port_redirect: 9443 } }]);
	await service.configureRoutes({ "app.demo": { ...web, auth: false } }, false, "172.27.0.2", true);
	expect(hosts("https").map((host) => host.name)).toEqual(["management-probe", "app.demo"]);
	expect(hosts(gateway).map((host) => host.name)).toEqual(["health", "auth", "management"]);
	await service.configureRoutes({}, false, "172.27.0.2", false);
	expect(hosts(gateway).map((host) => host.name)).toEqual(["health"]);
	expect(hosts(tailnetHttp).map((host) => host.name)).toEqual(["health"]);
	expect(hosts("http")).toEqual([]);
});

test.each([443])("binds gateway health exclusively to its IPv4 bridge address (TLS %s)", async (httpsPort) => {
	let configuration: EnvoyConfiguration | undefined;
	const envoy = new EnvoyService(
		{
			bootstrap: async () => {},
			apply: async (value) => {
				configuration = value;
			},
		},
		testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
	);
	await envoy.configureRoutes({}, false, "172.27.0.2");
	const listener = configuration?.listeners.find(({ name }) => name === "tailscale-172.27.0.2");
	expect(listener).toMatchObject({
		address: { socket_address: { address: "172.27.0.2", port_value: 18443 } },
		freebind: true,
	});
	expect(configuredHosts({ clusters: [], listeners: [listener!] })[0]?.routes).toMatchObject([
		{ direct_response: { status: 204 } },
	]);
	await envoy.configureRoutes({});
	expect(configuration?.listeners.some(({ name }) => name.startsWith("tailscale-"))).toBe(false);
});

test.each([undefined, 443])("enforces HTTPS-only HSTS at the listener (TLS %s)", async (httpsPort) => {
	let configuration: EnvoyConfiguration | undefined;
	await new EnvoyService(
		{
			bootstrap: async () => {},
			apply: async (value) => {
				configuration = value;
			},
		},
		testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
	).configureRoutes({});

	const http = configuration!.listeners.find(({ name }) => name === "http");
	expect(http).toBeDefined();
	expect(JSON.stringify(http)).toContain('"remove":"strict-transport-security"');
	expect(JSON.stringify(http)).not.toContain("max-age=");
	if (!httpsPort) return;

	const https = configuration!.listeners.find(({ name }) => name === "https");
	const header = {
		header: { key: "strict-transport-security", value: "max-age=31536000" },
		append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
	};
	expect(https).toMatchObject({
		filter_chains: [
			{
				filters: [
					{
						typed_config: {
							http_filters: [
								{ typed_config: { mutations: { response_mutations: [{ append: header }] } } },
								{ name: "envoy.filters.http.ext_authz" },
								{ name: "envoy.filters.http.router" },
							],
							local_reply_config: { mappers: [{ headers_to_add: [header] }] },
						},
					},
				],
			},
		],
	});
});

test.each([undefined, 443])(
	"management pause/resume can outlast graceful container shutdown (TLS %s)",
	async (httpsPort) => {
		let configuration: EnvoyConfiguration | undefined;
		await new EnvoyService(
			{
				bootstrap: async () => {},
				apply: async (value) => {
					configuration = value;
				},
			},
			testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
		).configureRoutes({});
		const text = JSON.stringify(configuration?.listeners);
		expect(text).toContain(
			JSON.stringify({
				match: {
					safe_regex: { google_re2: {}, regex: "/api/ui/services/[^/]+/(pause|resume)" },
					headers: [{ name: ":method", string_match: { exact: "POST" } }],
				},
				route: { cluster: "paas", timeout: "0s", idle_timeout: "0s" },
			}),
		);
	},
);

test.each([undefined, 443])(
	"strips supplied identity before authorization on every listener, TLS %s",
	async (httpsPort) => {
		let configuration: EnvoyConfiguration | undefined;
		await new EnvoyService(
			{
				bootstrap: async () => {},
				apply: async (value) => {
					configuration = value;
				},
			},
			testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
		).configureRoutes({});
		const listeners: {
			filter_chains: {
				filters: { typed_config: { http_filters: { name: string; typed_config: unknown }[] } }[];
			}[];
		}[] = JSON.parse(JSON.stringify(configuration!.listeners));
		for (const listener of listeners)
			for (const chain of listener.filter_chains)
				for (const filter of chain.filters) {
					const filters = filter.typed_config.http_filters;
					expect(filters.at(0)).toMatchObject({
						name: "envoy.filters.http.header_mutation",
						typed_config: {
							mutations: {
								request_mutations: [
									{ remove: "x-webauth-user" },
									{ remove: "x-webauth-email" },
									{ remove: "x-webauth-fullname" },
									{ remove: "x-paas-passkey-client-address" },
									{ remove: "x-paas-route-binding" },
								],
							},
						},
					});
					const auth = filters.find((entry) => entry.name === "envoy.filters.http.ext_authz");
					if (auth)
						expect(auth.typed_config).toMatchObject({
							http_service: {
								authorization_response: {
									allowed_upstream_headers: {
										patterns: expect.arrayContaining([
											{ exact: "x-webauth-user" },
											{ exact: "x-webauth-email" },
											{ exact: "x-webauth-fullname" },
										]),
									},
								},
							},
						});
				}
	},
);

test.each([undefined, 443])(
	"all ingress listeners emit structured access logs without queries or credentials (HTTPS %s)",
	async (httpsPort) => {
		let configuration: EnvoyConfiguration | undefined;
		await new EnvoyService(
			{
				bootstrap: async () => {},
				apply: async (value) => {
					configuration = value;
				},
			},
			testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
		).configureRoutes({});
		const listeners: { filter_chains: { filters: { typed_config: { access_log?: unknown[] } }[] }[] }[] =
			JSON.parse(JSON.stringify(configuration!.listeners));
		for (const listener of listeners)
			for (const chain of listener.filter_chains)
				for (const filter of chain.filters) {
					const logs = JSON.stringify(filter.typed_config.access_log);
					expect(logs).toContain("envoy.access_loggers.stdout");
					expect(logs).toContain("%REQ_WITHOUT_QUERY(:PATH)%");
					expect(logs).toContain("%UPSTREAM_CLUSTER%");
					expect(logs).toContain("%RESPONSE_CODE_DETAILS%");
					expect(logs).not.toMatch(/cookie|authorization|location|REQ\(:PATH\)|X-ENVOY-ORIGINAL-PATH/i);
				}
	},
);

test.each([undefined, 443])(
	"static routes use the isolated serving listener and shared primary host, TLS %s",
	async (httpsPort) => {
		let configuration: EnvoyConfiguration | undefined;
		await new EnvoyService(
			{
				bootstrap: async () => {},
				apply: async (value) => {
					configuration = value;
				},
			},
			testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
		).configureRoutes({
			"site.demo": {
				address: "127.0.0.1",
				port: 8081,
				static: true,
				network: "internet" as const,
				auth: httpsPort !== undefined,
				primary: true,
			},
			"app.demo": { address: "10.0.0.2", port: 80, network: "internet" as const, auth: false, primary: false },
		});
		const name = httpsPort ? "static-private-service-site.demo" : "static-service-site.demo";
		const cluster = configuration?.clusters.find((cluster) => cluster.name === name);
		expect(cluster).toMatchObject({
			type: "STATIC",
			load_assignment: {
				endpoints: [
					{
						lb_endpoints: [
							{
								endpoint: {
									address: { pipe: { path: "/var/homelab-paas/_paas/static-ingress/static.sock" } },
								},
							},
						],
					},
				],
			},
		});
		const text = JSON.stringify(configuration?.listeners);
		expect(text).toContain(
			'"domains":["site.demo.example.test","site.demo.example.test:*","demo.example.test","demo.example.test:*"]',
		);
		// Static hosts have one ordinary route, with the listener's normal authorization filter.
		expect(text).toContain(`"routes":[{"match":{"prefix":"/"},"route":{"cluster":"${name}","timeout":"60s"}}]`);
		if (httpsPort) expect(text).toContain('"failure_mode_allow":false');
	},
);

test.each([undefined, 443])(
	"workload WebSockets retain ingress authorization while other management routes reject upgrades (HTTPS %s)",
	async (httpsPort) => {
		let configuration: EnvoyConfiguration | undefined;
		await new EnvoyService(
			{
				bootstrap: async () => {},
				apply: async (value) => {
					configuration = value;
				},
			},
			testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
		).configureRoutes({
			"app.demo": {
				address: "10.0.0.2",
				port: 8080,
				healthcheckPath: "/health",
				network: "internet" as const,
				auth: httpsPort !== undefined,
				primary: true,
			},
		});
		const text = JSON.stringify(configuration?.listeners);
		expect(text.match(/"upgrade_type":"websocket","enabled":true/g)).toHaveLength(2);
		const cluster = httpsPort ? "private-service-app.demo" : "service-app.demo";
		expect(configuredHosts(configuration)).toContainEqual(
			expect.objectContaining({
				name: "app.demo",
				request_headers_to_remove: ["x-paas-route-binding"],
				routes: [
					{
						match: {
							prefix: "/",
							headers: [{ name: "upgrade", string_match: { exact: "websocket", ignore_case: true } }],
						},
						route: {
							cluster,
							timeout: "0s",
							idle_timeout: "300s",
							upgrade_configs: [{ upgrade_type: "websocket", enabled: true }],
						},
					},
					{ match: { prefix: "/" }, route: { cluster, timeout: "60s" } },
				],
			}),
		);
		expect(text).toContain(httpsPort ? "app.demo;v2-internet-session-web" : "app.demo;v2-internet-anonymous-web");
		expect(text).toContain(
			'"match":{"path":"/api/ui/live"},"route":{"cluster":"paas","timeout":"0s","idle_timeout":"0s","upgrade_configs":[{"upgrade_type":"websocket","enabled":true}]}',
		);
		expect(text).toContain('"upgrade_type":"websocket","enabled":false');
		if (httpsPort) {
			expect(text).toContain('"name":"envoy.filters.http.ext_authz"');
			expect(text).toContain('"failure_mode_allow":false');
			expect(text).toContain('"allowed_upstream_headers":{"patterns":[{"exact":"cookie"},{"exact":"location"},');
		}
	},
);

test.each([undefined, 443])(
	"routes independent resource hosts with one primary alias, HTTPS port %s",
	async (httpsPort) => {
		let configuration: EnvoyConfiguration | undefined;
		const service = new EnvoyService(
			{
				async bootstrap() {},
				async apply(value) {
					configuration = value;
				},
			},
			testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
		);
		await service.configureRoutes({
			"app.demo": {
				address: "10.0.0.1",
				port: 80,
				healthcheckPath: "/ready",
				network: "internet" as const,
				auth: false,
				primary: true,
			},
			"admin.demo": {
				address: "10.0.0.2",
				port: 8080,
				healthcheckPath: "/health",
				network: "internet" as const,
				auth: false,
				primary: false,
			},
		});
		const text = JSON.stringify(configuration?.listeners);
		expect(text).toContain(
			'"domains":["app.demo.example.test","app.demo.example.test:*","demo.example.test","demo.example.test:*"]',
		);
		expect(text).toContain('"domains":["admin.demo.example.test","admin.demo.example.test:*"]');
		expect(configuration?.clusters.map(({ name }) => name)).toEqual([
			"paas",
			"paas-tailscale",
			"paas-auth",
			"paas-auth-tailscale",
			"service-admin.demo",
			"service-app.demo",
		]);
	},
);

test.each([undefined, null])("omits Envoy health checks without an explicit path: %s", async (healthcheckPath) => {
	let configuration: EnvoyConfiguration | undefined;
	const service = new EnvoyService(
		{
			bootstrap: async () => {},
			apply: async (value) => {
				configuration = value;
			},
		},
		testConfig({ ingress: { baseDomain: "example.test", httpPort: 80 } }),
	);
	await service.configureRoutes({
		demo: { address: "10.0.0.2", port: 8080, healthcheckPath, network: "internet" as const, auth: false },
	});
	expect(configuration?.clusters.find(({ name }) => name === "service-demo")).not.toHaveProperty("health_checks");
});

test("bootstrap delegates discovery initialization to the client", async () => {
	let initialized = false;
	const service = new EnvoyService(
		{
			async bootstrap() {
				initialized = true;
			},
			async apply() {},
		},
		testConfig({ ingress: { baseDomain: "example.test", httpPort: 80 } }),
	);
	await service.bootstrap();
	expect(initialized).toBe(true);
});

test("formats service destinations, health checks, stable hostnames, and withdrawal", async () => {
	const configurations: EnvoyConfiguration[] = [];
	const service = new EnvoyService(
		{
			async bootstrap() {},
			async apply(config) {
				configurations.push(config);
			},
		},
		testConfig({
			ingress: {
				baseDomain: "example.test",
				httpPort: 80,
			},
		}),
	);
	await service.configureRoutes({
		demo: { address: "10.0.0.2", port: 3000, healthcheckPath: "/ready", network: "internet" as const, auth: false },
	});
	expect(configurations.at(0)?.clusters).toContainEqual(
		expect.objectContaining({
			name: "service-demo",
			type: "STATIC",
			load_assignment: {
				cluster_name: "service-demo",
				endpoints: [
					{
						lb_endpoints: [
							{ endpoint: { address: { socket_address: { address: "10.0.0.2", port_value: 3000 } } } },
						],
					},
				],
			},
			health_checks: [expect.objectContaining({ http_health_check: { path: "/ready" } })],
			common_lb_config: { healthy_panic_threshold: { value: 0 } },
		}),
	);
	expect(JSON.stringify(configurations.at(0)?.listeners)).toContain("demo.example.test");
	await service.configureRoutes({});
	expect(configurations.at(-1)?.clusters.map(({ name }) => name)).toEqual([
		"paas",
		"paas-tailscale",
		"paas-auth",
		"paas-auth-tailscale",
	]);
	expect(JSON.stringify(configurations.at(-1)?.listeners)).not.toContain("demo.example.test");
});

test.each([
	{ address: "not-an-ip", port: 80, healthcheckPath: "/ready", network: "internet" as const, auth: false },
	{ address: "10.0.0.2", port: 0, healthcheckPath: "/ready", network: "internet" as const, auth: false },
	{ address: "10.0.0.2", port: 80, healthcheckPath: "ready", network: "internet" as const, auth: false },
])("rejects unusable destinations before publication", async (endpoint) => {
	let calls = 0;
	const service = new EnvoyService(
		{
			async bootstrap() {},
			async apply() {
				calls++;
			},
		},
		testConfig({ ingress: { baseDomain: "example.test", httpPort: 80 } }),
	);
	await expect(service.configureRoutes({ demo: endpoint })).rejects.toThrow(EnvoyClientError);
	expect(calls).toBe(0);
});

test("secures external traffic with SDS, fail-closed authorization and isolated login routes", async () => {
	const configurations: EnvoyConfiguration[] = [];
	const service = new EnvoyService(
		{
			async bootstrap() {},
			async apply(config) {
				configurations.push(config);
			},
		},
		testConfig({ ingress: { baseDomain: "apps.example.com", httpPort: 80, httpsPort: 443 } }),
	);
	await service.configureRoutes({
		demo: { address: "10.0.0.2", port: 3000, healthcheckPath: "/health", network: "internet" as const, auth: true },
	});
	const listeners = configurations.at(0)!.listeners;
	expect(listeners.map(({ name }) => name)).toEqual(["http", "https"]);
	const text = JSON.stringify(listeners);
	expect(text).toContain("https_redirect");
	expect(text).toContain("auth.apps.example.com");
	expect(text).toContain("/auth/callback");
	const hosts = configuredHosts(configurations.at(0));
	const authHost = hosts.find(({ domains }) => domains.includes("auth.apps.example.com"))!;
	expect(authHost.routes).toEqual(
		[
			{ path: "/oauth/github/login" },
			{ path: "/auth/callback" },
			{ path: "/auth/login" },
			{ path: "/auth/passkey/options" },
			{ path: "/auth/passkey/verify" },
			{ prefix: "/assets/" },
		].map((match) => ({
			match,
			route: { cluster: "paas", timeout: "60s" },
			...("path" in match && match.path === "/auth/passkey/options"
				? {
						request_headers_to_add: [
							{
								header: {
									key: "x-paas-passkey-client-address",
									value: "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%",
								},
								append_action: "OVERWRITE_IF_EXISTS_OR_ADD",
							},
						],
					}
				: {}),
			typed_per_filter_config: {
				"envoy.filters.http.ext_authz": {
					"@type": "type.googleapis.com/envoy.extensions.filters.http.ext_authz.v3.ExtAuthzPerRoute",
					disabled: true,
				},
			},
		})),
	);
	expect(text).toContain("/var/homelab-paas/_paas/envoy/sds.yaml");
	expect(text).toContain('"failure_mode_allow":false');
	expect(text).toContain('"path_prefix":"/auth/check"');
	expect(text).toContain('"allowed_upstream_headers":{"patterns":[{"exact":"cookie"},{"exact":"location"},');
	expect(text).toContain('"name":"management","domains":["apps.example.com"]');
	expect(text).toContain('"match":{"prefix":"/"},"route":{"cluster":"paas","timeout":"60s"}');
	expect(text).toContain('"match":{"prefix":"/auth/"},"direct_response":{"status":404}');
});

test.each([undefined, 443])(
	"gives every ordinary ingress route a 60-second request timeout (TLS %s)",
	async (httpsPort) => {
		let configuration: EnvoyConfiguration | undefined;
		await new EnvoyService(
			{
				bootstrap: async () => {},
				apply: async (value) => {
					configuration = value;
				},
			},
			testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
		).configureRoutes({
			"site.demo": {
				address: "127.0.0.1",
				port: 8081,
				static: true,
				network: "internet" as const,
				auth: false,
				primary: true,
			},
			"app.demo": {
				address: "10.0.0.2",
				port: 3000,
				healthcheckPath: "/health",
				network: "internet" as const,
				auth: false,
				primary: false,
			},
		});
		const ordinary = ordinaryRoutes(configuredHosts(configuration));
		// Management catch-all, static host, workload host and, over HTTPS, the auth host routes.
		expect(ordinary).toHaveLength(httpsPort === undefined ? 3 : 10);
		for (const route of ordinary) expect(route.route).toMatchObject({ timeout: "60s" });
	},
);

test.each([undefined, 443])(
	"retains long-lived stream timeouts and management route order (TLS %s)",
	async (httpsPort) => {
		let configuration: EnvoyConfiguration | undefined;
		await new EnvoyService(
			{
				bootstrap: async () => {},
				apply: async (value) => {
					configuration = value;
				},
			},
			testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort } }),
		).configureRoutes({
			"app.demo": {
				address: "10.0.0.2",
				port: 3000,
				healthcheckPath: "/health",
				network: "internet" as const,
				auth: false,
				primary: true,
			},
		});
		const hosts = configuredHosts(configuration);
		const management = hosts.find((host) => host.domains.includes("example.test"))!;
		expect(management.routes.map((route) => route.match)).toEqual([
			{ path: "/api/ui/live" },
			{
				safe_regex: { google_re2: {}, regex: "/api/ui/services/[^/]+/(pause|resume)" },
				headers: [{ name: ":method", string_match: { exact: "POST" } }],
			},
			...(httpsPort === undefined ? [] : [{ prefix: "/api/ui/" }]),
			...(httpsPort === undefined ? [] : ["/api/", "/auth/", "/oauth/", "/health"].map((prefix) => ({ prefix }))),
			{ prefix: "/" },
		]);
		expect(management.routes.map((route) => route.route)).toEqual([
			{
				cluster: "paas",
				timeout: "0s",
				idle_timeout: "0s",
				upgrade_configs: [{ upgrade_type: "websocket", enabled: true }],
			},
			{ cluster: "paas", timeout: "0s", idle_timeout: "0s" },
			...(httpsPort === undefined ? [] : [{ cluster: "paas", timeout: "60s" }]),
			...(httpsPort === undefined ? [] : new Array(4).fill(undefined)),
			{ cluster: "paas", timeout: "60s" },
		]);
		const workload = hosts.find((host) => host.domains.includes("app.demo.example.test"))!;
		expect(workload.routes.map((route) => route.route)).toEqual([
			{
				cluster: "service-app.demo",
				timeout: "0s",
				idle_timeout: "300s",
				upgrade_configs: [{ upgrade_type: "websocket", enabled: true }],
			},
			{ cluster: "service-app.demo", timeout: "60s" },
		]);
	},
);

test("leaves HTTPS redirects, direct responses and the authorization timeout unchanged", async () => {
	let configuration: EnvoyConfiguration | undefined;
	await new EnvoyService(
		{
			bootstrap: async () => {},
			apply: async (value) => {
				configuration = value;
			},
		},
		testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort: 443 } }),
	).configureRoutes({
		"app.demo": { address: "10.0.0.2", port: 3000, network: "internet" as const, auth: true, primary: true },
	});
	const hosts = configuredHosts(configuration);
	const redirect = configuredHosts(configuration, true).find((host) => host.name === "redirect")!;
	const [redirectRoute] = redirect.routes;
	expect(redirect.routes).toHaveLength(1);
	expect(redirectRoute).not.toHaveProperty("route");
	expect(JSON.stringify(redirectRoute?.redirect)).toContain("https_redirect");
	for (const route of ordinaryRoutes(hosts)) expect(route.route).toMatchObject({ timeout: "60s" });
	const text = JSON.stringify(configuration?.listeners);
	expect(text.match(/"direct_response":\{"status":404\}/g)).toHaveLength(4);
	expect(text).toContain('"server_uri":{"uri":"http://paas-auth","cluster":"paas-auth","timeout":"2s"}');
	const auth = hosts.find((host) => host.name === "auth")!;
	for (const route of auth.routes) {
		expect(route.route).toMatchObject({ cluster: "paas", timeout: "60s" });
		expect(route).toHaveProperty("typed_per_filter_config");
	}
});

test("publishes tailnet workload hosts and aliases only after gateway and TLS verification", async () => {
	const config = testConfig();
	let configuration: EnvoyConfiguration | undefined;
	const service = new EnvoyService(
		{
			bootstrap: async () => {},
			apply: async (value) => {
				configuration = value;
			},
		},
		config,
	);
	const routes = {
		"web.demo": { network: "internet", auth: false, address: "10.0.0.2", port: 80 },
		"site.demo": {
			network: "tailscale",
			auth: true,
			address: "127.0.0.1",
			port: 8081,
			static: true,
			primary: true,
		},
	} as const;
	for (const [gateway, verified] of [
		[undefined, true],
		["172.27.0.2", false],
	] as const) {
		await service.configureRoutes(routes, false, gateway, verified);
		expect(JSON.stringify(configuration)).not.toContain("site.demo.example.test");
		expect(JSON.stringify(configuration)).toContain("web.demo.example.test");
	}
	await service.configureRoutes(routes, false, "172.27.0.2", true);
	const publicListeners = configuration!.listeners.filter((listener) => !listener.name.startsWith("tailscale-"));
	expect(JSON.stringify(publicListeners)).not.toContain('"demo.example.test"');
	const tailnet = configuration!.listeners.find((listener) => listener.name.startsWith("tailscale-"));
	expect(JSON.stringify(tailnet)).not.toContain("web.demo.example.test");
	expect(JSON.stringify(tailnet)).toContain("site.demo.example.test");
	expect(JSON.stringify(configuration!.clusters)).toContain("tail-static.sock");
	config.getTlsConfig = () => undefined;
	await service.configureRoutes(routes, false, "172.27.0.2", true);
	expect(JSON.stringify(configuration)).not.toContain("site.demo.example.test");
	expect(JSON.stringify(configuration)).toContain("web.demo.example.test");
});
