import { expect, test, vi } from "vitest";

import { testConfig } from "../util/test/config.ts";
import { ScraperNetworking } from "./scraper-networking.ts";
import type { DockerContainerDetails, DockerNetwork } from "./types.ts";

const fixture = () => {
	const services = {
		metrics: { remote: "local", descriptorPath: "/metrics.yaml" },
		demo: { remote: "local", descriptorPath: "/demo.yaml" },
	};
	const network = (service: string, cluster = "local"): DockerNetwork => ({
		id: `${cluster}-${service}`,
		name: `paas-${cluster}-${service}`,
		driver: "bridge",
		labels: { "homelab-paas.cluster": cluster, "homelab-paas.service": service },
		containerIds: [],
	});
	const networks = [network("metrics"), network("demo"), network("demo", "foreign"), network("obsolete")];
	const scraper = (id: string): DockerContainerDetails => ({
		id,
		imageId: "image",
		running: true,
		labels: {
			"homelab-paas.cluster": "local",
			"homelab-paas.service": "metrics",
			"homelab-paas.resource": "vm",
			"homelab-paas.revision": "abcdef0",
			"homelab-paas.spec": "spec",
			"homelab-paas.metrics-scraper": "true",
		},
		networks: {
			"paas-local-metrics": { address: "10.0.0.2", aliases: ["vm"] },
			foreign: { address: "10.9.0.2", aliases: ["vm"] },
		},
	});
	const containers = new Map<string, DockerContainerDetails>();
	const docker = {
		listNetworks: vi.fn(async () => networks),
		listContainers: vi.fn(async () =>
			[...containers.values()].map((c) => ({ ...c, names: [], state: c.running ? "running" : "exited" })),
		),
		inspectContainer: vi.fn(async (id: string) => containers.get(id) ?? null),
		inspectNetwork: vi.fn(async (id: string) => networks.find((n) => n.id === id) ?? null),
		connectNetwork: vi.fn(async (id: string, containerId: string, aliases?: string[]) => {
			const n = networks.find((n) => n.id === id)!;
			containers.get(containerId)!.networks[n.name] = { address: "10.1.0.2", aliases: aliases ?? [] };
		}),
		disconnectNetwork: vi.fn(async (id: string, containerId: string) => {
			delete containers.get(containerId)!.networks[networks.find((n) => n.id === id)!.name];
		}),
	};
	return {
		services,
		network,
		networks,
		scraper,
		containers,
		docker,
		networking: new ScraperNetworking(docker, testConfig({ services })),
	};
};

test.each(["scraper-first", "service-first"])(
	"both startup orders and late discovery are idempotent: %s",
	async (order) => {
		const f = fixture();
		if (order === "scraper-first") f.networks.splice(1, 1);
		else await f.networking.reconcile();
		f.containers.set("vm", f.scraper("vm"));
		await f.networking.reconcile();
		if (order === "scraper-first") {
			f.networks.push(f.network("demo"));
			await f.networking.reconcile();
		}
		expect(f.docker.connectNetwork).toHaveBeenCalledExactlyOnceWith("local-demo", "vm", []);
		await f.networking.reconcile();
		expect(f.docker.connectNetwork).toHaveBeenCalledTimes(1);
		expect(f.containers.get("vm")!.networks["paas-local-metrics"]!.aliases).toEqual(["vm"]);
	},
);

test("replacement, disconnect and missed-event audits restore attachments", async () => {
	const f = fixture();
	f.containers.set("vm", f.scraper("vm"));
	await f.networking.reconcile();
	delete f.containers.get("vm")!.networks["paas-local-demo"];
	await f.networking.reconcile();
	f.containers.clear();
	f.containers.set("replacement", f.scraper("replacement"));
	await f.networking.reconcile();
	expect(f.docker.connectNetwork).toHaveBeenCalledTimes(3);
	expect(f.docker.connectNetwork).toHaveBeenLastCalledWith("local-demo", "replacement", []);
});

test("removes obsolete owned attachments and leaked resource aliases; preserves home and foreign networks", async () => {
	const f = fixture();
	const vm = f.scraper("vm");
	vm.networks["paas-local-obsolete"] = { address: "10.2.0.2", aliases: [] };
	vm.networks["paas-local-demo"] = { address: "10.1.0.2", aliases: ["vm"] };
	f.containers.set(vm.id, vm);
	await f.networking.reconcile();
	expect(f.docker.disconnectNetwork.mock.calls).toEqual([
		["local-demo", "vm"],
		["local-obsolete", "vm"],
	]);
	expect(vm.networks["foreign"]).toBeDefined();
	expect(vm.networks["paas-local-demo"]!.aliases).toEqual([]);
});

test.each(["foreign", "incomplete", "infrastructure", "stopped", "unlabelled"])(
	"ignores %s scraper identities even when inventory filters lie",
	async (kind) => {
		const f = fixture();
		const vm = f.scraper("vm");
		if (kind === "foreign") vm.labels["homelab-paas.cluster"] = "foreign";
		if (kind === "incomplete") delete vm.labels["homelab-paas.spec"];
		if (kind === "infrastructure") vm.labels["homelab-paas.role"] = "envoy";
		if (kind === "stopped") vm.running = false;
		if (kind === "unlabelled") delete vm.labels["homelab-paas.metrics-scraper"];
		f.containers.set(vm.id, vm);
		await f.networking.reconcile();
		expect(f.docker.connectNetwork).not.toHaveBeenCalled();
	},
);

test("attachment failures allow other networks and scrapers to proceed and retry later", async () => {
	const f = fixture();
	f.containers.set("vm", f.scraper("vm"));
	f.containers.set("other", f.scraper("other"));
	f.docker.connectNetwork.mockRejectedValueOnce(new Error("unavailable"));
	await expect(f.networking.reconcile()).resolves.toBeUndefined();
	expect(f.containers.get("other")!.networks["paas-local-demo"]).toBeDefined();
	await f.networking.reconcile();
	expect(f.containers.get("vm")!.networks["paas-local-demo"]).toBeDefined();
});

test("concurrent hints serialize with a subsequent pass; shutdown settles and ignores new work", async () => {
	const f = fixture();
	f.containers.set("vm", f.scraper("vm"));
	let release = () => {};
	f.docker.listNetworks.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = () => resolve(f.networks);
			}),
	);
	const first = f.networking.reconcile();
	await vi.waitFor(() => expect(f.docker.listNetworks).toHaveBeenCalledTimes(1));
	const next = f.networking.reconcile();
	release();
	await Promise.all([first, next]);
	expect(f.docker.listNetworks).toHaveBeenCalledTimes(2);
	expect(f.docker.connectNetwork).toHaveBeenCalledTimes(1);
	await f.networking.stop();
	await f.networking.reconcile();
	expect(f.docker.listNetworks).toHaveBeenCalledTimes(2);
});
