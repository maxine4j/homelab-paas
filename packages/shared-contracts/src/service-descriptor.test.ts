import { expect, test } from "vitest";

import { parseDescriptor } from "./service-descriptor.ts";

const descriptor = {
	version: 1,
	metadata: { serviceId: "test-service" },
	resources: {
		app: { type: "web", image: "test-service:local", ingress: { network: "internet", auth: false, port: 8080 } },
	},
};

test.each(["web", "static"])("normalizes independent ingress policies for %s", (type) => {
	const resource = type === "web" ? { type, image: "app:1" } : { type, path: "dist" };
	const port = type === "web" ? { port: 3000 } : {};
	const parse = (ingress: unknown) =>
		parseDescriptor({ ...descriptor, resources: { app: { ...resource, ingress } } }, "test-service").resources[
			"app"
		];
	expect(parse(port)).toMatchObject({ ingress: { ...port, network: "tailscale", auth: true } });
	expect(parse({ ...port, auth: false })).toMatchObject({ ingress: { ...port, network: "tailscale", auth: false } });
	expect(parse({ ...port, network: "internet" })).toMatchObject({
		ingress: { ...port, network: "internet", auth: true },
	});
	for (const auth of [true, false]) {
		for (const network of ["internet", "tailscale"])
			expect(parse({ ...port, network, auth })).toMatchObject({ ingress: { ...port, network, auth } });
	}
	for (const invalid of [
		{ network: "lan" },
		{ network: false },
		{ auth: "false" },
		{ auth: null },
		{ public: "true" },
		{ public: false },
		{ public: true },
		{ public: true, network: "internet" },
		{ public: false, auth: true },
		{ other: true },
	])
		expect(() => parse({ ...port, ...invalid })).toThrow("Invalid service descriptor");
	if (type === "static") {
		expect(parse(undefined)).toEqual(parse({}));
		expect(() => parse({ port: 3000 })).toThrow("Invalid service descriptor");
	} else {
		for (const invalid of [undefined, {}, { port: 0 }, { port: 65536 }, { port: 1.5 }, { port: "3000" }])
			expect(() => parse(invalid)).toThrow("Invalid service descriptor");
	}
});

test("reserves platform service IDs and bounds both DNS label components", () => {
	const parse = (serviceId: string, resourceId: string) =>
		parseDescriptor(
			{
				...descriptor,
				metadata: { serviceId },
				resources: { [resourceId]: descriptor.resources.app },
			},
			serviceId,
		);
	expect(parse("s".repeat(30), "r".repeat(30))).toBeDefined();
	expect(parse("app", "auth")).toBeDefined();
	for (const serviceId of ["paas", "auth", "foo--bar", "s".repeat(31)])
		expect(() => parse(serviceId, "app")).toThrow("Invalid service descriptor");
	for (const resourceId of ["foo--bar", "r".repeat(31)])
		expect(() => parse("app", resourceId)).toThrow("Invalid service descriptor");
});

test("blocks direct TCP publication of protected ingress and retains UDP and separate SSH bindings", () => {
	const tcp = { protocol: "tcp", bindAddress: "0.0.0.0", containerPort: 3000, hostPort: 2222 };
	const parse = (policy: object, binding = tcp) =>
		parseDescriptor(
			{
				...descriptor,
				resources: {
					app: { ...descriptor.resources.app, ingress: { port: 3000, ...policy }, hostPorts: [binding] },
				},
			},
			"test-service",
		);
	for (const policy of [{}, { auth: true }, { auth: false }, { network: "tailscale", auth: false }]) {
		for (const bindAddress of ["0.0.0.0", "127.0.0.1", "::", "::1"])
			expect(() => parse(policy, { ...tcp, bindAddress })).toThrow("Invalid service descriptor");
		expect(parse(policy, { ...tcp, containerPort: 22 }).resources["app"]).toMatchObject({
			hostPorts: [{ ...tcp, containerPort: 22 }],
		});
		expect(parse(policy, { ...tcp, protocol: "udp" }).resources["app"]).toMatchObject({
			hostPorts: [{ ...tcp, protocol: "udp" }],
		});
	}
	expect(parse({ network: "internet", auth: false }).resources["app"]).toMatchObject({ hostPorts: [tcp] });
});

