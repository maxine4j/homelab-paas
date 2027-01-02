import { expect, test } from "vitest";

import { dashboardDirectory } from "../store/platform-paths.ts";
import { testConfig } from "../util/test/config.ts";
import { DockerClientError } from "./docker-client.ts";
import type { IDockerClient } from "./docker-client.ts";
import { DockerHostPathResolver } from "./docker-host-path-resolver.ts";
import type { IHostPathResolver } from "./docker-host-path-resolver.ts";
import { DockerService, DockerServiceError } from "./docker-service.ts";
import { telemetryClientDirectory } from "./docker-telemetry-certificates.ts";
import type {
	DockerContainer,
	DockerContainerDetails,
	DockerControlPlaneContainer,
	DockerImage,
	DockerNetwork,
} from "./types.ts";

test("recreates the control plane with operator overrides and lets Docker merge the selected image defaults", async () => {
	const f = fixture();
	const imageId = `sha256:${"a".repeat(64)}`;
	const config = {
		command: ["node", "old.js"],
		user: "1000",
		env: { BUILD_SHA: "old", BUILD_VERSION: "1", NODE_ENV: "production", REMOVED: "old" },
		labels: { "homelab-paas.revision": "old", vendor: "old" },
		healthcheck: { test: ["CMD", "old"], interval: 100, timeout: 25 },
	};
	const previous: DockerControlPlaneContainer = {
		id: "old",
		name: "paas-control-plane",
		imageId,
		imageReference: "registry/paas:old",
		running: true,
		startedAt: "2026-01-01T00:00:00Z",
		host: { binds: ["/config:/config:z"] },
		networks: { platform: { id: "network", aliases: ["paas"] } },
		config: {
			...config,
			env: { ...config.env, BUILD_SHA: "stale", EXTRA: "configured", REMOVED: undefined },
			labels: {
				...config.labels,
				...controlPlaneLabels,
				"homelab-paas.revision": "stale",
				"example.operator": "paas",
			},
			healthcheck: { ...config.healthcheck, timeout: 50 },
		},
	};
	const image = `registry/paas@sha256:${"b".repeat(64)}`;
	await expect(
		f.service.createControlPlaneReplacement(previous, { id: imageId, config }, image, {
			user: "1000",
			env: { NODE_ENV: "production" },
			healthcheck: { test: ["CMD", "old"] },
		}),
	).resolves.toBe("replacement");
	expect(f.calls.at(0)).toEqual({
		operation: "createControlPlaneReplacement",
		args: [
			{
				image,
				name: previous.name,
				host: previous.host,
				networks: previous.networks,
				overrides: {
					user: "1000",
					env: { EXTRA: "configured", NODE_ENV: "production", REMOVED: undefined },
					labels: { ...controlPlaneLabels, "example.operator": "paas" },
					healthcheck: { test: ["CMD", "old"], timeout: 50 },
				},
			},
		],
	});
});

test("uses one updater name per cluster and labels the helper separately from the control plane", async () => {
	const f = fixture();
	const imageId = `sha256:${"a".repeat(64)}`;
	const options = { imageId, entrypoint: ["node", "updater.js"], args: ["attempt"], host: {} };
	expect(f.service.controlPlaneUpdaterName()).toBe("paas-local-control-plane-updater");
	await expect(f.service.createControlPlaneUpdater(options)).resolves.toBe("updater");
	expect(f.calls.at(0)).toEqual({
		operation: "createControlPlaneUpdater",
		args: [
			{
				...options,
				name: "paas-local-control-plane-updater",
				labels: { "homelab-paas.cluster": "local", "homelab-paas.role": "control-plane-updater" },
			},
		],
	});
});

const controlPlaneLabels = { "homelab-paas.cluster": "local", "homelab-paas.role": "control-plane" };

const ownership = { "homelab-paas.cluster": "local", "homelab-paas.service": "demo" };

test("mounts the generated client bundle read-only for the built-in collector", async () => {
	const f = fixture({}, undefined, {
		async resolve(path) {
			expect(path).toBe(telemetryClientDirectory);
			return "/host/state/platform/telemetry/client";
		},
	});
	const volume = { hostPath: telemetryClientDirectory, mountPath: "/tls", readOnly: true };
	const collector = {
		serviceId: "metrics",
		resourceId: "telegraf",
		revision: "rev",
		spec: "spec",
		imageId: "image",
		volumes: [volume],
	};
	await f.service.createResourceContainer(collector);
	expect(f.calls.filter(({ operation }) => operation === "createContainer").map(({ args }) => args)).toEqual([
		[expect.objectContaining({ volumes: [{ ...volume, hostPath: "/host/state/platform/telemetry/client" }] })],
	]);
	for (const resource of [
		{ ...collector, serviceId: "demo" },
		{ ...collector, resourceId: "grafana" },
		{ ...collector, volumes: [{ ...volume, readOnly: false }] },
	])
		await expect(f.service.createResourceContainer(resource)).rejects.toMatchObject({ kind: "infrastructure" });
	await expect(fixture().service.createResourceContainer(collector)).rejects.toMatchObject({
		kind: "infrastructure",
	});
	expect(f.calls.filter(({ operation }) => operation === "createContainer")).toHaveLength(1);
});

