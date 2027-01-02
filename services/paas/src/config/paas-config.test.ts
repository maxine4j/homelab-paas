import { fileURLToPath } from "node:url";

import { expect, test } from "vitest";

import { readFile } from "../util/file.ts";
import { TestPaasConfig as PaasConfig } from "../util/test/config.ts";
import { captureLogs } from "../util/test/logs.ts";
import { decodeDescriptorYaml, deriveClusterId, parseConfig } from "./paas-config.ts";

test("Forgejo keeps authenticated internet HTTP and a separate SSH host port", async () => {
	const content = await readFile(fileURLToPath(new URL("../../../git/git.sd.yaml", import.meta.url)));
	expect(decodeDescriptorYaml(content!, "git", undefined, "example.test").resources["forgejo"]).toMatchObject({
		ingress: { network: "internet", auth: true, port: 3000 },
		hostPorts: [{ protocol: "tcp", containerPort: 22, hostPort: 2222, bindAddress: "0.0.0.0" }],
		env: expect.arrayContaining([
			{ name: "FORGEJO__server__ROOT_URL", value: "https://git.public.example.test/" },
			{ name: "FORGEJO__service__ENABLE_REVERSE_PROXY_EMAIL", value: "true" },
		]),
	});
});

test.each([
	["test-service", "test-service.sd.yaml", "internet"],
	["test-service-tailscale", "test-service.tailscale.sd.yaml", "tailscale"],
])("%s uses the published commit image and explicit ingress", async (serviceId, filename, network) => {
	const content = await readFile(fileURLToPath(new URL(`../../../test-service/${filename}`, import.meta.url)));
	const revision = "abcdef0123456789abcdef0123456789abcdef01";
	expect(decodeDescriptorYaml(content!, serviceId, revision).resources["app"]).toMatchObject({
		image: `ghcr.io/maxine4j/homelab-paas/test-service:${revision}`,
		ingress: { network, auth: true, port: 8080 },
	});
});

test("expands domain templates per resource only in literal environment values", () => {
	const content = JSON.stringify({
		version: 1,
		metadata: { serviceId: "git" },
		resources: {
			forgejo: {
				type: "web",
				image: "forgejo:1",
				ingress: { port: 3000 },
				env: [
					{
						name: "URL",
						value: "https://${SERVICE_DOMAIN}/?base=${BASE_DOMAIN}&resource=${RESOURCE_DOMAIN}",
					},
					{ name: "TOKEN", secret: true },
				],
			},
			jobs: {
				type: "worker",
				image: "jobs:1",
				healthcheckPort: 80,
				env: [{ name: "HOST", value: "${SERVICE_DOMAIN}" }],
			},
		},
	});
	const decoded = decodeDescriptorYaml(content, "git", undefined, "example.test");
	expect(decoded.resources["forgejo"]).toMatchObject({
		env: [
			{
				name: "URL",
				value: "https://git.internal.example.test/?base=example.test&resource=forgejo--git.internal.example.test",
			},
			{ name: "TOKEN", secret: true },
		],
	});
	expect(decoded.resources["jobs"]).toMatchObject({ env: [{ name: "HOST", value: "git.internal.example.test" }] });
	expect(() => decodeDescriptorYaml(content, "git")).toThrow("Invalid service descriptor");
});

test("expands service and resource templates using their own network and rejects unavailable hostnames", () => {
	const app = {
		...descriptor.resources.app,
		primary: true,
		ingress: { port: 8080, network: "internet" },
	};
	const admin = {
		...descriptor.resources.app,
		ingress: { port: 8080 },
		env: [{ name: "HOSTS", value: "${SERVICE_DOMAIN} ${RESOURCE_DOMAIN}" }],
	};
	const parse = (resources: Record<string, unknown>) =>
		decodeDescriptorYaml(JSON.stringify({ ...descriptor, resources }), "test-service", undefined, "example.test");
	expect(parse({ app, admin }).resources["admin"]).toMatchObject({
		env: [{ name: "HOSTS", value: "test-service.public.example.test admin--test-service.internal.example.test" }],
	});
	const worker = { type: "worker", image: "jobs:1", healthcheckPort: 80 };
	expect(() => parse({ app, worker: { ...worker, env: [{ name: "HOST", value: "${RESOURCE_DOMAIN}" }] } })).toThrow();
	expect(() => parse({ worker: { ...worker, env: [{ name: "HOST", value: "${SERVICE_DOMAIN}" }] } })).toThrow();
});