const binding = { protocol: "tcp", containerPort: 8080, hostPort: 18080, bindAddress: "127.0.0.1" };

test.each(["web", "worker"])("metrics defaults and opt-out for %s", (type) => {
	const app = type === "web" ? descriptor.resources.app : { type, image: "jobs:1", healthcheckPort: 8080 };
	const parse = (settings: object) =>
		parseDescriptor({ ...descriptor, resources: { app: { ...app, ...settings } } }, "test-service").resources[
			"app"
		];
	expect(parse({})).not.toHaveProperty("metrics");
	expect(parse({ metrics: { port: 9091 } })).toMatchObject({ metrics: { port: 9091, path: "/metrics" } });
	expect(parse({ metrics: { port: 65535, path: "/custom/stats" } })).toMatchObject({
		metrics: { port: 65535, path: "/custom/stats" },
	});
	for (const port of [0, 65536, 1.5, "9091", undefined]) expect(() => parse({ metrics: { port } })).toThrow();
	for (const path of [
		"",
		"metrics",
		"//host/path",
		"http://host/path",
		"/metrics?a=1",
		"/metrics#x",
		"/space here",
		"/line\n",
		"/\0",
		"/\u007f",
	])
		expect(() => parse({ metrics: { port: 9091, path } })).toThrow();
	if (type === "web") expect(() => parse({ metricsScraper: true })).toThrow();
	else expect(parse({ metricsScraper: true })).toMatchObject({ metricsScraper: true });
});

test("static resources need only a path and default to private ingress", () => {
	expect(
		parseDescriptor({ ...descriptor, resources: { site: { type: "static", path: "../dist" } } }, "test-service")
			.resources["site"],
	).toEqual({ type: "static", path: "../dist", ingress: { network: "tailscale", auth: true } });
});

test("web and static share one primary selection", () => {
	const resources = { app: descriptor.resources.app, site: { type: "static", path: "/dist", primary: true } };
	expect(() => parseDescriptor({ ...descriptor, resources }, "test-service")).not.toThrow();
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { ...resources, app: { ...resources.app, primary: true } } },
			"test-service",
		),
	).toThrow();
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { ...resources, site: { ...resources.site, primary: false } } },
			"test-service",
		),
	).toThrow();
});

test.each(["", "dist\0", "dist\\file"])("rejects invalid static path %j", (path) => {
	expect(() =>
		parseDescriptor({ ...descriptor, resources: { site: { type: "static", path } } }, "test-service"),
	).toThrow();
});

test.each(["web", "worker"])("SELinux labeling is an explicit boolean for %s", (type) => {
	const app = type === "web" ? descriptor.resources.app : { type, image: "jobs:1", healthcheckPort: 8080 };
	for (const selinuxLabeling of [true, false])
		expect(
			parseDescriptor({ ...descriptor, resources: { app: { ...app, selinuxLabeling } } }, "test-service")
				.resources["app"],
		).toMatchObject({ selinuxLabeling });
	expect(() =>
		parseDescriptor({ ...descriptor, resources: { app: { ...app, selinuxLabeling: "false" } } }, "test-service"),
	).toThrow();
});

test.each(["web", "worker"])("privileged mode is an optional boolean for %s", (type) => {
	const app = type === "web" ? descriptor.resources.app : { type, image: "jobs:1", healthcheckPort: 8080 };
	const parseApp = (resource: unknown) =>
		parseDescriptor({ ...descriptor, resources: { app: resource } }, "test-service").resources["app"];
	expect(parseApp(app)).not.toHaveProperty("privileged");
	for (const privileged of [true, false]) {
		expect(parseApp({ ...app, privileged })).toHaveProperty("privileged", privileged);
	}
	expect(() => parseApp({ ...app, privileged: "true" })).toThrow("Invalid service descriptor");
});