test("metrics labels, exposure and reserved scraper environment preserve workload identity", async () => {
	let created: unknown;
	const f = fixture({
		async createContainer(options) {
			created = options;
			return "new";
		},
	});
	await f.service.createResourceContainer({
		serviceId: "demo",
		resourceId: "scraper",
		revision: "abcdef0",
		spec: "spec",
		imageId: "image",
		metrics: { port: 9091 },
		metricsScraper: true,
		env: { PAAS_CLUSTER_ID: "forged", PAAS_METRICS_DISCOVERY_TOKEN: "forged", OTHER: "kept" },
	});
	expect(created).toMatchObject({
		exposedPorts: ["9091/tcp"],
		hostPorts: undefined,
		env: { PAAS_CLUSTER_ID: "local", PAAS_METRICS_DISCOVERY_TOKEN: "fixture-token", OTHER: "kept" },
		labels: {
			...ownership,
			"homelab-paas.resource": "scraper",
			"homelab-paas.revision": "abcdef0",
			"homelab-paas.spec": "spec",
			"homelab-paas.metrics.scrape": "true",
			"homelab-paas.metrics.port": "9091",
			"homelab-paas.metrics.path": "/metrics",
			"homelab-paas.metrics-scraper": "true",
		},
	});
});

test.each([true, false])("scraper startup requests networking without waiting for attachments: %s", async (scraper) => {
	let repairs = 0;
	const f = fixture(
		{
			async inspectContainer() {
				return {
					...details,
					labels: { ...details.labels, ...(scraper ? { "homelab-paas.metrics-scraper": "true" } : {}) },
				};
			},
		},
		{
			reconcile() {
				repairs++;
				return new Promise<void>(() => {});
			},
		},
	);
	await f.service.startServiceContainer("demo", "c");
	expect(repairs).toBe(scraper ? 1 : 0);
});

test("inventories running and stopped cluster workloads while excluding infrastructure, foreign and incomplete identities", async () => {
	const f = fixture({
		listContainers: async (query) => {
			expect(query).toEqual({ all: true, labels: { "homelab-paas.cluster": "local" } });
			return [
				container,
				{ ...container, id: "stopped", state: "exited" },
				{ ...container, labels: { ...container.labels, "homelab-paas.cluster": "other" } },
				{ ...container, labels: { ...container.labels, "homelab-paas.role": "control-plane" } },
				{ ...container, labels: ownership },
			];
		},
	});
	expect(await f.service.listClusterWorkloads()).toEqual([
		{ id: "c", serviceId: "demo" },
		{ id: "stopped", serviceId: "demo" },
	]);
});

test("limits metrics inventory to running opted-in workloads", async () => {
	const optedIn = {
		...container,
		state: "running",
		labels: { ...container.labels, "homelab-paas.metrics.scrape": "true" },
	};
	const f = fixture({
		listContainers: async (query) => {
			expect(query).toEqual({
				all: false,
				labels: { "homelab-paas.cluster": "local", "homelab-paas.metrics.scrape": "true" },
			});
			return [
				optedIn,
				{ ...optedIn, id: "stopped", state: "exited" },
				{ ...container, id: "disabled", state: "running" },
			];
		},
	});
	expect(await f.service.listClusterWorkloads({ metricsOnly: true })).toEqual([{ id: "c", serviceId: "demo" }]);
});

test.each(["control-plane", "envoy"] as const)(
	"discovers and inspects only the unique running %s in this cluster",
	async (role) => {
		const inspect = (service: DockerService) =>
			role === "control-plane" ? service.inspectControlPlaneContainer() : service.inspectEnvoyContainer();
		const labels = { "homelab-paas.cluster": "local", "homelab-paas.role": role };
		const f = fixture({
			listContainers: async (query) => {
				expect(query).toEqual({ all: false, labels });
				return [{ ...container, labels }];
			},
			inspectContainer: async () => ({ ...details, running: true, labels }),
		});
		expect(await inspect(f.service)).toMatchObject({ id: "c", labels });
		for (const candidates of [
			[],
			[container],
			[
				{ ...container, labels },
				{ ...container, id: "other", labels },
			],
		]) {
			await expect(inspect(fixture({ listContainers: async () => candidates }).service)).rejects.toThrow(
				DockerServiceError,
			);
		}
		for (const inspected of [
			null,
			details,
			{ ...details, labels, running: false },
			{ ...details, labels, running: true, id: "other" },
		]) {
			await expect(
				inspect(
					fixture({
						listContainers: async () => [{ ...container, labels }],
						inspectContainer: async () => inspected,
					}).service,
				),
			).rejects.toThrow(DockerServiceError);
		}
	},
);