test.each(["${UNKNOWN}", "${BASE_DOMAIN", "${SERVICE_DOMAIN:7}", "${}"])(
	"rejects invalid env templates %s",
	(value) => {
		const content = JSON.stringify({
			...descriptor,
			resources: { app: { ...descriptor.resources.app, env: [{ name: "URL", value }] } },
		});
		expect(() => decodeDescriptorYaml(content, "test-service", undefined, "example.test")).toThrow(
			"Invalid service descriptor",
		);
	},
);

const descriptor = {
	version: 1,
	metadata: { serviceId: "test-service" },
	resources: {
		app: { type: "web", image: "test-service:local", ingress: { network: "internet", auth: false, port: 8080 } },
	},
};

test("reads control-plane build revision from the configured environment", () => {
	expect(new PaasConfig(async () => undefined, { BUILD_SHA: "abcdef012345" }).getBuildRevision()).toBe(
		"abcdef012345",
	);
	expect(new PaasConfig(async () => undefined).getBuildRevision()).toBe("unknown");
});

test("one Git poll interval defaults to five minutes, preserves explicit values and rejects the removed fetch field", () => {
	const base = {
		...minimumConfig,
		git: { pollIntervalSeconds: 5, operationTimeoutSeconds: 60 },
		reconciliation: { retryBackoffSeconds: 5, maxRetryBackoffSeconds: 60 },
		services: {},
	};
	expect(parseConfig(base).git).toEqual({ pollIntervalSeconds: 5, operationTimeoutSeconds: 60 });
	expect(parseConfig({ ...base, git: { operationTimeoutSeconds: 60 } }).git.pollIntervalSeconds).toBe(300);
	expect(() => parseConfig({ ...base, git: { ...base.git, fetchIntervalSeconds: 60 } })).toThrow();
	expect(() => parseConfig({ ...base, git: { ...base.git, fetchIntervalSeconds: 0 } })).toThrow();
});

test("repository credentials are optional and must match the remote protocol", () => {
	const base = {
		...minimumConfig,
		git: { pollIntervalSeconds: 5, operationTimeoutSeconds: 60 },
		reconciliation: { retryBackoffSeconds: 5, maxRetryBackoffSeconds: 60 },
	};
	const parse = (source: Record<string, unknown>) => parseConfig({ ...base, services: { demo: source } });
	for (const remote of ["https://example.com/repo", "ssh://git@example.com/repo", "git@example.com:org/repo"])
		expect(parse({ remote }).services["demo"]?.remote).toBe(remote);
	expect(parse({ remote: "https://example.com/repo", accessToken: "private-token" }).services["demo"]).toHaveProperty(
		"accessToken",
		"private-token",
	);
	for (const remote of ["ssh://git@example.com/repo", "git@example.com:org/repo"])
		expect(parse({ remote, privateKeyPath: "/arbitrary/host/key" }).services["demo"]).toHaveProperty(
			"privateKeyPath",
			"/arbitrary/host/key",
		);
	for (const source of [
		{ remote: "https://example.com/repo", privateKeyPath: "/key" },
		{ remote: "git@example.com:org/repo", accessToken: "private-token" },
		{ remote: "ssh://git@example.com/repo", accessToken: "private-token" },
		{ remote: "local", descriptorPath: "/repo/file", accessToken: "private-token" },
		{ remote: "/repo", privateKeyPath: "/key" },
		{ remote: "http://example.com/repo", accessToken: "private-token" },
		{ remote: "ssh://git@example.com/repo", privateKeyPath: "relative/key" },
		{ remote: "https://example.com/repo", accessToken: "" },
		{ remote: "https://example.com/repo", accessToken: "bad\nheader" },
	])
		expect(() => parse(source)).toThrow("Invalid platform configuration");
});