test.each([
	{ type: "static", path: "dist" },
	{ type: "postgres", image: "postgres:1" },
	{ type: "rabbitmq", image: "rabbitmq:1" },
])("$type rejects privileged mode", (resource) => {
	const parseApp = (app: unknown) => parseDescriptor({ ...descriptor, resources: { app } }, "test-service");
	expect(() => parseApp(resource)).not.toThrow();
	expect(() => parseApp({ ...resource, privileged: true })).toThrow("Invalid service descriptor");
});

test.each(["postgres", "rabbitmq"])("managed %s rejects SELinux overrides", (type) => {
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { store: { type, image: "store:1", selinuxLabeling: false } } },
			"test-service",
		),
	).toThrow();
});

test.each(["web", "worker"])("accepts simple device mappings and numeric supplementary groups for %s", (type) => {
	const app = type === "web" ? descriptor.resources.app : { type, image: "jobs:1", healthcheckPort: 8080 };
	const devices = [{ hostPath: "/dev/dri", mountPath: "/dev/dri" }];
	expect(
		parseDescriptor(
			{ ...descriptor, resources: { app: { ...app, devices, supplementaryGroups: [44, 109] } } },
			"test-service",
		).resources["app"],
	).toMatchObject({ devices: [{ ...devices[0], permissions: "rwm" }], supplementaryGroups: [44, 109] });
});

test.each([
	{ devices: [{ hostPath: "dev/dri", mountPath: "/dev/dri" }] },
	{ devices: [{ hostPath: "/", mountPath: "/dev/dri" }] },
	{ devices: [{ hostPath: "/dev/../etc", mountPath: "/dev/dri" }] },
	{ devices: [{ hostPath: "/dev/dri", mountPath: "/" }] },
	{ devices: [{ hostPath: "/dev/dri", mountPath: "/dev//dri" }] },
	{ devices: [{ hostPath: "/dev/dri\0", mountPath: "/dev/dri" }] },
	{ devices: [{ hostPath: "/dev/dri:rw", mountPath: "/dev/dri" }] },
	...["", "rr", "rwz", "wr", "rwmx"].map((permissions) => ({
		devices: [{ hostPath: "/dev/dri", mountPath: "/dev/dri", permissions }],
	})),
	{
		devices: [
			{ hostPath: "/dev/dri", mountPath: "/dev/video" },
			{ hostPath: "/dev/video0", mountPath: "/dev/video" },
		],
	},
	{ supplementaryGroups: [-1] },
	{ supplementaryGroups: [1.5] },
	{ supplementaryGroups: [4294967295] },
	{ supplementaryGroups: ["video"] },
	{ supplementaryGroups: [44, 44] },
])("rejects invalid device configuration: %j", (fields) => {
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { app: { ...descriptor.resources.app, ...fields } } },
			"test-service",
		),
	).toThrow("Invalid service descriptor");
});

test.each(["r", "w", "m", "rw", "rm", "wm", "rwm"])("accepts device permission subset %s", (permissions) => {
	expect(() =>
		parseDescriptor(
			{
				...descriptor,
				resources: {
					app: {
						...descriptor.resources.app,
						devices: [{ hostPath: "/dev/null", mountPath: "/dev/custom", permissions }],
					},
				},
			},
			"test-service",
		),
	).not.toThrow();
});

test("device configuration is unavailable for managed resources", () => {
	for (const type of ["postgres", "rabbitmq"])
		for (const fields of [{ devices: [] }, { supplementaryGroups: [] }])
			expect(() =>
				parseDescriptor(
					{ ...descriptor, resources: { store: { type, image: "store:1", ...fields } } },
					"test-service",
				),
			).toThrow();
});