test("prepares only writable opted-in mounts using the uniquely identified control-plane image before creating workloads", async () => {
	const f = fixture({
		async listContainers() {
			return [
				{
					...container,
					imageId: "controller-image",
					labels: { "homelab-paas.cluster": "local", "homelab-paas.role": "control-plane" },
				},
			];
		},
	});
	await f.service.createResourceContainer({
		serviceId: "demo",
		resourceId: "app",
		revision: "rev",
		spec: "spec",
		imageId: "image",
		volumes: [
			{ hostPath: "/srv/data", mountPath: "/data" },
			{ hostPath: "/srv/media", mountPath: "/media", readOnly: true },
			{ hostPath: "/srv/custom", mountPath: "/custom", ownership: false },
			{ hostPath: "/srv/grafana", mountPath: "/grafana", ownership: { uid: 472, gid: 0 } },
			{ hostPath: "/srv/plugins", mountPath: "/plugins", ownership: { uid: 472, gid: 0 } },
			{ hostPath: "/srv/config", mountPath: "/config", readOnly: true, ownership: { uid: 472, gid: 0 } },
			{ hostPath: "/srv/data", mountPath: "/data-again", ownership: { uid: 1000, gid: 1000 } },
		],
	});
	expect(f.calls.filter(({ operation }) => operation !== "listContainers").map(({ operation }) => operation)).toEqual(
		["prepareVolumeOwnership", "prepareVolumeOwnership", "createContainer"],
	);
	expect(f.calls.find(({ operation }) => operation === "prepareVolumeOwnership")?.args).toEqual([
		"controller-image",
		["/srv/data"],
		{
			"homelab-paas.cluster": "local",
			"homelab-paas.disposable": "local",
			"homelab-paas.owner-service": "demo",
			"homelab-paas.role": "volume-init",
		},
		"1000:1000",
	]);
	expect(f.calls.filter(({ operation }) => operation === "prepareVolumeOwnership").at(1)?.args).toEqual([
		"controller-image",
		["/srv/grafana", "/srv/plugins"],
		{
			"homelab-paas.cluster": "local",
			"homelab-paas.disposable": "local",
			"homelab-paas.owner-service": "demo",
			"homelab-paas.role": "volume-init",
		},
		"472:0",
	]);
});

