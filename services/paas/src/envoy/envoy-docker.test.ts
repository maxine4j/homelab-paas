import { expect, test, vi } from "vitest";

import type { CreateContainerOptions } from "../docker/docker-client.ts";
import type { DockerContainerDetails, DockerNetwork } from "../docker/types.ts";
import { EnvoyDocker } from "./envoy-docker.ts";

const labels = { "homelab-paas.cluster": "demo", "homelab-paas.role": "envoy" };
const name = "paas-demo-envoy";
const networkName = `${name}-public`;

const fixture = () => {
	const service: DockerNetwork = {
		name: "workload",
		id: "service-id",
		driver: "bridge",
		labels: {},
		containerIds: [],
	};
	const containers = new Map<string, DockerContainerDetails>();
	const ready = vi.fn(async () => true);
	let publicNetwork: DockerNetwork | null = null;
	const docker = {
		listContainers: vi.fn(async () =>
			[...containers.values()]
				.filter((container) => container.labels["homelab-paas.role"] === "envoy")
				.map((container) => ({ ...container, names: [], state: "running" })),
		),
		inspectContainer: vi.fn(async (id: string) => containers.get(id === name ? "new" : id) ?? null),
		inspectNetwork: vi.fn(async () => publicNetwork),
		createNetwork: vi.fn(async ({ name, labels }: { name: string; labels?: Record<string, string> }) => {
			publicNetwork = { id: "public-id", name, labels: labels ?? {}, driver: "bridge", containerIds: [] };
			return publicNetwork.id;
		}),
		inspectImage: vi.fn(async () => ({ id: "envoy-image" })),
		pullImage: vi.fn(async () => {}),
		createContainer: vi.fn(async (options: CreateContainerOptions) => {
			containers.set("new", {
				id: "new",
				imageId: options.image,
				labels: options.labels ?? {},
				running: false,
				networks: { [networkName]: { address: "", aliases: [] } },
				restartPolicy: options.restartPolicy,
				mounts: options.volumes?.map(({ hostPath, mountPath, readOnly }) => ({
					type: "bind",
					source: hostPath,
					destination: mountPath,
					readOnly,
				})),
				portBindings: Object.fromEntries(
					(options.hostPorts ?? []).map(({ bindAddress, containerPort, hostPort }) => [
						`${containerPort}/tcp`,
						[{ address: bindAddress, port: String(hostPort) }],
					]),
				),
			});
			return "new";
		}),
		connectNetwork: vi.fn(async (_network: string, id: string) => {
			containers.get(id)!.networks[service.name] = { address: "", aliases: [] };
		}),
		startContainer: vi.fn(async (id: string) => {
			Object.assign(containers.get(id)!, { running: true, startedAt: "start" });
		}),
		stopContainer: vi.fn(async (id: string) => {
			containers.get(id)!.running = false;
		}),
		unpauseContainer: vi.fn(async (id: string) => {
			containers.get(id)!.paused = false;
		}),
		removeContainer: vi.fn(async (id: string) => {
			containers.delete(id);
		}),
		exec: vi.fn(async (_id: string, _command: string[]) => ({ exitCode: 0, output: "" })),
	};
	const resolveAll = vi.fn(async (paths: readonly string[]) => paths.map((path) => `/host${path}`));
	const manager = new EnvoyDocker(docker, { resolveAll }, "demo", async () => [service], "fixture-bootstrap", ready);
	return { manager, docker, containers, ready, resolveAll, service };
};