test("every host binding field is explicit; empty bindings retain replica and surge support", () => {
	for (const field of Object.keys(binding)) {
		const incomplete = Object.fromEntries(Object.entries(binding).filter(([key]) => key !== field));
		expect(() =>
			parseDescriptor(
				{ ...descriptor, resources: { app: { ...descriptor.resources.app, hostPorts: [incomplete] } } },
				"test-service",
			),
		).toThrow("Invalid service descriptor");
	}
	expect(() =>
		parseDescriptor(
			{
				...descriptor,
				resources: {
					jobs: {
						type: "worker",
						image: "jobs:1",
						healthcheckPort: 8080,
						replicas: 2,
						rolloutStrategy: "surge",
						hostPorts: [],
					},
				},
			},
			"test-service",
		),
	).not.toThrow();
});

test.each(["web", "worker"])("accepts explicit TCP and UDP host bindings for %s", (type) => {
	const app = type === "web" ? descriptor.resources.app : { type, image: "jobs:1", healthcheckPort: 8080 };
	const hostPorts = [binding, { ...binding, protocol: "udp" }, { ...binding, bindAddress: "::1" }];
	expect(
		parseDescriptor({ ...descriptor, resources: { app: { ...app, hostPorts } } }, "test-service").resources["app"],
	).toMatchObject({ hostPorts });
});

test.each(["::ffff:127.0.0.1", "0:0:0:0:0:ffff:127.0.0.1", "2001:db8::192.0.2.1"])(
	"accepts literal IPv6 with an embedded IPv4 address: %s",
	(bindAddress) => {
		expect(() =>
			parseDescriptor(
				{
					...descriptor,
					resources: { app: { ...descriptor.resources.app, hostPorts: [{ ...binding, bindAddress }] } },
				},
				"test-service",
			),
		).not.toThrow();
	},
);

test.each([
	{ protocol: "sctp" },
	{ hostPort: 0 },
	{ hostPort: 65536 },
	{ containerPort: 1.5 },
	{ bindAddress: "localhost" },
	{ bindAddress: "" },
	{ bindAddress: "127.0.0.1:80" },
	{ bindAddress: "::1]/path" },
	{ bindAddress: "[::1]:80" },
	{ bindAddress: "fe80::1%eth0" },
])("rejects invalid host bindings: %j", (fields) => {
	expect(() =>
		parseDescriptor(
			{
				...descriptor,
				resources: { app: { ...descriptor.resources.app, hostPorts: [{ ...binding, ...fields }] } },
			},
			"test-service",
		),
	).toThrow("Invalid service descriptor");
});

test.each(["web", "worker"])("fixed host bindings require recreate and one replica for %s", (type) => {
	const app = type === "web" ? descriptor.resources.app : { type, image: "jobs:1", healthcheckPort: 8080 };
	for (const fields of [{ replicas: 2 }, { rolloutStrategy: "surge" }]) {
		expect(() =>
			parseDescriptor(
				{ ...descriptor, resources: { app: { ...app, hostPorts: [binding], ...fields } } },
				"test-service",
			),
		).toThrow("Invalid service descriptor");
	}
});

test.each(["127.0.0.1", "0.0.0.0", "::", "0:0:0:0:0:0:0:0", "::ffff:127.0.0.1", "::ffff:7f00:1"])(
	"rejects overlapping bindings within and across resources: %s",
	(bindAddress) => {
		const other = { ...binding, bindAddress, containerPort: 9090 };
		for (const resources of [
			{ app: { ...descriptor.resources.app, hostPorts: [binding, other] } },
			{
				app: { ...descriptor.resources.app, hostPorts: [binding] },
				jobs: { type: "worker", image: "jobs:1", healthcheckPort: 8080, hostPorts: [other] },
			},
		])
			expect(() => parseDescriptor({ ...descriptor, resources }, "test-service")).toThrow(
				"Invalid service descriptor",
			);
	},
);