test.each(["metrics", "other-service"])("resolves %s volumes before ownership and mounting", async (serviceId) => {
	const f = fixture(
		{
			async listContainers() {
				return [
					{ ...container, labels: { "homelab-paas.cluster": "local", "homelab-paas.role": "control-plane" } },
				];
			},
		},
		undefined,
		{
			async resolve(path) {
				expect(path).toMatch(/^\/var\/lib\/paas\/services\//);
				return path.replace("/var/lib/paas", "/host/state");
			},
		},
	);
	const volumes = [
		{ name: "grafana", mountPath: "/data", ownership: { uid: 472, gid: 0 } },
		{ mountPath: "/home/agent/.config/gh", readOnly: true },
		{ name: "unowned", mountPath: "/unowned", ownership: false as const },
		{ hostPath: "/var/run/docker.sock", mountPath: "/var/run/docker.sock", readOnly: true },
	];
	await f.service.createResourceContainer({
		serviceId,
		resourceId: "app",
		revision: "rev",
		spec: "spec",
		imageId: "image",
		volumes,
	});
	expect(f.calls.find(({ operation }) => operation === "prepareVolumeOwnership")?.args).toEqual([
		container.imageId,
		[`/host/state/services/${serviceId}/volumes/_grafana`],
		{
			"homelab-paas.cluster": "local",
			"homelab-paas.disposable": "local",
			"homelab-paas.owner-service": serviceId,
			"homelab-paas.role": "volume-init",
		},
		"472:0",
	]);
	expect(f.calls.find(({ operation }) => operation === "createContainer")?.args).toEqual([
		expect.objectContaining({
			volumes: [
				{
					mountPath: "/data",
					ownership: { uid: 472, gid: 0 },
					hostPath: `/host/state/services/${serviceId}/volumes/_grafana`,
				},
				{ ...volumes.at(1), hostPath: `/host/state/services/${serviceId}/volumes/app/home/agent/.config/gh` },
				{
					mountPath: "/unowned",
					ownership: false,
					hostPath: `/host/state/services/${serviceId}/volumes/_unowned`,
				},
				volumes.at(3),
			],
		}),
	]);
	expect(volumes.map(({ hostPath }) => hostPath)).toEqual([undefined, undefined, undefined, "/var/run/docker.sock"]);
});

test("refuses to create a generated volume without a verified host mount", async () => {
	const f = fixture({}, undefined, { resolve: async () => undefined });
	await expect(
		f.service.createResourceContainer({
			serviceId: "demo",
			resourceId: "app",
			revision: "rev",
			spec: "spec",
			imageId: "image",
			volumes: [{ mountPath: "/data" }],
		}),
	).rejects.toMatchObject({ kind: "infrastructure" });
	expect(f.calls).toEqual([]);
});

test("binds the reserved dashboard source read-only through the control-plane backing directory", async () => {
	const labels = { "homelab-paas.cluster": "local", "homelab-paas.role": "control-plane" };
	const hostPaths = new DockerHostPathResolver(
		{
			async listContainers() {
				return [{ id: "controller", names: [], imageId: "sha256:a", state: "running", labels }];
			},
			async inspectContainer() {
				return {
					id: "controller",
					imageId: "sha256:a",
					running: true,
					labels,
					networks: {},
					mounts: [{ type: "bind", source: "/repo/local/data", destination: "/var/lib/paas" }],
				};
			},
		},
		"local",
	);
	const f = fixture({}, undefined, hostPaths);
	await f.service.createResourceContainer({
		serviceId: "metrics",
		resourceId: "grafana",
		revision: "rev",
		spec: "spec",
		imageId: "image",
		volumes: [
			{ hostPath: dashboardDirectory, mountPath: "/dashboards", readOnly: true },
			{ hostPath: "/var/run/docker.sock", mountPath: "/var/run/docker.sock", readOnly: true },
		],
	});
	expect(f.calls.find(({ operation }) => operation === "createContainer")?.args).toEqual([
		expect.objectContaining({
			volumes: [
				{ hostPath: "/repo/local/data/platform/grafana/dashboards", mountPath: "/dashboards", readOnly: true },
				{ hostPath: "/var/run/docker.sock", mountPath: "/var/run/docker.sock", readOnly: true },
			],
		}),
	]);
	expect(f.calls.some(({ operation }) => operation === "prepareVolumeOwnership")).toBe(false);
});

test("rejects writable or unresolved reserved dashboard sources without creating containers", async () => {
	const base = { serviceId: "metrics", resourceId: "grafana", revision: "rev", spec: "spec", imageId: "image" };
	const volume = { hostPath: dashboardDirectory, mountPath: "/dashboards" };
	const writable = fixture();
	await expect(
		writable.service.createResourceContainer({ ...base, volumes: [{ ...volume, readOnly: false }] }),
	).rejects.toMatchObject({ kind: "infrastructure" });
	const resolved: string[] = [];
	const unresolved = fixture({}, undefined, {
		async resolve(containerPath) {
			resolved.push(containerPath);
			return undefined;
		},
	});
	await expect(
		unresolved.service.createResourceContainer({ ...base, volumes: [{ ...volume, readOnly: true }] }),
	).rejects.toMatchObject({ kind: "infrastructure" });
	await expect(fixture().service.createResourceContainer({ ...base, volumes: [volume] })).rejects.toMatchObject({
		kind: "infrastructure",
	});
	expect(resolved).toEqual([dashboardDirectory]);
	for (const f of [writable, unresolved]) {
		expect(f.calls.some(({ operation }) => operation === "createContainer")).toBe(false);
	}
});

test("preserves workload settings for the Docker adapter", async () => {
	const f = fixture();
	const volumes = [{ hostPath: "/mnt/external drive", mountPath: "/data", readOnly: true }];
	const devices = [{ hostPath: "/dev/dri", mountPath: "/dev/dri" }];
	const supplementaryGroups = [109];
	const limits = { cpus: 0.5, memoryMiB: 512 };
	const hostPorts = [{ protocol: "udp" as const, containerPort: 8080, hostPort: 18080, bindAddress: "::1" }];
	await f.service.createResourceContainer({
		serviceId: "demo",
		resourceId: "app",
		revision: "rev",
		spec: "spec",
		imageId: "image",
		volumes,
		privileged: true,
		selinuxLabeling: false,
		devices,
		supplementaryGroups,
		hostPorts,
		limits,
	});
	expect(f.calls.find(({ operation }) => operation === "createContainer")?.args).toEqual([
		expect.objectContaining({
			volumes,
			limits,
			hostPorts,
			devices,
			supplementaryGroups,
			privileged: true,
			selinuxLabeling: false,
		}),
	]);
});
const identity = {
	...ownership,
	"homelab-paas.resource": "app",
	"homelab-paas.revision": "rev",
	"homelab-paas.spec": "abcdef0123456789",
};
const container: DockerContainer = {
	id: "c",
	names: ["/arbitrary"],
	imageId: "sha256:a",
	state: "exited",
	labels: identity,
};
const details: DockerContainerDetails = {
	id: "c",
	imageId: "sha256:a",
	running: false,
	labels: identity,
	networks: {},
};
const network: DockerNetwork = {
	id: "n",
	name: "paas-local-demo",
	driver: "bridge",
	labels: ownership,
	containerIds: [],
};

function fixture(
	overrides: Partial<IDockerClient> = {},
	scraperNetworking?: { reconcile(): Promise<void> },
	hostPaths?: IHostPathResolver,
	now?: () => number,
) {
	const calls: { operation: string; args: unknown[] }[] = [];
	function record(operation: string, ...args: unknown[]) {
		calls.push({ operation, args });
	}
	const client: IDockerClient = {
		async inspectControlPlane() {
			return null;
		},
		async inspectControlPlaneImage() {
			return null;
		},
		async renameContainer(...args) {
			record("renameContainer", ...args);
		},
		async createControlPlaneReplacement(options) {
			record("createControlPlaneReplacement", options);
			return "replacement";
		},
		async createControlPlaneUpdater(options) {
			record("createControlPlaneUpdater", options);
			return "updater";
		},
		async prepareVolumeOwnership(...args) {
			record("prepareVolumeOwnership", ...args);
		},
		async readContainerLogs() {
			return "";
		},
		async createNetwork(options) {
			record("createNetwork", options);
			return "n";
		},
		async inspectNetwork(id) {
			record("inspectNetwork", id);
			return network;
		},
		async connectNetwork(...args) {
			record("connectNetwork", ...args);
		},
		async disconnectNetwork(...args) {
			record("disconnectNetwork", ...args);
		},
		async removeNetwork(...args) {
			record("removeNetwork", ...args);
		},
		async listContainers(options) {
			record("listContainers", options);
			return [container];
		},
		async inspectContainer(id) {
			record("inspectContainer", id);
			return details;
		},
		async createContainer(options) {
			record("createContainer", options);
			return "new";
		},
		async startContainer(...args) {
			record("startContainer", ...args);
		},
		async unpauseContainer(...args) {
			record("unpauseContainer", ...args);
		},
		async stopContainer(...args) {
			record("stopContainer", ...args);
		},
		async removeContainer(...args) {
			record("removeContainer", ...args);
		},
		async removeImage(...args) {
			record("removeImage", ...args);
		},
		async inspectImage(reference) {
			record("inspectImage", reference);
			return { id: "sha256:a", metadata: { labels: {}, tags: ["image:latest"], digests: ["image@sha256:a"] } };
		},
		async pullImage(reference) {
			record("pullImage", reference);
		},
		...overrides,
	};
	return {
		service: new DockerService(
			client,
			testConfig({ metadata: { clusterId: "local" } }),
			scraperNetworking,
			hostPaths,
			"fixture-token",
			now,
		),
		calls,
	};
}

test("queries all containers by cluster and service, optionally narrowing to a resource", async () => {
	const f = fixture();
	expect(await f.service.listServiceContainers("demo")).toEqual([
		{ id: "c", imageId: "sha256:a", resourceId: "app", revision: "rev", spec: "abcdef0123456789", state: "exited" },
	]);
	await f.service.listServiceContainers("demo", "app");
	expect(f.calls).toEqual([
		{ operation: "listContainers", args: [{ all: true, labels: ownership }] },
		{
			operation: "listContainers",
			args: [{ all: true, labels: { ...ownership, "homelab-paas.resource": "app" } }],
		},
	]);
});

test.each(["homelab-paas.resource", "homelab-paas.revision", "homelab-paas.spec"])(
	"rejects missing container identity: %s",
	async (key) => {
		const labels = { ...identity, [key]: "" };
		await expect(
			fixture({
				async listContainers() {
					return [{ ...container, labels }];
				},
			}).service.listServiceContainers("demo"),
		).rejects.toEqual(new DockerServiceError("invalid-identity"));
	},
);

test("does not trust a container outside the requested ownership or resource scope", async () => {
	for (const labels of [
		{ ...identity, "homelab-paas.cluster": "other" },
		{ ...identity, "homelab-paas.service": "other" },
	]) {
		await expect(
			fixture({
				async listContainers() {
					return [{ ...container, labels }];
				},
			}).service.listServiceContainers("demo"),
		).rejects.toMatchObject({ kind: "ownership" });
	}
	await expect(fixture().service.listServiceContainers("demo", "different")).rejects.toMatchObject({
		kind: "invalid-identity",
	});
});

test("inspects owned containers and explicitly reports absence", async () => {
	expect(await fixture().service.inspectServiceContainer("demo", "c")).toEqual(details);
	expect(
		await fixture({
			async inspectContainer() {
				return null;
			},
		}).service.inspectServiceContainer("demo", "c"),
	).toBeNull();
	await expect(fixture().service.inspectServiceContainer("other", "c")).rejects.toMatchObject({ kind: "ownership" });
});

test("inspects service networks by convention and verifies ownership labels", async () => {
	const f = fixture();
	expect(await f.service.inspectServiceNetwork("demo")).toEqual(network);
	expect(f.calls).toEqual([{ operation: "inspectNetwork", args: ["paas-local-demo"] }]);
	expect(
		await fixture({
			async inspectNetwork() {
				return null;
			},
		}).service.inspectServiceNetwork("demo"),
	).toBeNull();
	await expect(
		fixture({
			async inspectNetwork() {
				return { ...network, labels: {} };
			},
		}).service.inspectServiceNetwork("demo"),
	).rejects.toMatchObject({ kind: "ownership" });
});

test("prepares a missing service network and attaches the cluster's infrastructure containers", async () => {
	let repairs = 0;
	const f = fixture(
		{
			async inspectNetwork() {
				return null;
			},
			async listContainers(options) {
				const role = options?.labels?.["homelab-paas.role"];
				return [
					{
						...container,
						id: `${role}-id`,
						labels: { "homelab-paas.cluster": "local", "homelab-paas.role": role ?? "" },
					},
				];
			},
		},
		{
			async reconcile() {
				repairs++;
			},
		},
	);
	await f.service.prepareServiceNetwork("demo");
	expect(repairs).toBe(1);
	expect(f.calls).toContainEqual({
		operation: "createNetwork",
		args: [{ name: "paas-local-demo", driver: "bridge", labels: ownership }],
	});
	expect(f.calls.filter((call) => call.operation === "connectNetwork")).toEqual([
		{ operation: "connectNetwork", args: ["n", "control-plane-id", ["control-plane.paas.internal"]] },
		{ operation: "connectNetwork", args: ["n", "envoy-id"] },
	]);
});

test("reuses owned networks and skips existing infrastructure attachments", async () => {
	const filters: unknown[] = [];
	const f = fixture({
		async inspectContainer() {
			return {
				...details,
				networks: { "paas-local-demo": { address: "1.2.3.4", aliases: ["control-plane.paas.internal"] } },
			};
		},
		async inspectNetwork() {
			return { ...network, containerIds: ["control-plane-id", "envoy-id"] };
		},
		async listContainers(options) {
			filters.push(options);
			const role = options?.labels?.["homelab-paas.role"] ?? "";
			return [
				{
					...container,
					id: `${role}-id`,
					labels: { "homelab-paas.cluster": "local", "homelab-paas.role": role },
				},
			];
		},
	});
	await f.service.prepareServiceNetwork("demo");
	expect(f.calls.filter((call) => ["createNetwork", "connectNetwork"].includes(call.operation))).toEqual([]);
	expect(filters).toEqual(
		["control-plane", "envoy"].map((role) => ({
			all: true,
			labels: { "homelab-paas.cluster": "local", "homelab-paas.role": role },
		})),
	);
});

test("repairs an existing control-plane attachment missing its metrics DNS alias", async () => {
	const f = fixture({
		async inspectNetwork() {
			return { ...network, containerIds: ["control-plane-id", "envoy-id"] };
		},
		async listContainers(options) {
			const role = options?.labels?.["homelab-paas.role"] ?? "";
			return [
				{
					...container,
					id: `${role}-id`,
					labels: { "homelab-paas.cluster": "local", "homelab-paas.role": role },
				},
			];
		},
	});
	await f.service.prepareServiceNetwork("demo");
	expect(f.calls.filter(({ operation }) => ["connectNetwork", "disconnectNetwork"].includes(operation))).toEqual([
		{ operation: "disconnectNetwork", args: ["n", "control-plane-id"] },
		{ operation: "connectNetwork", args: ["n", "control-plane-id", ["control-plane.paas.internal"]] },
	]);
});

test.each([0, 2])("rejects ambiguous infrastructure before creating or attaching anything: %s peers", async (count) => {
	const f = fixture({
		async listContainers() {
			return Array.from({ length: count }, () => container);
		},
		async inspectNetwork() {
			return null;
		},
	});
	await expect(f.service.prepareServiceNetwork("demo")).rejects.toMatchObject({ kind: "infrastructure" });
	expect(f.calls.filter((call) => ["createNetwork", "connectNetwork"].includes(call.operation))).toEqual([]);
});

test("rejects infrastructure outside the cluster or requested role", async () => {
	const f = fixture();
	await expect(f.service.prepareServiceNetwork("demo")).rejects.toMatchObject({ kind: "infrastructure" });
	expect(f.calls.some((call) => call.operation === "connectNetwork")).toBe(false);
});

test("creates a resource container with platform naming, labels and resource alias", async () => {
	const f = fixture();
	expect(
		await f.service.createResourceContainer({
			serviceId: "demo",
			resourceId: "app",
			revision: "rev",
			spec: "abcdef0123456789",
			imageId: "sha256:a",
			command: ["node", "app.js"],
			env: { FOO: "bar" },
		}),
	).toBe("new");
	expect(f.calls).toEqual([
		{
			operation: "createContainer",
			args: [
				{
					name: "paas-local-demo-app-abcdef012345",
					image: "sha256:a",
					command: ["node", "app.js"],
					env: { FOO: "bar" },
					labels: identity,
					network: "paas-local-demo",
					aliases: ["app"],
					restartPolicy: "unless-stopped",
				},
			],
		},
	]);
});

test("instance identities allow overlapping containers with the same resource specification", async () => {
	const f = fixture();
	for (const instanceId of ["attempt-1", "attempt-2"]) {
		await f.service.createResourceContainer({
			serviceId: "demo",
			resourceId: "app",
			revision: "rev",
			spec: "abcdef0123456789",
			imageId: "image",
			instanceId,
		});
	}
	expect(f.calls.map((call) => call.args)).toMatchObject([
		[{ name: "paas-local-demo-app-abcdef012345-attempt-1", labels: identity }],
		[{ name: "paas-local-demo-app-abcdef012345-attempt-2", labels: identity }],
	]);
});

test("starts, stops and removes only containers owned by the requested service", async () => {
	const f = fixture();
	await f.service.startServiceContainer("demo", "c");
	await f.service.stopServiceContainer("demo", "c", 45);
	await f.service.removeServiceContainer("demo", "c");
	expect(f.calls.filter((call) => !["inspectContainer", "listContainers"].includes(call.operation))).toEqual([
		{ operation: "startContainer", args: ["c"] },
		{ operation: "stopContainer", args: ["c", 45] },
		{ operation: "removeContainer", args: ["c"] },
	]);
	await expect(f.service.startServiceContainer("other", "c")).rejects.toMatchObject({ kind: "ownership" });
	await expect(f.service.stopServiceContainer("other", "c", 30)).rejects.toMatchObject({ kind: "ownership" });
	await expect(f.service.removeServiceContainer("other", "c")).rejects.toMatchObject({ kind: "ownership" });
	expect(f.calls.filter((call) => !["inspectContainer", "listContainers"].includes(call.operation))).toHaveLength(3);
});

test("removing the last container immediately removes its image after a fresh host-wide inventory", async () => {
	const f = fixture({
		async listContainers() {
			return [];
		},
	});
	await f.service.removeServiceContainer("demo", "c");
	expect(f.calls).toEqual([
		{ operation: "inspectContainer", args: ["c"] },
		{ operation: "removeContainer", args: ["c"] },
		{ operation: "inspectImage", args: ["sha256:a"] },
		{ operation: "removeImage", args: ["sha256:a"] },
	]);
});

test("removes only old stopped volume helpers after a fresh identity, state and protection check", async () => {
	const labels = {
		"homelab-paas.cluster": "local",
		"homelab-paas.disposable": "local",
		"homelab-paas.owner-service": "demo",
		"homelab-paas.role": "volume-init",
	};
	const old = { ...details, labels, createdAt: "2026-01-01T00:00:00Z", running: false };
	const candidates: Record<string, DockerContainerDetails> = {
		eligible: old,
		young: { ...old, createdAt: "2026-01-01T03:00:00Z" },
		protected: { ...old, labels: { ...labels, "homelab-paas.protected": "true" } },
		foreign: { ...old, labels: { ...labels, "homelab-paas.cluster": "foreign" } },
		workload: { ...old, labels: { ...labels, "homelab-paas.service": "demo" } },
		infrastructure: { ...old, labels: { ...labels, "homelab-paas.role": "envoy" } },
		paused: { ...old, running: true, paused: true },
		started: { ...old, running: true },
		concurrentStart: old,
	};
	const removed: string[] = [];
	const f = fixture(
		{
			async listContainers(options) {
				expect(options).toEqual({ all: true, labels: { "homelab-paas.disposable": "local" } });
				return Object.keys(candidates).map((id) => ({ ...container, id, labels, state: "exited" }));
			},
			async inspectContainer(id) {
				const candidate = candidates[id];
				return candidate ? { ...candidate, id } : null;
			},
			async removeContainer(id) {
				if (id === "concurrentStart") throw new DockerClientError("conflict");
				removed.push(id);
			},
		},
		undefined,
		undefined,
		() => Date.parse("2026-01-01T07:00:00Z"),
	);
	expect(await f.service.pruneVolumeHelpers()).toBe(1);
	expect(removed).toEqual(["eligible"]);
});

test("reports volume-helper cleanup failure and permits a subsequent retry", async () => {
	let fail = true;
	const f = fixture({
		async listContainers() {
			if (fail) throw new DockerClientError("unavailable");
			return [];
		},
	});
	await expect(f.service.pruneVolumeHelpers()).rejects.toMatchObject({ kind: "unavailable" });
	fail = false;
	expect(await f.service.pruneVolumeHelpers()).toBe(0);
});

test.each(["running", "exited", "created"])(
	"retains images shared by %s containers, including other clusters",
	async (state) => {
		let inventoryOptions: unknown;
		const f = fixture({
			async listContainers(options) {
				inventoryOptions = options;
				return [{ ...container, id: "unrelated", state, labels: {} }];
			},
		});
		await f.service.removeServiceContainer("demo", "c");
		expect(inventoryOptions).toEqual({ all: true });
		expect(f.calls.some(({ operation }) => operation === "removeImage")).toBe(false);
	},
);

test("preserves the image referenced by a protected retired container", async () => {
	const f = fixture({
		async inspectContainer() {
			return { ...details, labels: { ...details.labels, "homelab-paas.protected": "true" } };
		},
		async listContainers() {
			return [];
		},
	});
	await f.service.removeServiceContainer("demo", "c");
	expect(f.calls.map(({ operation }) => operation)).toEqual(["removeContainer"]);
});

test.each<DockerImage>([
	{ id: "sha256:a", metadata: { labels: { "homelab-paas.protected": "true" }, tags: [], digests: [] } },
	{ id: "sha256:a", metadata: { labels: { "homelab-paas.cluster": "foreign" }, tags: [], digests: [] } },
	{ id: "sha256:a", metadata: { labels: {}, tags: ["local:main", "unowned:backup"], digests: [] } },
	{ id: "sha256:a", metadata: { labels: {}, tags: ["local:main"], digests: ["unowned@sha256:a"] } },
	{ id: "sha256:a", metadata: { labels: {}, tags: ["local:main"], digests: ["local@sha256:a", "local@sha256:b"] } },
	{ id: "sha256:a" },
	{ id: "sha256:foreign", metadata: { labels: {}, tags: [], digests: [] } },
])("preserves protected, shared, unverified, and foreign images: %j", async (image) => {
	const f = fixture({
		async listContainers() {
			return [];
		},
		async inspectImage() {
			return image;
		},
	});
	await f.service.removeServiceContainer("demo", "c");
	expect(f.calls.map(({ operation }) => operation)).toEqual(["inspectContainer", "removeContainer"]);
});

test("retains a failed candidate image for the next attempt even when no container uses it", async () => {
	const f = fixture({
		async listContainers() {
			return [];
		},
	});
	await f.service.removeServiceContainer("demo", "c", "retain-image");
	expect(f.calls.map(({ operation }) => operation)).toEqual(["inspectContainer", "removeContainer"]);
});

test.each(["not-found", "conflict", "unavailable"] as const)(
	"image cleanup handles %s after container removal",
	async (kind) => {
		const f = fixture({
			async listContainers() {
				return [];
			},
			async removeImage() {
				throw new DockerClientError(kind);
			},
		});
		const removal = f.service.removeServiceContainer("demo", "c");
		if (kind === "unavailable") await expect(removal).rejects.toMatchObject({ kind });
		else await expect(removal).resolves.toBeUndefined();
	},
);

test("missing containers make start fail but stop and removal succeed", async () => {
	const f = fixture({
		async inspectContainer() {
			return null;
		},
	});
	await expect(f.service.startServiceContainer("demo", "c")).rejects.toMatchObject({ kind: "not-found" });
	await f.service.stopServiceContainer("demo", "c", 30);
	await f.service.removeServiceContainer("demo", "c");
	expect(f.calls).toEqual([]);
});

test("stop and removal tolerate disappearance after inspection but propagate other failures", async () => {
	const f = fixture({
		async stopContainer() {
			throw new DockerClientError("not-found");
		},
		async removeContainer() {
			throw new DockerClientError("not-found");
		},
	});
	await f.service.stopServiceContainer("demo", "c", 30);
	await f.service.removeServiceContainer("demo", "c");
	await expect(
		fixture({
			async removeContainer() {
				throw new DockerClientError("conflict");
			},
		}).service.removeServiceContainer("demo", "c"),
	).rejects.toMatchObject({ kind: "conflict" });
});

test("uses a preloaded local image without pulling", async () => {
	const f = fixture();
	expect(await f.service.resolveImage("app:local")).toBe("sha256:a");
	expect(f.calls).toEqual([{ operation: "inspectImage", args: ["app:local"] }]);
});

test("resolves a loaded immutable image ID without treating it as a registry reference", async () => {
	const reference = `sha256:${"a".repeat(64)}`;
	const f = fixture();
	expect(await f.service.resolveImage(reference)).toBe("sha256:a");
	expect(f.calls).toEqual([{ operation: "inspectImage", args: [reference] }]);
});

test("reports an absent immutable image ID without attempting a registry pull", async () => {
	const f = fixture({
		async inspectImage() {
			return null;
		},
	});
	await expect(f.service.resolveImage(`sha256:${"a".repeat(64)}`)).rejects.toMatchObject({ kind: "not-found" });
	expect(f.calls).toEqual([]);
});

test.each(["app:1", "app:local", "sha256:release"])(
	"pulls and inspects images that need resolving: %s",
	async (reference) => {
		let inspections = 0;
		const order: string[] = [];
		const f = fixture({
			async inspectImage() {
				order.push("inspect");
				return reference.endsWith(":local") && inspections++ === 0 ? null : { id: "sha256:new" };
			},
			async pullImage() {
				order.push("pull");
			},
		});
		expect(await f.service.resolveImage(reference)).toBe("sha256:new");
		expect(order).toEqual(reference.endsWith(":local") ? ["inspect", "pull", "inspect"] : ["pull", "inspect"]);
	},
);

test("image failures propagate and a successful pull must produce an inspectable image", async () => {
	const f = fixture({
		async pullImage() {
			throw new DockerClientError("unavailable");
		},
	});
	await expect(f.service.resolveImage("app:1")).rejects.toMatchObject({ kind: "unavailable" });
	expect(f.calls).toEqual([]);
	await expect(
		fixture({
			async inspectImage() {
				return null;
			},
		}).service.resolveImage("app:1"),
	).rejects.toMatchObject({ kind: "not-found" });
});
test("log reads verify service ownership before accessing container output", async () => {
	const calls: string[] = [];
	const f = fixture({
		async readContainerLogs(id) {
			calls.push(id);
			return "logs";
		},
	});
	expect(await f.service.readServiceContainerLogs("demo", "c")).toBe("logs");
	await expect(f.service.readServiceContainerLogs("other", "c")).rejects.toMatchObject({ kind: "ownership" });
	expect(calls).toEqual(["c"]);
});
test.each(["old-secret", "rotated-secret"])(
	"log output masks password fields while preserving ordinary text across rotation: %s",
	async (secret) => {
		const f = fixture({
			async inspectContainer() {
				return { ...details, env: { PASSWORD: secret } };
			},
			async readContainerLogs() {
				return `PASSWORD=${secret}\nordinary ${secret}\n`;
			},
		});
		expect(await f.service.readServiceContainerLogs("demo", "c")).toBe(`PASSWORD=[redacted]\nordinary ${secret}\n`);
	},
);
test.each(["healthy", "alias", "missing", "identity", "stopped", "attachment", "ambiguous"])(
	"independently audits infrastructure identities and the control-plane alias: %s",
	async (condition) => {
		const labels = (role: string) => ({ "homelab-paas.cluster": "local", "homelab-paas.role": role });
		const f = fixture({
			inspectNetwork: async () => ({
				...network,
				containerIds: condition === "attachment" ? [] : ["control-plane", "envoy"],
			}),
			listContainers: async (query) => {
				const role = query?.labels?.["homelab-paas.role"] ?? "";
				const peer = { ...container, id: role, state: "running", labels: labels(role) };
				return condition === "ambiguous" ? [peer, peer] : [peer];
			},
			inspectContainer: async (id) =>
				condition === "missing"
					? null
					: {
							...details,
							id,
							running: condition !== "stopped",
							labels: labels(condition === "identity" ? "foreign" : id),
							networks: {
								"paas-local-demo": {
									address: "10.0.0.2",
									aliases: condition === "alias" ? [] : ["control-plane.paas.internal"],
								},
							},
						},
		});
		expect(await f.service.inspectServiceInfrastructure("demo")).toBe(condition === "healthy");
	},
);
