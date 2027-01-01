import { expect, test, vi } from "vitest";

import { decodeDescriptorYaml, parseConfig } from "../config/paas-config.ts";
import type { DockerContainerDetails, ServiceContainer } from "../docker/types.ts";
import { ChangeBus } from "../events/change-bus.ts";
import { testConfig } from "../util/test/config.ts";
import { ResourceHealthService } from "./resource-health-service.ts";

test("static health observes snapshot integrity independently of Docker containers", async () => {
	const inspect = vi.fn(async () => "current" as "current" | "missing" | "different");
	const config = testConfig({ services: { demo: { remote: "repo", descriptorPath: "sd.yaml" } } });
	const health = new ResourceHealthService(
		config,
		{
			fetchFile: async () => ({
				revision: "rev",
				content: JSON.stringify({
					version: 1,
					metadata: { serviceId: "demo" },
					resources: { site: { type: "static", path: "dist" } },
				}),
			}),
		},
		decodeDescriptorYaml,
		{
			listServiceContainers: async () => [],
			inspectServiceNetwork: async () => null,
			inspectServiceContainer: async () => null,
		},
		async () => false,
		new ChangeBus(),
		undefined,
		{ inspect },
	);
	await health.run();
	expect(health.getStatus("demo", "site", [])).toBe("Healthy");
	inspect.mockResolvedValue("missing");
	await health.run();
	expect(health.getStatus("demo", "site", [])).toBe("Missing");
	inspect.mockResolvedValue("different");
	await health.run();
	expect(health.getStatus("demo", "site", [])).toBe("Degraded");
});

test("dashboard health observes publication inspection independently of Docker containers", async () => {
	const inspect = vi.fn(async () => "current" as "current" | "missing" | "different");
	const config = testConfig({ services: { demo: { remote: "repo", descriptorPath: "sd.yaml" } } });
	const health = new ResourceHealthService(
		config,
		{
			fetchFile: async () => ({
				revision: "rev",
				content: JSON.stringify({
					version: 1,
					metadata: { serviceId: "demo" },
					resources: {
						overview: { type: "dashboard", title: "Overview", path: "dashboards/overview.json" },
					},
				}),
			}),
		},
		decodeDescriptorYaml,
		{
			listServiceContainers: async () => [],
			inspectServiceNetwork: async () => null,
			inspectServiceContainer: async () => null,
		},
		async () => false,
		new ChangeBus(),
		undefined,
		undefined,
		{ inspect },
	);
	await health.run();
	expect(health.getStatus("demo", "overview", [])).toBe("Healthy");
	expect(inspect).toHaveBeenCalledWith({
		serviceId: "demo",
		resourceId: "overview",
		revision: "rev",
		path: "dashboards/overview.json",
	});
	inspect.mockResolvedValue("missing");
	await health.run();
	expect(health.getStatus("demo", "overview", [])).toBe("Missing");
	inspect.mockResolvedValue("different");
	await health.run();
	expect(health.getStatus("demo", "overview", [])).toBe("Degraded");
	inspect.mockRejectedValue(new Error("disk failure"));
	await health.run();
	expect(health.getStatus("demo", "overview", [])).toBe("Unknown");
});

test("dashboard health reports Unknown without publication inspection", async () => {
	const config = testConfig({ services: { demo: { remote: "repo", descriptorPath: "sd.yaml" } } });
	const health = new ResourceHealthService(
		config,
		{
			fetchFile: async () => ({
				revision: "rev",
				content: JSON.stringify({
					version: 1,
					metadata: { serviceId: "demo" },
					resources: {
						overview: { type: "dashboard", title: "Overview", path: "dashboards/overview.json" },
					},
				}),
			}),
		},
		decodeDescriptorYaml,
		{
			listServiceContainers: async () => [],
			inspectServiceNetwork: async () => null,
			inspectServiceContainer: async () => null,
		},
		async () => false,
		new ChangeBus(),
	);
	await health.run();
	expect(health.getStatus("demo", "overview", [])).toBe("Unknown");
});