test("rejects equivalent IPv6 addresses while allowing distinct bind addresses", () => {
	for (const addresses of [
		["::1", "0:0:0:0:0:0:0:1"],
		["127.0.0.1", "127.0.0.2"],
	]) {
		const parse = () =>
			parseDescriptor(
				{
					...descriptor,
					resources: {
						app: {
							...descriptor.resources.app,
							hostPorts: addresses.map((bindAddress) => ({ ...binding, bindAddress })),
						},
					},
				},
				"test-service",
			);
		if (addresses[0] === "::1") expect(parse).toThrow("Invalid service descriptor");
		else expect(parse).not.toThrow();
	}
});

test("descriptor schema failures retain field-level validation details as a cause", () => {
	expect(() => parseDescriptor({ version: "invalid" }, "demo")).toThrow(
		expect.objectContaining({ cause: expect.any(Error) }),
	);
});

test("validates a web descriptor and applies documented defaults", () => {
	expect(parseDescriptor(descriptor, "test-service").resources["app"]).toMatchObject({
		replicas: 1,
		rolloutStrategy: "recreate",
	});
	expect(parseDescriptor(descriptor, "test-service").resources["app"]).not.toHaveProperty("healthcheckUrl");
});

test.each([undefined, null, "/ready"])("preserves explicit health check configuration %s", (healthcheckUrl) => {
	const resources = {
		app: { ...descriptor.resources.app, healthcheckUrl },
		jobs: { type: "worker", image: "jobs:1", healthcheckPort: 9000, healthcheckUrl },
	};
	const parsed = parseDescriptor({ ...descriptor, resources }, "test-service");
	for (const resource of Object.values(parsed.resources)) {
		if (resource.type === "web" || resource.type === "worker") expect(resource.healthcheckUrl).toBe(healthcheckUrl);
	}
});

test("multiple web resources require exactly one explicit primary", () => {
	const app = descriptor.resources.app;
	const resources = { app: { ...app, primary: true }, admin: { ...app, primary: false } };
	expect(parseDescriptor({ ...descriptor, resources }, "test-service").resources).toMatchObject(resources);
	for (const primary of [undefined, false, true]) {
		expect(() =>
			parseDescriptor(
				{ ...descriptor, resources: { app: { ...app, primary }, admin: { ...app, primary } } },
				"test-service",
			),
		).toThrow("Invalid service descriptor");
	}
});

test("accepts every resource type and its documented fields", () => {
	const workload = {
		image: "app:1",
		replicas: 3,
		rolloutStrategy: "surge",
		command: ["node", "worker.js"],
		env: [
			{ name: "FOO", value: "123" },
			{ name: "TOKEN", secret: true },
		],
		volumes: [{ hostPath: "/srv/app/uploads", mountPath: "/app/uploads", readOnly: false }],
		egress: ["another-service"],
		termination: { timeoutSeconds: 60 },
		limits: { cpus: 0.5, memoryMiB: 256 },
	};
	const resources = {
		app: { ...workload, type: "web", ingress: { network: "internet", auth: true, port: 3000 } },
		worker: { ...workload, type: "worker", healthcheckPort: 8081 },
		store: { type: "postgres", image: "postgres:17", limits: { cpus: 1, memoryMiB: 1024 } },
		queue: { type: "rabbitmq", image: "rabbitmq:4", termination: { timeoutSeconds: 60 } },
	};
	expect(parseDescriptor({ ...descriptor, resources }, "test-service").resources).toMatchObject(resources);
});

test("allows services without web resources and defaults workloads and private ingress", () => {
	const parsed = parseDescriptor(
		{
			...descriptor,
			resources: {
				app: { ...descriptor.resources.app, ingress: { port: 8080 } },
				worker: { type: "worker", image: "worker:1", healthcheckPort: 8081 },
			},
		},
		"test-service",
	);
	expect(parsed.resources["app"]).toMatchObject({ ingress: { network: "tailscale", auth: true } });
	expect(parsed.resources["worker"]).toEqual({
		type: "worker",
		image: "worker:1",
		healthcheckPort: 8081,
		replicas: 1,
		rolloutStrategy: "recreate",
	});
	expect(
		parseDescriptor(
			{ ...descriptor, resources: { store: { type: "postgres", image: "postgres:17" } } },
			"test-service",
		).resources,
	).toEqual({ store: { type: "postgres", image: "postgres:17" } });
});

