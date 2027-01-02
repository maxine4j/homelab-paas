import { expect, test, vi } from "vitest";

import type { CreateContainerOptions } from "../docker/docker-client.ts";
import type { DockerContainerDetails, DockerNetwork } from "../docker/types.ts";
import { EnvoyDocker } from "./envoy-docker.ts";

const labels = { "homelab-paas.cluster": "demo", "homelab-paas.role": "envoy" };
const name = "paas-demo-envoy";
const networkName = `${name}-public`;
const service: DockerNetwork = { name: "workload", id: "service-id", driver: "bridge", labels: {}, containerIds: [] };

const fixture = () => {
	const containers = new Map<string, DockerContainerDetails>();
	let publicNetwork: DockerNetwork | null = null;
	const inspect = async (id: string) => containers.get(id === name ? "new" : id) ?? null;
	const docker = {
		listContainers: vi.fn(async () =>
			[...containers.values()]
				.filter((container) => container.labels["homelab-paas.role"] === "envoy")
				.map((container) => ({ ...container, names: [], state: "running" })),
		),
		inspectContainer: inspect,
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
		removeContainer: vi.fn(async (id: string) => {
			containers.delete(id);
		}),
	};
	const manager = new EnvoyDocker(
		docker,
		{ resolve: async (path) => `/host${path}` },
		"demo",
		{
			httpPort: 80,
			httpsPort: 443,
		},
		async () => [service],
		"fixture-bootstrap",
	);
	return { manager, docker, containers };
};

test("replaces outdated owned Envoy, attaches the service bridge, and reuses the running replacement", async () => {
	const f = fixture();
	f.containers.set("old", { id: "old", imageId: "envoy-image", running: true, labels, networks: {} });
	await expect(f.manager.ensure()).resolves.toBe("new:start");
	expect(f.docker.stopContainer).toHaveBeenCalledWith("old", 10);
	expect(f.docker.removeContainer).toHaveBeenCalledWith("old");
	expect(f.docker.connectNetwork).toHaveBeenCalledWith("service-id", "new");
	expect(f.docker.createContainer).toHaveBeenCalledWith(
		expect.objectContaining({
			name,
			command: ["-c", "/var/lib/paas/platform/envoy/envoy.yaml", "--drain-time-s", "60"],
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
			restartPolicy: "unless-stopped",
		}),
	);
	await expect(f.manager.ensure()).resolves.toBe("new:start");
	expect(f.docker.createContainer).toHaveBeenCalledTimes(1);
});

test("refuses to touch a container using the managed name without cluster ownership", async () => {
	const f = fixture();
	f.containers.set("new", { id: "new", imageId: "envoy-image", running: true, labels: {}, networks: {} });
	await expect(f.manager.ensure()).rejects.toThrow(/already in use/);
	expect(f.docker.stopContainer).not.toHaveBeenCalled();
	expect(f.docker.removeContainer).not.toHaveBeenCalled();
});