test("replaces outdated owned Envoy, attaches the service bridge, and reuses the running replacement", async () => {
	const f = fixture();
	f.containers.set("old", { id: "old", imageId: "envoy-image", running: true, labels, networks: {} });
	await expect(f.manager.ensure({ publicIngress: true })).resolves.toBe("new:start");
	expect(f.docker.stopContainer).toHaveBeenCalledWith("old", 5);
	expect(f.docker.removeContainer).toHaveBeenCalledWith("old");
	expect(f.docker.connectNetwork).toHaveBeenCalledWith("service-id", "new");
	expect(f.docker.createContainer).toHaveBeenCalledWith(
		expect.objectContaining({
			name,
			command: ["-c", "/var/lib/paas/platform/envoy/envoy.yaml", "--drain-time-s", "10"],
			hostPorts: [
				{ containerPort: 80, hostPort: 80, protocol: "tcp", bindAddress: "" },
				{ containerPort: 443, hostPort: 443, protocol: "tcp", bindAddress: "" },
			],
			volumes: [
				{
					hostPath: "/host/var/lib/paas/platform/envoy",
					mountPath: "/var/lib/paas/platform/envoy",
					readOnly: true,
				},
				{ hostPath: "/host/run/paas/envoy-admin", mountPath: "/run/paas/envoy-admin", readOnly: false },
				{ hostPath: "/host/run/paas/static-ingress", mountPath: "/run/paas/static-ingress", readOnly: true },
				{
					hostPath: "/host/var/lib/paas/platform/tls/ingress",
					mountPath: "/var/lib/paas/platform/tls/ingress",
					readOnly: true,
				},
			],
			restartPolicy: "no",
		}),
	);
	await expect(f.manager.ensure()).resolves.toBe("new:start");
	expect(f.docker.createContainer).toHaveBeenCalledTimes(1);
});

test("checks authenticated management routing through the private HTTPS listener", async () => {
	const { manager, containers, docker } = fixture();
	await manager.ensure();
	containers.get("new")!.networks["demo-tailscale-link"] = { address: "172.25.2.8", aliases: [] };
	docker.exec.mockResolvedValueOnce({ exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\n{"state":"setup"}' });
	await expect(manager.managementReady("paas.internal.example.org")).resolves.toBe(true);
	expect(docker.exec).toHaveBeenCalledWith("new", [
		"sh",
		"-c",
		expect.stringContaining('-verify_hostname "$1" -verify_return_error'),
		"probe",
		"paas.internal.example.org",
		"172.25.2.8",
		"/var/lib/paas/platform/tls/ingress/ingress.pem",
	]);
	docker.exec.mockResolvedValueOnce({ exitCode: 0, output: 'HTTP/1.1 200 OK\r\n\r\n{"status":"up"}' });
	await expect(manager.managementReady("paas.internal.example.org")).resolves.toBe(false);
});

test("batches mount paths and observes the running Envoy once at each end of a healthy pass", async () => {
	const { manager, docker, resolveAll, service } = fixture();
	await manager.ensure();
	expect(resolveAll).toHaveBeenCalledExactlyOnceWith([
		"/var/lib/paas/platform/envoy",
		"/run/paas/envoy-admin",
		"/run/paas/static-ingress",
		"/var/lib/paas/platform/tls/ingress",
	]);
	resolveAll.mockClear();
	docker.inspectContainer.mockClear();
	service.containerIds.push("new");
	await manager.ensure();
	expect(resolveAll).toHaveBeenCalledTimes(1);
	expect(docker.inspectContainer.mock.calls).toEqual([[name], ["new"]]);
});

test("starts closed, opens both ports in one replacement and unpublishes both when intent is withdrawn", async () => {
	const { manager, docker } = fixture();
	await manager.ensure();
	expect(docker.createContainer.mock.lastCall?.[0].hostPorts).toEqual([]);
	await manager.ensure({ publicIngress: true });
	expect(docker.createContainer.mock.lastCall?.[0].hostPorts?.map(({ hostPort }) => hostPort)).toEqual([80, 443]);
	await manager.ensure({ publicIngress: false });
	expect(docker.createContainer.mock.lastCall?.[0].hostPorts).toEqual([]);
	expect(docker.createContainer).toHaveBeenCalledTimes(3);
});

test("repairs an unhealthy Envoy and host port drift even when the specification label is unchanged", async () => {
	const { manager, docker, containers, ready } = fixture();
	await manager.ensure();
	ready.mockResolvedValueOnce(false);
	await manager.ensure({ checkHealth: true });
	expect(docker.createContainer).toHaveBeenCalledTimes(2);
	containers.get("new")!.portBindings = { "443/tcp": [{ address: "", port: "443" }] };
	await manager.ensure();
	expect(docker.createContainer).toHaveBeenCalledTimes(3);
});

test("refuses to touch a container using the managed name without cluster ownership", async () => {
	const f = fixture();
	f.containers.set("new", { id: "new", imageId: "envoy-image", running: true, labels: {}, networks: {} });
	await expect(f.manager.ensure()).rejects.toThrow(/already in use/);
	expect(f.docker.stopContainer).not.toHaveBeenCalled();
	expect(f.docker.removeContainer).not.toHaveBeenCalled();
});