test("workers accept a private health check with a custom path", () => {
	const worker = { type: "worker", image: "app:1", healthcheckPort: 9000, healthcheckUrl: "/ready" };
	expect(parseDescriptor({ ...descriptor, resources: { worker } }, "test-service").resources["worker"]).toMatchObject(
		worker,
	);
});

test.each([
	{},
	{ healthcheckPort: 0 },
	{ healthcheckPort: 65536 },
	{ healthcheckPort: 1.5 },
	{ healthcheckPort: 8081, healthcheckUrl: "http://example.com/health" },
	{ healthcheckPort: 8081, healthcheckUrl: "//example.com/health" },
	{ healthcheckPort: 8081, ingress: { port: 8081 } },
])("rejects invalid worker health checks: %j", (healthcheck) => {
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { worker: { type: "worker", image: "app:1", ...healthcheck } } },
			"test-service",
		),
	).toThrow("Invalid service descriptor");
});

test.each([false, { uid: 472, gid: 0 }, { uid: 0, gid: 4294967294 }])(
	"accepts application volume ownership %j",
	(ownership) => {
		expect(
			parseDescriptor(
				{
					...descriptor,
					resources: {
						app: {
							...descriptor.resources.app,
							volumes: [{ hostPath: "/srv/data", mountPath: "/data", ownership }],
						},
					},
				},
				"test-service",
			).resources["app"],
		).toMatchObject({ volumes: [{ ownership }] });
	},
);

test.each([
	true,
	"472:0",
	{},
	{ uid: 472 },
	{ gid: 0 },
	{ uid: -1, gid: 0 },
	{ uid: 1.5, gid: 0 },
	{ uid: 4294967295, gid: 0 },
	{ uid: 472, gid: -1 },
	{ uid: 472, gid: 0.5 },
	{ uid: 472, gid: 4294967295 },
	{ uid: "472", gid: 0 },
	{ uid: 472, gid: 0, recursive: true },
])("rejects invalid volume ownership %j", (ownership) => {
	expect(() =>
		parseDescriptor(
			{
				...descriptor,
				resources: {
					app: {
						...descriptor.resources.app,
						volumes: [{ hostPath: "/srv/data", mountPath: "/data", ownership }],
					},
				},
			},
			"test-service",
		),
	).toThrow("Invalid service descriptor");
});

test.each(["/srv/media", "/mnt/other disk/data", "/etc/application.conf"])(
	"accepts absolute Docker host paths: %s",
	(hostPath) => {
		expect(
			parseDescriptor(
				{
					...descriptor,
					resources: { app: { ...descriptor.resources.app, volumes: [{ hostPath, mountPath: "/data" }] } },
				},
				"test-service",
			).resources["app"],
		).toMatchObject({ volumes: [{ hostPath, mountPath: "/data" }] });
	},
);

test.each(["web", "worker"])("accepts unnamed and named volumes for %s", (type) => {
	const app = type === "web" ? descriptor.resources.app : { type, image: "jobs:1", healthcheckPort: 8080 };
	const volumes = [{ mountPath: "/home/agent/.config/gh" }, { name: "gh-config", mountPath: "/config" }];
	expect(
		parseDescriptor({ ...descriptor, resources: { app: { ...app, volumes } } }, "test-service").resources["app"],
	).toMatchObject({ volumes });
});