test("resolves only resource image tags using the descriptor commit", () => {
	const value = {
		...descriptor,
		resources: {
			...Object.fromEntries(
				["web", "worker", "postgres", "rabbitmq"].map((type) => [
					type,
					{
						type,
						image: "app:${COMMIT_ID:7}",
						...(type === "web" ? { ingress: { network: "internet", auth: false, port: 8080 } } : {}),
						...(type === "worker" ? { healthcheckPort: 8080 } : {}),
						...(type === "web" || type === "worker"
							? { env: [{ name: "LITERAL", value: "$COMMIT_ID" }] }
							: {}),
					},
				]),
			),
			charts: { type: "dashboard", title: "Charts ${COMMIT_ID:7}", path: "d/charts.json" },
		},
	};
	const parsed = decodeDescriptorYaml(
		JSON.stringify(value),
		"test-service",
		"abcdef0123456789abcdef0123456789abcdef01",
	);
	expect(
		Object.values(parsed.resources).map((resource) => ("image" in resource ? resource.image : undefined)),
	).toEqual([...Array(4).fill("app:abcdef0"), undefined]);
	expect(parsed.resources["charts"]).toEqual({
		type: "dashboard",
		title: "Charts ${COMMIT_ID:7}",
		path: "d/charts.json",
	});
	expect(parsed.resources["web"]).toMatchObject({ env: [{ name: "LITERAL", value: "$COMMIT_ID" }] });
	expect(() => decodeDescriptorYaml(JSON.stringify(value), "test-service")).toThrow("Invalid service descriptor");
});

test("validates the committed metrics descriptor and its built-in dashboard resources", async () => {
	const content = await readFile(fileURLToPath(new URL("../../../metrics/metrics.sd.yaml", import.meta.url)));
	expect(content).toBeDefined();
	const parsed = decodeDescriptorYaml(content!, "metrics", "abcdef0123456789abcdef0123456789abcdef01");
	expect(parsed.resources["docker-overview"]).toEqual({
		type: "dashboard",
		title: "Docker overview",
		path: "services/metrics/dashboards/docker-overview.json",
	});
	expect(parsed.resources["paas-control-plane"]).toEqual({
		type: "dashboard",
		title: "PaaS control plane",
		path: "services/metrics/dashboards/paas-control-plane.json",
	});
	expect(parsed.resources["grafana"]).toMatchObject({
		type: "web",
		volumes: [
			{ mountPath: "/var/lib/grafana", ownership: { uid: 472, gid: 0 } },
			{
				hostPath: "/var/lib/paas/platform/grafana/dashboards",
				mountPath: "/etc/grafana/dashboards",
				readOnly: true,
			},
		],
	});
	expect(parsed.resources["telegraf"]).toMatchObject({
		volumes: expect.arrayContaining([
			{
				hostPath: "/var/lib/paas/platform/telemetry/client",
				mountPath: "/etc/telegraf/telemetry",
				readOnly: true,
			},
		]),
	});
});

test("loads the fixed configuration file and sanitizes YAML and filesystem failures", async () => {
	const paths: string[] = [];
	const configuration = new PaasConfig(async (path) => {
		paths.push(path);
		return "invalid: [secret";
	});
	await expect(configuration.load()).rejects.toThrow("Cannot load platform configuration");
	expect(paths).toEqual(["/etc/paas/config.yaml"]);
	await expect(
		new PaasConfig(async () => {
			throw new Error("secret");
		}).load(),
	).rejects.toThrow("Cannot load platform configuration");
	expect(decodeDescriptorYaml(JSON.stringify(descriptor), "test-service").metadata.serviceId).toBe("test-service");
	expect(() => decodeDescriptorYaml("env: [secret", "test-service")).toThrow("Invalid service descriptor");
});

test("defaults remote branches and requires absolute local paths", () => {
	const config = {
		...minimumConfig,
		git: { pollIntervalSeconds: 5, operationTimeoutSeconds: 60 },
		reconciliation: { retryBackoffSeconds: 5, maxRetryBackoffSeconds: 60 },
		services: { demo: { remote: "https://example.com/repo.git" } },
	};
	expect(parseConfig(config).services["demo"]).toEqual({
		remote: "https://example.com/repo.git",
		branch: "main",
		descriptorPath: "demo.sd.yaml",
	});
	expect(() =>
		parseConfig({ ...config, services: { demo: { remote: "local", descriptorPath: "demo.sd.yaml" } } }),
	).toThrow("Invalid platform configuration");
	expect(
		parseConfig({ ...config, services: { demo: { remote: "local", descriptorPath: "/mnt/repo/demo.sd.yaml" } } })
			.services["demo"]?.remote,
	).toBe("local");
});