const fixture = (
	type: "web" | "worker" = "web",
	replicas = 1,
	healthcheck: { healthcheckUrl?: string | null } = { healthcheckUrl: "/ready" },
) => {
	const config = testConfig(
		parseConfig({
			version: 1,
			metadata: { clusterId: "local" },
			ingress: { baseDomain: "example.com" },
			git: { operationTimeoutSeconds: 60 },
			reconciliation: { retryBackoffSeconds: 5, maxRetryBackoffSeconds: 60 },
			services: { demo: { remote: "local", descriptorPath: "/demo.yaml" } },
		}),
	);
	const containers: ServiceContainer[] = [
		{ id: "c", resourceId: "app", revision: "rev", spec: "s", imageId: "image", state: "running" },
	];
	const fetchFile = vi.fn(async () => ({
		revision: "rev",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: {
				app:
					type === "web"
						? {
								type,
								image: "app:1",
								ingress: { port: 80, network: "internet", auth: false },
								...healthcheck,
							}
						: { type, image: "app:1", healthcheckPort: 9000, replicas, ...healthcheck },
			},
		}),
	}));
	const inspectServiceContainer = vi.fn(
		async (_serviceId: string, id: string): Promise<DockerContainerDetails | null> => ({
			id,
			imageId: "image",
			running: true,
			labels: {},
			networks: { internal: { address: "172.1.0.2", aliases: [] } },
		}),
	);
	const listServiceContainers = vi.fn(async () => containers);
	const probe = vi.fn(async () => true);
	const changes = new ChangeBus();
	const receive = vi.fn();
	changes.subscribe(receive);
	const health = new ResourceHealthService(
		config,
		{ fetchFile },
		decodeDescriptorYaml,
		{
			listServiceContainers,
			inspectServiceContainer,
			inspectServiceNetwork: async () => ({
				id: "net",
				name: "internal",
				driver: "bridge",
				labels: {},
				containerIds: containers.map(({ id }) => id),
			}),
		},
		probe,
		changes,
	);
	return { health, config, containers, probe, receive, fetchFile, listServiceContainers, inspectServiceContainer };
};

test.each(["web", "worker"] as const)("%s health uses running state when no URL is configured", async (type) => {
	for (const healthcheckUrl of [undefined, null]) {
		const f = fixture(type, 1, { healthcheckUrl });
		f.probe.mockResolvedValue(false);
		await f.health.run();
		expect(f.health.getStatus("demo", "app", f.containers)).toBe("Healthy");
		expect(f.probe).not.toHaveBeenCalled();
		f.containers[0]!.state = "exited";
		await f.health.run();
		expect(f.health.getStatus("demo", "app", f.containers)).toBe("Degraded");
	}
});

test("polls web readiness independently of reconciliation and pushes only changes", async () => {
	const f = fixture();
	expect(f.health.getStatus("demo", "app", [])).toBe("Missing");
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Unknown");
	await f.health.run();
	expect(f.probe).toHaveBeenCalledWith("172.1.0.2", 80, "/ready");
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Healthy");
	f.receive.mockClear();
	await f.health.run();
	expect(f.receive).not.toHaveBeenCalled();
	f.probe.mockResolvedValue(false);
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Degraded");
	expect(f.receive).toHaveBeenCalledWith({ serviceId: "demo" });
	f.probe.mockResolvedValue(true);
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Healthy");
});

test("targeted refresh probes only the invalidated service without deployment reconciliation", async () => {
	const f = fixture();
	f.config.getServices = () => ({
		demo: { remote: "local", descriptorPath: "/demo.yaml" },
		other: { remote: "local", descriptorPath: "/other.yaml" },
	});
	await f.health.refresh("demo");
	expect(f.fetchFile).toHaveBeenCalledTimes(1);
	expect(f.listServiceContainers).toHaveBeenCalledWith("demo");
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Healthy");
	f.health.invalidateService("demo");
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Unknown");
	f.probe.mockResolvedValue(false);
	await f.health.refresh("demo");
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Degraded");
});

test("a lifecycle invalidation while inventory is pending cannot restore old health", async () => {
	const f = fixture();
	let release!: (containers: ServiceContainer[]) => void;
	f.listServiceContainers.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				release = resolve;
			}),
	);
	const pending = f.health.run();
	f.health.started("demo", "app");
	f.health.finished("demo", "app");
	release(f.containers);
	await pending;
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Unknown");
	expect(f.probe).not.toHaveBeenCalled();
});

test("workers require all expected replicas to pass private health checks", async () => {
	const f = fixture("worker", 2);
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Degraded");
	f.containers.push({ ...f.containers[0]!, id: "second" });
	await f.health.run();
	expect(f.probe).toHaveBeenCalledWith("172.1.0.2", 9000, "/ready");
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Healthy");
	f.probe.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Degraded");
});

test("stopped, disconnected, replaced and missing containers cannot inherit healthy status", async () => {
	const f = fixture();
	await f.health.run();
	f.containers[0]!.id = "replacement";
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Unknown");
	f.containers[0]!.state = "exited";
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Degraded");
	f.containers[0]!.state = "running";
	f.inspectServiceContainer.mockResolvedValue({
		id: "replacement",
		imageId: "image",
		running: true,
		labels: {},
		networks: {},
	});
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Degraded");
	f.containers.length = 0;
	await f.health.run();
	expect(f.health.getStatus("demo", "app", [])).toBe("Missing");
});