test.each(
	[
		...["grafana", "nested/data", "./data", "/srv/../data", "/srv/./data", "/srv//data", "/srv/data/"].map(
			(hostPath) => [{ hostPath, mountPath: "/data" }],
		),
		...["/data/", "/data//cache", "/data/./cache", "/data/../cache"].map((mountPath) => [{ mountPath }]),
		...["", "gh_config", "../data", "foo/bar", "Upper", "-data"].map((name) => [{ name, mountPath: "/data" }]),
		[{ hostPath: "/srv/data", name: "data", mountPath: "/data" }],
		[{ mountPath: "/data" }, { mountPath: "/data/cache" }],
		[{ mountPath: "/data/cache" }, { mountPath: "/data" }],
	].map((volumes) => ({ volumes })),
)("rejects invalid volume selection or overlapping generated storage: %j", ({ volumes }) => {
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { app: { ...descriptor.resources.app, volumes } } },
			"test-service",
		),
	).toThrow("Invalid service descriptor");
});

test.each(
	[
		[{ mountPath: "/data" }, { mountPath: "/database" }],
		[
			{ name: "data", mountPath: "/data" },
			{ name: "cache", mountPath: "/data/cache" },
		],
		[{ mountPath: "/data" }, { name: "cache", mountPath: "/data/cache" }],
		[{ hostPath: "/srv/data", mountPath: "/data" }, { mountPath: "/data/cache" }],
		[
			{ name: "shared", mountPath: "/data" },
			{ name: "shared", mountPath: "/cache" },
		],
	].map((volumes) => ({ volumes })),
)("accepts independent generated storage and deliberate named sharing: %j", ({ volumes }) => {
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { app: { ...descriptor.resources.app, volumes } } },
			"test-service",
		),
	).not.toThrow();
});

test.each([
	{ volumes: [{ hostPath: "", mountPath: "/data" }] },
	{ volumes: [{ hostPath: "../data", mountPath: "/data" }] },
	{ volumes: [{ hostPath: "nested/../data", mountPath: "/data" }] },
	{ volumes: [{ hostPath: "nested/..", mountPath: "/data" }] },
	{ volumes: [{ hostPath: "bad\0path", mountPath: "/data" }] },
	{ volumes: [{ hostPath: "data:ro", mountPath: "/data" }] },
	{ volumes: [{ hostPath: "/data", mountPath: "relative" }] },
	{ volumes: [{ hostPath: "/bad\0path", mountPath: "/data" }] },
	{ volumes: [{ hostPath: "/data", mountPath: "/bad\0path" }] },
	{ volumes: [{ hostPath: "/srv/data:ro", mountPath: "/data" }] },
	{ volumes: [{ hostPath: "/data", mountPath: "/data:ro" }] },
	{ volumes: [{ hostPath: "/data", mountPath: "/" }] },
	{
		volumes: [
			{ hostPath: "/a", mountPath: "/data" },
			{ hostPath: "/b", mountPath: "/data" },
		],
	},
	{
		env: [
			{ name: "TOKEN", value: "one" },
			{ name: "TOKEN", secret: true },
		],
	},
	{ env: [{ name: "TOKEN", value: "bad\0value" }] },
	{ limits: { cpus: 0.0000000001 } },
	{ limits: { memoryMiB: Number.MAX_SAFE_INTEGER } },
])("rejects ambiguous or unrepresentable workload settings: %j", (fields) => {
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { app: { ...descriptor.resources.app, ...fields } } },
			"test-service",
		),
	).toThrow("Invalid service descriptor");
});

test("rejects invalid identities, resource fields and multiple web resources", () => {
	for (const value of [
		{ ...descriptor, metadata: { serviceId: "other" } },
		{ ...descriptor, resources: { app: { ...descriptor.resources.app, replicas: 0 } } },
		{ ...descriptor, resources: { app: { ...descriptor.resources.app, unknown: true } } },
		{ ...descriptor, resources: { app: descriptor.resources.app, other: descriptor.resources.app } },
	])
		expect(() => parseDescriptor(value, "test-service")).toThrow("Invalid service descriptor");
});