const minimumConfig = {
	ingress: { baseDomain: "apps.example.com" },
	dns: { digitalOcean: { apiToken: "digitalocean-sentinel" } },
	services: {},
};

test("normalizes the minimal installed configuration with stable derived identity", () => {
	const config = parseConfig(minimumConfig);
	expect(config).toEqual({
		...minimumConfig,
		metadata: { clusterId: deriveClusterId(minimumConfig.ingress.baseDomain) },
		releaseTrack: "latest",
		git: { pollIntervalSeconds: 300, operationTimeoutSeconds: 60 },
		reconciliation: { retryBackoffSeconds: 5, maxRetryBackoffSeconds: 60 },
	});
	expect(config.metadata.clusterId).toMatch(/^paas-[0-9a-f]{16}$/);
	expect(config.metadata.clusterId).not.toBe(deriveClusterId("other.example.com"));
	expect(parseConfig({ ...minimumConfig, releaseTrack: "stable" }).releaseTrack).toBe("stable");
});

test.each([
	{ version: 1 },
	{ metadata: { clusterId: "legacy" } },
	{ tailscale: {} },
	{ auth: {} },
	{ tls: {} },
	{ ingress: { baseDomain: "apps.example.com", public: true } },
	{ ingress: { baseDomain: "apps.example.com", management: { network: "tailscale" } } },
	{ ingress: { baseDomain: "apps.example.com", httpPort: 80 } },
	{ ingress: { baseDomain: "apps.example.com", httpsPort: 443 } },
	{ dns: undefined },
	{ dns: { digitalOcean: { apiToken: "" } } },
	{ dns: { digitalOcean: { apiToken: "[redacted]" } } },
	{ dns: { digitalOcean: { apiToken: "includes whitespace" } } },
	{ services: undefined },
	{ releaseTrack: "nightly" },
	{ reconciliation: { retryBackoffSeconds: 8, maxRetryBackoffSeconds: 4 } },
])("rejects unsupported or invalid platform configuration %#", (change) => {
	expect(() => parseConfig({ ...minimumConfig, ...change })).toThrow("Invalid platform configuration");
});

test.each([
	"localhost",
	"127.0.0.1",
	"-bad.example.com",
	"bad-.example.com",
	"bad..example.com",
	"has_underscore.example.com",
	"uppercase.Example.com",
	"apps.example.com.",
	"https://apps.example.com",
	"a".repeat(64) + ".test",
	[..."abc"].map((letter) => letter.repeat(61)).join("."),
])("rejects a base domain outside the hostname contract: %s", (baseDomain) => {
	expect(() => parseConfig({ ...minimumConfig, ingress: { baseDomain } })).toThrow("Invalid platform configuration");
});

test("enforces service ID reservations and length in configuration keys", () => {
	const service = { remote: "https://example.com/demo" };
	expect(parseConfig({ ...minimumConfig, services: { ["a".repeat(30)]: service } }).services).toHaveProperty(
		"a".repeat(30),
	);
	for (const id of ["paas", "auth", "a--b", "a".repeat(31)])
		expect(() => parseConfig({ ...minimumConfig, services: { [id]: service } })).toThrow(
			"Invalid platform configuration",
		);
});

test("service membership reflects accepted reloads and excludes inherited properties", async () => {
	let content = JSON.stringify(minimumConfig);
	const config = new PaasConfig(async () => content);
	expect(() => config.hasService("demo")).toThrow("has not been loaded");
	await config.load();
	expect(config.hasService("constructor")).toBe(false);
	expect(config.hasService("demo")).toBe(false);
	content = JSON.stringify({ ...minimumConfig, services: { demo: { remote: "https://example.com/demo" } } });
	await config.reload();
	expect(config.hasService("demo")).toBe(true);
	content = JSON.stringify(minimumConfig);
	await config.reload();
	expect(config.hasService("demo")).toBe(false);
});

test("reload publishes validated settings atomically and getters return independent values", async () => {
	let content = JSON.stringify(minimumConfig);
	const configuration = new PaasConfig(async () => content);
	await configuration.load();
	expect(configuration.getDnsConfig().digitalOcean.apiToken).toBe("digitalocean-sentinel");
	content = JSON.stringify({ ...minimumConfig, services: { demo: { remote: "https://example.com/demo" } } });
	await configuration.reload();
	expect(configuration.getServices()["demo"]?.branch).toBe("main");
	const services = configuration.getServices();
	delete services["demo"];
	expect(configuration.getServices()["demo"]).toBeDefined();
});

