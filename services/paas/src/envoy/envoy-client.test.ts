import { expect, test } from "vitest";
import { z } from "zod";

import { parseYaml } from "../util/yaml.ts";
import { EnvoyClient } from "./envoy-client.ts";
import type { IEnvoyTransport } from "./envoy-transport.ts";
import { EnvoyClientError, type EnvoyConfiguration } from "./types.ts";

const configuration: EnvoyConfiguration = {
	clusters: [{ name: "service-demo", "@type": "type.googleapis.com/envoy.config.cluster.v3.Cluster" }],
	listeners: [{ name: "http", "@type": "type.googleapis.com/envoy.config.listener.v3.Listener" }],
};
const discoverySchema = z.object({ version_info: z.string(), resources: z.array(z.object({ name: z.string() })) });

function fixture() {
	const calls: string[] = [];
	const files = new Map<string, z.infer<typeof discoverySchema>>();
	const transport: IEnvoyTransport = {
		async createDiscoveryFile(name, content) {
			calls.push(`seed:${name}`);
			if (!files.has(name)) files.set(name, discoverySchema.parse(parseYaml(content, name)));
		},
		async writeDiscoveryFile(name, content) {
			calls.push(name);
			files.set(name, discoverySchema.parse(parseYaml(content, name)));
		},
		async readConfigDump() {
			calls.push("dump");
			const cds = files.get("cds.yaml");
			const lds = files.get("lds.yaml");
			return {
				status: 200,
				body: JSON.stringify({
					configs: [
						{
							"@type": "type.googleapis.com/envoy.admin.v3.ClustersConfigDump",
							version_info: cds?.version_info,
							dynamic_active_clusters: cds?.resources.map((cluster) => ({
								cluster,
								version_info: "unchanged-resource-version",
							})),
						},
						{
							"@type": "type.googleapis.com/envoy.admin.v3.ListenersConfigDump",
							version_info: lds?.version_info,
							dynamic_listeners: lds?.resources.map((listener) => ({
								name: listener.name,
								active_state: { listener },
							})),
						},
						{
							"@type": "type.googleapis.com/envoy.admin.v3.RoutesConfigDump",
							dynamic_route_configs: [...files]
								.filter(([name]) => name.startsWith("rds-"))
								.flatMap(([, { version_info, resources }]) =>
									resources.map((route_config) => ({ version_info, route_config })),
								),
						},
					],
				}),
			};
		},
	};
	const sleep = async () => {
		calls.push("sleep");
	};
	return { transport, calls, files, client: new EnvoyClient(transport, sleep, { attempts: 3, intervalMs: 1 }) };
}

test("confirms route versions independently of the unchanged listener", async () => {
	const f = fixture();
	const apply = (virtualHosts: string[]) =>
		f.client.apply({
			...configuration,
			listeners: [
				{
					...configuration.listeners[0]!,
					filter_chains: [
						{
							filters: [
								{ typed_config: { route_config: { name: "https", virtual_hosts: virtualHosts } } },
							],
						},
					],
				},
			],
		});
	await apply(["moved", "retained"]);
	const lds = f.files.get("lds.yaml");
	const active = f.files.get("rds-https.yaml")!;
	const dump = f.transport.readConfigDump.bind(f.transport);
	f.transport.readConfigDump = async () => {
		const next = f.files.get("rds-https.yaml")!;
		f.files.set("rds-https.yaml", active);
		try {
			return await dump();
		} finally {
			f.files.set("rds-https.yaml", next);
		}
	};
	await expect(apply(["retained"])).rejects.toThrow(EnvoyClientError);
	expect(f.files.get("lds.yaml")).toEqual(lds);
	expect(f.files.get("rds-https.yaml")?.version_info).not.toBe(active.version_info);
	f.transport.readConfigDump = dump;
	await apply(["retained"]);
});

test("bootstrap seeds missing discovery without waiting for Envoy acceptance", async () => {
	const f = fixture();
	await f.client.bootstrap();
	expect(f.calls).toEqual(["seed:cds.yaml", "seed:lds.yaml"]);
	expect(f.files.get("cds.yaml")).toEqual({ version_info: "bootstrap", resources: [] });
});

test("bootstrap translates storage failures to a safe client error", async () => {
	const f = fixture();
	f.transport.createDiscoveryFile = async () => {
		throw new Error("SECRET");
	};
	await expect(f.client.bootstrap()).rejects.toThrow(EnvoyClientError);
});