test.each([
	{ type: "worker", image: "app:1", ingress: { port: 3000 } },
	{ type: "worker", image: "app:1", healthcheckUrl: "//health" },
	{ type: "postgres", image: "postgres:17", volumes: [] },
	{ type: "rabbitmq", image: "rabbitmq:4", env: [] },
	{ type: "postgres", image: "postgres:17", credentials: {} },
	{ type: "rabbitmq", image: "rabbitmq:4", rolloutStrategy: "surge" },
	{ type: "unknown", image: "app:1" },
	{ type: "worker", image: "" },
	{ type: "worker", image: "app:1", replicas: 1.5 },
	{ type: "worker", image: "app:1", limits: { cpus: 0 } },
	{ type: "worker", image: "app:1", limits: { memoryMiB: -1 } },
	{ type: "worker", image: "app:1", env: [{ name: "TOKEN", value: "secret", secret: true }] },
	{ type: "worker", image: "app:1", env: [{ name: "TOKEN", secret: false }] },
	{ type: "worker", image: "app:1", env: [{ name: "PAAS_RESOURCE_STORE_PASSWORD", value: "secret" }] },
	{ type: "worker", image: "app:1", env: [{ name: "FOO", value: 123 }] },
	{ type: "worker", image: "app:1", egress: ["Bad_ID"] },
	{ type: "worker", image: "app:1", volumes: [{ source: "/absolute", target: "/data" }] },
	{ type: "worker", image: "app:1", volumes: [{ source: "app/../data", target: "/data" }] },
	{ type: "worker", image: "app:1", volumes: [{ source: "app/data", target: "relative" }] },
])("rejects invalid resource configuration without exposing values: %j", (resource) => {
	expect(() =>
		parseDescriptor(
			{
				...descriptor,
				resources: {
					app: {
						...(resource.type === "worker" ? { healthcheckPort: 8081 } : {}),
						...resource,
					},
				},
			},
			"test-service",
		),
	).toThrow("Invalid service descriptor: check service identity and resource configuration");
});

test("dashboard resources require a nonblank title and keep their declared values", () => {
	const charts = { type: "dashboard", title: " Grafana overview ", path: "dashboards/overview.json" };
	expect(parseDescriptor({ ...descriptor, resources: { charts } }, "test-service").resources["charts"]).toEqual(
		charts,
	);
	expect(
		parseDescriptor({ version: 1, metadata: { serviceId: "test-service" }, resources: { charts } }, "test-service")
			.resources["charts"],
	).toMatchObject({ type: "dashboard" });
	expect(
		parseDescriptor({ ...descriptor, resources: { app: descriptor.resources.app, charts } }, "test-service")
			.resources["charts"],
	).toEqual(charts);
	expect(() =>
		parseDescriptor({ ...descriptor, resources: { charts: { ...charts, image: "app:1" } } }, "test-service"),
	).toThrow("Invalid service descriptor");
});

test.each([
	{ type: "dashboard", title: "", path: "a.json" },
	{ type: "dashboard", title: "   \t", path: "a.json" },
	{ type: "dashboard", path: "a.json" },
	{ type: "dashboard", title: 1, path: "a.json" },
])("rejects dashboard field %j", (resource) => {
	expect(() => parseDescriptor({ ...descriptor, resources: { charts: resource } }, "test-service")).toThrow(
		"Invalid service descriptor",
	);
});

test.each([
	"/dashboards/a.json",
	"",
	"a//b.json",
	"./a.json",
	"../a.json",
	"a/../b.json",
	".git/config.json",
	"dashboards/.git/a.json",
	"a\\b.json",
	"a\0.json",
	"a\u0001.json",
	"a.json.txt",
	"a.json/",
	"a.jsonx",
	"dashboards.JSON",
	"dashboard.json/..",
])("rejects dashboard path %j", (path) => {
	expect(() =>
		parseDescriptor(
			{ ...descriptor, resources: { charts: { type: "dashboard", title: "T", path } } },
			"test-service",
		),
	).toThrow("Invalid service descriptor");
});