test("resource rollout overrides polling without marking other resources deploying; finishing invalidates in-flight probes", async () => {
	const f = fixture();
	let resolve!: (healthy: boolean) => void;
	f.probe.mockImplementationOnce(
		() =>
			new Promise<boolean>((done) => {
				resolve = done;
			}),
	);
	const polling = f.health.run();
	await vi.waitFor(() => expect(f.probe).toHaveBeenCalled());
	f.health.started("demo", "app");
	expect(f.health.getStatus("demo", "app", [])).toBe("Progressing");
	expect(f.health.getStatus("demo", "other", [])).toBe("Missing");
	f.health.finished("demo", "app");
	resolve(true);
	await polling;
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Unknown");
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Healthy");
});

test("descriptor and Docker failures invalidate prior health and recover on later polls", async () => {
	const f = fixture();
	await f.health.run();
	f.fetchFile.mockRejectedValueOnce(new Error("private source error"));
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Unknown");
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Healthy");
	f.listServiceContainers.mockRejectedValueOnce(new Error("Docker unavailable"));
	await f.health.run();
	expect(f.health.getStatus("demo", "app", f.containers)).toBe("Unknown");
});

test("one service or resource failure cannot hide another resource's health", async () => {
	const f = fixture();
	f.config.getServices = () => ({
		demo: { remote: "local", descriptorPath: "/demo.yaml" },
		offline: { remote: "local", descriptorPath: "/offline.yaml" },
	});
	f.fetchFile.mockImplementation(async (serviceId?: string) => {
		if (serviceId === "offline") throw new Error("offline source");
		return {
			revision: "rev",
			content: JSON.stringify({
				version: 1,
				metadata: { serviceId: "demo" },
				resources: {
					app: {
						type: "web",
						image: "app:1",
						ingress: { port: 80, network: "internet", auth: false },
						healthcheckUrl: "/ready",
					},
					jobs: { type: "worker", image: "jobs:1", healthcheckPort: 9000, healthcheckUrl: "/ready" },
				},
			}),
		};
	});
	f.containers.push({ ...f.containers[0]!, id: "jobs", resourceId: "jobs" });
	f.inspectServiceContainer.mockImplementation(async (_serviceId, id) => {
		if (id === "jobs") throw new Error("inspection failed");
		return {
			id,
			imageId: "image",
			running: true,
			labels: {},
			networks: { internal: { address: "172.1.0.2", aliases: [] } },
		};
	});
	await f.health.run();
	expect(
		f.health.getStatus(
			"demo",
			"app",
			f.containers.filter(({ resourceId }) => resourceId === "app"),
		),
	).toBe("Healthy");
	expect(
		f.health.getStatus(
			"demo",
			"jobs",
			f.containers.filter(({ resourceId }) => resourceId === "jobs"),
		),
	).toBe("Unknown");
});

test("observed-only and unsupported resources never report health from container running state", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValueOnce({
		revision: "rev",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: { db: { type: "postgres", image: "postgres:17" } },
		}),
	});
	f.containers.push({ ...f.containers[0]!, id: "db", resourceId: "db" });
	await f.health.run();
	for (const resourceId of ["app", "db"]) {
		const health = f.health.getStatus(
			"demo",
			resourceId,
			f.containers.filter((container) => container.resourceId === resourceId),
		);
		expect(health).toBe("Unknown");
		expect(f.health.refineStatus(health, [{ running: false }])).toBe("Unknown");
	}
	expect(f.probe).not.toHaveBeenCalled();
});

test.each(["Healthy", "Degraded", "Missing", "Unknown", "Progressing"] as const)(
	"inspection refinement preserves %s assessment for running containers",
	(health) => {
		expect(fixture().health.refineStatus(health, [{ running: true }])).toBe(health);
	},
);

test("inspection refinement detects disappearance and stopped containers without overriding Unknown or rollout", async () => {
	const f = fixture();
	await f.health.run();
	expect(f.health.refineStatus(f.health.getStatus("demo", "app", f.containers), [{ running: false }])).toBe(
		"Degraded",
	);
	expect(f.health.refineStatus("Healthy", [{ running: true }, {}])).toBe("Degraded");
	for (const containers of [[], [{}], [{ running: false }], [{ running: true }, {}]]) {
		expect(f.health.refineStatus("Progressing", containers)).toBe("Progressing");
	}
	for (const containers of [[], [{}]]) {
		expect(f.health.refineStatus("Healthy", containers)).toBe("Missing");
		expect(f.health.refineStatus("Unknown", containers)).toBe("Missing");
	}
	f.health.finished("demo", "app");
	const unobserved = f.health.getStatus("demo", "app", f.containers);
	expect(unobserved).toBe("Unknown");
	expect(f.health.refineStatus(unobserved, [{ running: false }])).toBe("Unknown");
	expect(f.health.refineStatus("Unknown", [{ running: true }, {}])).toBe("Unknown");
});
