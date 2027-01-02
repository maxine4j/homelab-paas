import { expect, test, vi } from "vitest";

import type { CreateContainerOptions } from "../docker/docker-client.ts";
import type { DockerContainerDetails, DockerNetwork } from "../docker/types.ts";
import { TailscaleDocker, UnsafeTailscaleTopology } from "./tailscale-docker.ts";

const labels = (role: string) => ({ "homelab-paas.cluster": "test", "homelab-paas.role": role });
const egress = "test-tailscale-egress";
const link = "test-tailscale-link";
const gatewayName = "test-tailscale";
const network = (name: string, role: string, internal: boolean, containerIds: string[]): DockerNetwork => ({
	id: name,
	name,
	driver: "bridge",
	internal,
	labels: labels(role),
	containerIds,
	options: internal ? { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" } : {},
});
const setup = () => {
	const mutations: string[] = [];
	const container = (id: string, role: string, running: boolean): DockerContainerDetails => ({
		id,
		running,
		imageId: "original",
		labels: labels(role),
		networks: {},
	});
	const envoy = container("envoy", "envoy", true);
	envoy.networks[link] = { address: "172.25.2.8", aliases: ["envoy-target"] };
	const registry = new Map<string, { name: string; data: DockerContainerDetails }>([
		["envoy", { name: "envoy", data: envoy }],
	]);
	const add = (id: string, name: string, data: DockerContainerDetails) => registry.set(id, { name, data });
	const output = new Map([
		[egress, network(egress, "tailscale-egress", false, [])],
		[link, network(link, "tailscale-link", true, ["envoy"])],
	]);
	let image: { id: string } | null = { id: "original" };
	const client = {
		listContainers: vi.fn(async () =>
			[...registry.values()].map(({ name, data }) => ({
				id: data.id,
				labels: data.labels,
				names: [`/${name}`],
				imageId: data.imageId,
				state: data.running ? "running" : "exited",
			})),
		),
		inspectContainer: vi.fn(async (id: string) => registry.get(id)?.data ?? null),
		inspectNetwork: vi.fn(async (id: string) => output.get(id) ?? null),
		createNetwork: vi.fn(),
		createContainer: vi.fn(async (options: CreateContainerOptions) => {
			mutations.push("create");
			const data = container("gateway", "tailscale", false);
			data.labels = options.labels!;
			data.imageId = options.image;
			data.restartPolicy = options.restartPolicy;
			data.mounts = options.volumes!.map((mount) => ({
				type: "bind",
				source: mount.hostPath,
				destination: mount.mountPath,
				readOnly: mount.readOnly ?? false,
			}));
			data.networks[egress] = { address: "172.24.2.8", aliases: [] };
			add(data.id, options.name, data);
			return data.id;
		}),
		startContainer: vi.fn(async (id: string) => {
			mutations.push(`start:${id}`);
			registry.get(id)!.data.running = true;
		}),
		stopContainer: vi.fn(async (id: string) => {
			mutations.push(`stop:${id}`);
			registry.get(id)!.data.running = false;
		}),
		unpauseContainer: vi.fn(async (id: string) => {
			registry.get(id)!.data.paused = false;
		}),
		removeContainer: vi.fn(async (id: string) => {
			mutations.push(`remove:${id}`);
			registry.delete(id);
		}),
		connectNetwork: vi.fn(async (name: string, id: string) => {
			mutations.push(`connect:${id}`);
			registry.get(id)!.data.networks[name] = { address: "172.25.2.9", aliases: [] };
		}),
		disconnectNetwork: vi.fn(),
		inspectImage: vi.fn(async () => image),
		pullImage: vi.fn(async () => {
			mutations.push("pull");
			image = { id: "upgrade" };
		}),
		exec: vi.fn(),
	} satisfies ConstructorParameters<typeof TailscaleDocker>[0];
	const resolveAll = vi.fn(async (paths: readonly string[]) =>
		paths.map((path) => path.replace("/local/state", "/host/state")),
	);
	const adapter = new TailscaleDocker(client, { resolveAll }, "test", "/local/state");
	return {
		adapter,
		client,
		resolveAll,
		mutations,
		registry,
		add,
		container,
		output,
		setImageMissing: () => {
			image = null;
		},
	};
};

test("replaces outdated Serve mappings and requires both bridge responders", async () => {
	const { adapter, client } = setup();
	const { id } = await adapter.ensure();
	const ok = { exitCode: 0, output: "HTTP/1.1 204 No Content" };
	const current = {
		exitCode: 0,
		output: JSON.stringify({
			TCP: { "80": { TCPForward: "envoy-target:18080" }, "443": { TCPForward: "envoy-target:18443" } },
		}),
	};
	client.exec
		.mockResolvedValueOnce({ exitCode: 0, output: '{"TCP":{"8443":{"TCPForward":"envoy-target:18443"}}}' })
		.mockResolvedValueOnce({ exitCode: 0, output: "" })
		.mockResolvedValueOnce(current)
		.mockResolvedValueOnce(ok)
		.mockResolvedValueOnce(ok);
	await expect(adapter.forwardingReady(id)).resolves.toBe(true);
	expect(client.exec.mock.calls.map(([, args]) => args.join(" "))).toEqual([
		expect.stringContaining("tailscale serve status --json"),
		expect.stringContaining("tailscale serve set-raw"),
		expect.stringContaining("tailscale serve status --json"),
		expect.stringContaining("http://envoy-target:18080/_paas/tailscale-ready"),
		expect.stringContaining("https://envoy-target:18443/_paas/tailscale-ready"),
	]);
	client.exec
		.mockResolvedValueOnce(current)
		.mockResolvedValueOnce({ exitCode: 1, output: "" })
		.mockResolvedValueOnce(ok);
	await expect(adapter.forwardingReady(id)).resolves.toBe(false);
});

test("repairs an unhealthy gateway without changing protected daemon state mounts", async () => {
	const { adapter, client, registry } = setup();
	await adapter.ensure();
	registry.get("gateway")!.data.healthStatus = "unhealthy";
	await adapter.ensure();
	expect(client.stopContainer).toHaveBeenCalledWith("gateway", 5);
	expect(client.createContainer).toHaveBeenCalledTimes(2);
	expect(client.createContainer.mock.lastCall?.[0].volumes).toEqual([
		{ hostPath: "/host/state/node", mountPath: "/var/lib/tailscale" },
		{ hostPath: "/host/state/forward", mountPath: "/etc/paas-forward", readOnly: true },
	]);
});

test("removes stopped duplicates, converges without mutations, and pulls before replacing with the same state path", async () => {
	const { adapter, client, add, container, mutations, setImageMissing } = setup();
	add("duplicate", "renamed", container("duplicate", "tailscale", false));
	expect(await adapter.ensure()).toEqual({ id: "gateway", envoyAddress: "172.25.2.8" });
	expect(mutations).toEqual(["remove:duplicate", "create", "connect:gateway", "start:gateway"]);
	expect(client.createContainer).toHaveBeenCalledWith(
		expect.objectContaining({
			entrypoint: ["/usr/local/bin/tailscaled"],
			command: expect.arrayContaining([
				"--tun=userspace-networking",
				"--state=/var/lib/tailscale/tailscaled.state",
			]),
			capDrop: ["ALL"],
			noNewPrivileges: true,
			gatewayPriority: 1,
		}),
	);
	mutations.length = 0;
	await adapter.ensure();
	expect(mutations).toEqual([]);
	setImageMissing();
	await adapter.ensure();
	expect(mutations).toEqual(["pull", "stop:gateway", "remove:gateway", "create", "connect:gateway", "start:gateway"]);
	expect(client.createContainer.mock.calls[0]?.[0].volumes).toEqual(
		client.createContainer.mock.calls[1]?.[0].volumes,
	);
});

test("reports foreign container name collisions while preserving foreign resources", async () => {
	const { adapter, add, container, mutations } = setup();
	add("duplicate", "renamed", container("duplicate", "tailscale", true));
	add("foreign", gatewayName, container("foreign", "unmanaged", true));
	await expect(adapter.ensure()).rejects.toBeInstanceOf(UnsafeTailscaleTopology);
	expect(mutations).toEqual(["stop:duplicate", "remove:duplicate"]);
});

test("reports foreign attachments including stopped containers", async () => {
	const { adapter, add, container, mutations } = setup();
	await adapter.ensure();
	mutations.length = 0;
	const foreign = container("foreign", "unmanaged", false);
	foreign.networks[link] = { address: "", aliases: [] };
	add("foreign", "other", foreign);
	await expect(adapter.ensure()).rejects.toBeInstanceOf(UnsafeTailscaleTopology);
	expect(mutations).toEqual(["stop:gateway", "remove:gateway"]);
});

test("inspects each stopped peer once per pass and re-observes it for unexpected attachments", async () => {
	const { adapter, client, add, container, resolveAll } = setup();
	const foreign = container("foreign", "unmanaged", false);
	add("foreign", "other", foreign);
	await adapter.ensure();
	expect(client.inspectContainer.mock.calls.filter(([id]) => id === "foreign")).toEqual([["foreign"]]);
	expect(resolveAll).toHaveBeenCalledExactlyOnceWith(["/local/state/node", "/local/state/forward"]);

	client.inspectContainer.mockClear();
	client.inspectNetwork.mockClear();
	resolveAll.mockClear();
	await adapter.ensure();
	expect(client.inspectContainer.mock.calls.filter(([id]) => id === "foreign")).toEqual([["foreign"]]);
	expect(client.inspectNetwork.mock.calls).toEqual([[egress], [link], [egress], [link]]);
	expect(resolveAll).toHaveBeenCalledTimes(1);

	client.inspectContainer.mockClear();
	foreign.networks[link] = { address: "", aliases: [] };
	await expect(adapter.ensure()).rejects.toMatchObject({ reason: "unexpected-attachment" });
	expect(client.inspectContainer.mock.calls.filter(([id]) => id === "foreign")).toEqual([["foreign"]]);
});

test("repairs a failed secondary attachment without opening another state writer", async () => {
	const { adapter, client, mutations } = setup();
	client.connectNetwork.mockRejectedValueOnce(new Error("network unavailable"));
	await expect(adapter.ensure()).rejects.toThrow("network unavailable");
	expect(mutations).toEqual(["create"]);
	await adapter.ensure();
	expect(mutations).toEqual(["create", "connect:gateway", "start:gateway"]);
});

test("temporarily stopped Envoy degrades the gateway without replacing it", async () => {
	const { adapter, registry, mutations } = setup();
	await adapter.ensure();
	mutations.length = 0;
	registry.get("envoy")!.data.running = false;
	await expect(adapter.ensure()).rejects.toThrow("Envoy is unavailable");
	expect(mutations).toEqual([]);
	registry.get("envoy")!.data.running = true;
	expect(await adapter.ensure()).toEqual({ id: "gateway", envoyAddress: "172.25.2.8" });
	expect(mutations).toEqual([]);
});

test("observes an unenrolled daemon when the CLI omits its false node-key flag", async () => {
	const { adapter, client } = setup();
	await adapter.ensure();
	client.exec.mockResolvedValueOnce({
		exitCode: 0,
		output: JSON.stringify({
			BackendState: "NeedsLogin",
			AuthURL: "",
			TailscaleIPs: null,
			Self: { ID: "", Online: false },
		}),
	});
	expect(await adapter.observe("gateway")).toMatchObject({ state: "NeedsLogin", hasNodeKey: false, addresses: [] });
});