test("publishes deterministic discovery versions and confirms clusters before listeners", async () => {
	const f = fixture();
	await f.client.apply(configuration);
	expect(f.calls).toEqual(["cds.yaml", "dump", "lds.yaml", "dump"]);
	const previous = f.files.get("cds.yaml")?.version_info;
	await f.client.apply(configuration);
	expect(f.files.get("cds.yaml")?.version_info).toBe(previous);
});

test("confirms an empty LDS publication from Envoy's versionless listener dump", async () => {
	const f = fixture();
	const read = f.transport.readConfigDump.bind(f.transport);
	f.transport.readConfigDump = async () => {
		const response = await read();
		const dump = JSON.parse(response.body);
		dump.configs[1] = { "@type": "type.googleapis.com/envoy.admin.v3.ListenersConfigDump" };
		return { ...response, body: JSON.stringify(dump) };
	};
	await f.client.apply({ ...configuration, listeners: [] });
	expect(f.calls).toEqual(["cds.yaml", "dump", "lds.yaml", "dump"]);
	await expect(f.client.apply(configuration)).rejects.toThrow(EnvoyClientError);
});

test.each(["active_state", "warming_state"])(
	"rejects empty LDS confirmation while a listener has %s",
	async (state) => {
		const f = fixture();
		const read = f.transport.readConfigDump.bind(f.transport);
		f.transport.readConfigDump = async () => {
			const response = await read();
			const dump = JSON.parse(response.body);
			dump.configs[1] = {
				"@type": "type.googleapis.com/envoy.admin.v3.ListenersConfigDump",
				dynamic_listeners: [{ name: "old", [state]: { listener: { name: "old" } } }],
			};
			return { ...response, body: JSON.stringify(dump) };
		};
		await expect(f.client.apply({ ...configuration, listeners: [] })).rejects.toThrow(EnvoyClientError);
	},
);

test("three stable passes reuse only confirmed acceptance without YAML writes or admin reads", async () => {
	const f = fixture();
	await f.client.apply(configuration);
	f.calls.length = 0;
	for (let pass = 0; pass < 3; pass++) await f.client.apply(configuration);
	expect(f.calls).toEqual([]);
});

test("uncertain publication retries identical content and invalidates earlier confirmation", async () => {
	const f = fixture();
	await f.client.apply(configuration);
	const read = f.transport.readConfigDump;
	f.transport.readConfigDump = async () => ({ status: 200, body: '{"configs":[]}' });
	await expect(f.client.apply({ ...configuration, listeners: [] })).rejects.toThrow(EnvoyClientError);
	f.transport.readConfigDump = read;
	f.calls.length = 0;
	await f.client.apply(configuration);
	expect(f.calls).toEqual(["cds.yaml", "dump", "lds.yaml", "dump"]);
});

test("explicit startup/audit verification repairs persisted discovery despite confirmed identity", async () => {
	const f = fixture();
	await f.client.apply(configuration);
	f.files.set("cds.yaml", { version_info: "external", resources: [] });
	f.calls.length = 0;
	await f.client.apply(configuration, true);
	expect(f.calls).toEqual(["cds.yaml", "dump", "lds.yaml", "dump"]);
	expect(f.files.get("cds.yaml")?.resources).toEqual([{ name: "service-demo" }]);
});

test("file publication alone cannot confirm acceptance; polling is bounded", async () => {
	const f = fixture();
	f.transport.readConfigDump = async () => {
		f.calls.push("dump");
		return { status: 200, body: '{"configs":[]}' };
	};
	await expect(f.client.apply(configuration)).rejects.toThrow(EnvoyClientError);
	expect(f.calls).toEqual(["cds.yaml", "dump", "sleep", "dump", "sleep", "dump"]);
});

test("retries pending configuration and resolves after it becomes active", async () => {
	const f = fixture();
	const read = f.transport.readConfigDump.bind(f.transport);
	let reads = 0;
	f.transport.readConfigDump = async () => {
		if (++reads === 1) return { status: 200, body: '{"configs":[]}' };
		return read();
	};
	await f.client.apply(configuration);
	expect(f.calls).toEqual(["cds.yaml", "sleep", "dump", "lds.yaml", "dump"]);
});