test.each(["missing", "unreadable", "syntax", "schema"])(
	"failed %s reload retains settings, logs the cause and recovers",
	async (failure) => {
		let content: string | undefined = JSON.stringify(minimumConfig);
		let unreadable = false;
		const configuration = new PaasConfig(async () => {
			if (unreadable) throw new Error("permission denied");
			return content;
		});
		await configuration.load();
		content = failure === "missing" ? undefined : failure === "syntax" ? "invalid: [" : "version: 9";
		unreadable = failure === "unreadable";
		const capture = captureLogs();
		try {
			await configuration.reload();
		} finally {
			capture.restore();
		}
		expect(configuration.getDnsConfig().digitalOcean.apiToken).toBe("digitalocean-sentinel");
		expect(capture.lines.map((line) => JSON.parse(line))).toEqual(
			expect.arrayContaining([expect.objectContaining({ level: 50, err: expect.anything() })]),
		);
		unreadable = false;
		content = JSON.stringify({
			...minimumConfig,
			dns: { digitalOcean: { apiToken: "new-digitalocean-token" } },
		});
		await configuration.reload();
		expect(configuration.getDnsConfig().digitalOcean.apiToken).toBe("new-digitalocean-token");
	},
);

test("rejects base domain changes atomically across reloads", async () => {
	let content = JSON.stringify(minimumConfig);
	const configuration = new PaasConfig(async () => content);
	await configuration.load();
	const before = configuration.getEditableConfig();
	content = JSON.stringify({
		...minimumConfig,
		ingress: { baseDomain: "other.example.com" },
		git: { pollIntervalSeconds: 99 },
	});
	const capture = captureLogs();
	try {
		await configuration.reload();
	} finally {
		capture.restore();
	}
	expect(configuration.getEditableConfig()).toEqual(before);
	expect(capture.lines.join("")).toContain("base domain is immutable");
});

test("all getters reject access before initialization and protect nested configuration from mutation", async () => {
	const configuration = new PaasConfig(async () => JSON.stringify(minimumConfig));
	expect(() => configuration.getEditableConfig()).toThrow("has not been loaded");
	const snapshot = await configuration.load();
	snapshot.metadata.clusterId = "changed";
	configuration.getDnsConfig().digitalOcean.apiToken = "changed";
	configuration.getGitConfig().operationTimeoutSeconds = 999;
	configuration.getReconciliationConfig().retryBackoffSeconds = 999;
	configuration.getIngressConfig().baseDomain = "changed";
	const { metadata: _metadata, ...config } = parseConfig(minimumConfig);
	expect(configuration.getEditableConfig().config).toEqual(configuration.sanitize(config));
});

test("rejects platform YAML warnings without exposing source", async () => {
	await expect(new PaasConfig(async () => `!private-secret ${JSON.stringify(minimumConfig)}`).load()).rejects.toEqual(
		new Error(
			"Cannot load platform configuration; check /etc/paas/config.yaml against the platform configuration contract",
		),
	);
});

test("rejects descriptor YAML warnings without exposing source", () => {
	expect(() => decodeDescriptorYaml(`!private-secret ${JSON.stringify(descriptor)}`, "test-service")).toThrow(
		new Error("Invalid service descriptor: check service identity and resource configuration"),
	);
});

test("accepts a public ingress target outside the platform domain", () => {
	const parseTarget = (publicIngressTarget: string) =>
		parseConfig({
			...minimumConfig,
			dns: { ...minimumConfig.dns, publicIngressTarget },
		}).dns.publicIngressTarget;
	expect(parseTarget("Proxy.Example.NET.")).toBe("proxy.example.net");
	expect(parseTarget("198.51.100.7")).toBe("198.51.100.7");
	expect(parseTarget("2001:0DB8::7")).toBe("2001:db8::7");
	for (const target of [
		minimumConfig.ingress.baseDomain,
		`auth.internal.${minimumConfig.ingress.baseDomain}`,
		"100.83.184.122",
		"fd7a:115c:a1e0::7",
		"https://proxy.example.net",
	]) {
		expect(() => parseTarget(target)).toThrow("Invalid platform configuration");
	}
});