test.each(["warming", "missing-active", "stale-version"])("does not accept %s clusters", async (state) => {
	const f = fixture();
	f.transport.readConfigDump = async () => ({
		status: 200,
		body: JSON.stringify({
			configs: [
				{
					"@type": "type.googleapis.com/envoy.admin.v3.ClustersConfigDump",
					version_info: state === "stale-version" ? "old" : f.files.get("cds.yaml")?.version_info,
					dynamic_active_clusters: state === "missing-active" ? [] : [{ cluster: { name: "service-demo" } }],
					dynamic_warming_clusters: state === "warming" ? [{}] : [],
				},
			],
		}),
	});
	await expect(f.client.apply(configuration)).rejects.toThrow(EnvoyClientError);
	expect(f.files.has("lds.yaml")).toBe(false);
});

test("waits for the active listener rather than accepting a warming replacement", async () => {
	const f = fixture();
	const read = f.transport.readConfigDump.bind(f.transport);
	f.transport.readConfigDump = async () => {
		if (!f.files.has("lds.yaml")) return read();
		return {
			status: 200,
			body: JSON.stringify({
				configs: [
					{
						"@type": "type.googleapis.com/envoy.admin.v3.ListenersConfigDump",
						version_info: f.files.get("lds.yaml")?.version_info,
						dynamic_listeners: [
							{ name: "http", active_state: { listener: { name: "http" } }, warming_state: {} },
						],
					},
				],
			}),
		};
	};
	await expect(f.client.apply(configuration)).rejects.toThrow(EnvoyClientError);
});

test.each([
	{ status: 503, body: "private response" },
	{ status: 200, body: "invalid json" },
	{ status: 200, body: '{"configs":"invalid"}' },
	{
		status: 200,
		body: '{"configs":[{"@type":"type.googleapis.com/envoy.admin.v3.ClustersConfigDump","dynamic_active_clusters":"invalid"}]}',
	},
])("sanitizes unsuccessful or malformed admin responses", async (response) => {
	const f = fixture();
	f.transport.readConfigDump = async () => response;
	await expect(f.client.apply(configuration)).rejects.toThrow(new EnvoyClientError());
});

test("sanitizes transport failures", async () => {
	const f = fixture();
	f.transport.writeDiscoveryFile = async () => {
		throw new Error("secret file details");
	};
	await expect(f.client.apply(configuration)).rejects.toThrow(new EnvoyClientError());
});

test("waits for the admin API to start before confirming initial discovery", async () => {
	const f = fixture();
	const read = f.transport.readConfigDump.bind(f.transport);
	let attempts = 0;
	f.transport.readConfigDump = async () => {
		if (++attempts < 3) throw new Error("connection refused");
		return read();
	};
	await f.client.apply(configuration);
	expect(f.calls).toEqual(["cds.yaml", "sleep", "sleep", "dump", "lds.yaml", "dump"]);
});

test("bounds retries when the admin API stays unavailable", async () => {
	const f = fixture();
	let attempts = 0;
	f.transport.readConfigDump = async () => {
		attempts++;
		throw new Error("private connection details");
	};
	await expect(f.client.apply(configuration)).rejects.toThrow(new EnvoyClientError());
	expect(attempts).toBe(3);
	expect(f.calls).toEqual(["cds.yaml", "sleep", "sleep"]);
	expect(f.files.has("lds.yaml")).toBe(false);
});

test("drain confirmation requires both gauges at zero and retries missing stats and timeouts", async () => {
	const { transport } = fixture();
	const listeners = "listener_manager.total_listeners_draining";
	const chains = "listener_manager.total_filter_chains_draining";
	const observe = (stats: [string, number][]) => ({
		status: 200,
		body: JSON.stringify({ stats: stats.map(([name, value]) => ({ name, value })) }),
	});
	const samples = [
		undefined,
		observe([[listeners, 0]]),
		observe([
			[listeners, 0],
			[chains, 1],
		]),
		observe([
			[listeners, 0],
			[chains, 0],
		]),
	];
	const allSamples = [...samples];
	transport.readDrainStats = async () => {
		const sample = samples.shift();
		if (!sample) throw new Error("Admin timeout");
		return sample;
	};
	await expect(
		new EnvoyClient(transport, async () => {}, { attempts: 3, intervalMs: 0 }).waitForDrain(),
	).rejects.toThrow(EnvoyClientError);
	await new EnvoyClient(transport, async () => {}, { attempts: 1, intervalMs: 0 }).waitForDrain();
	expect(samples).toEqual([]);
	samples.push(...allSamples);
	await new EnvoyClient(transport, async () => {}, { attempts: 1, intervalMs: 0, drainAttempts: 4 }).waitForDrain();
	expect(samples).toEqual([]);
});
