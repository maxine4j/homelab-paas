import { expect, test } from "vitest";

import type { IDockerService } from "../../../docker/docker-service.ts";
import type { DockerContainerDetails, ServiceContainer } from "../../../docker/types.ts";
import type { INetworkingService } from "../../networking/networking-service.ts";
import { ResourceRoutingPolicy } from "../../networking/resource-routing-policy.ts";
import { DeploymentContainers } from "../deployment-containers.ts";
import type { DeploymentRequest } from "../types.ts";
import { RecreateDeploymentStrategy } from "./recreate-deployment-strategy.ts";

const request: DeploymentRequest = {
	serviceId: "demo",
	resourceId: "app",
	revision: "rev",
	spec: "spec",
	resource: {
		type: "web",
		image: "app:1",
		ingress: { network: "internet", auth: false, port: 8080 },
		env: [{ name: "FOO", value: "bar" }],
		command: ["node", "app.js"],
		healthcheckUrl: "/ready",
		termination: { timeoutSeconds: 45 },
	},
};

test("protects the resolved image while retiring containers before replacement creation", async () => {
	const f = fixture();
	await f.strategy.deploy(request);
	expect(f.calls.filter(({ action }) => action === "remove")).toEqual([
		{ action: "remove", args: ["demo", "old", "sha256:new"] },
	]);
});

test("withdraws and publishes only the selected resource and its primary policy", async () => {
	const f = fixture();
	await f.strategy.deploy({ ...request, resourceId: "admin", resource: { ...request.resource, primary: false } });
	expect(f.calls.filter(({ action }) => action === "route").map(({ args }) => args)).toEqual([
		["admin.demo", undefined],
		["admin.demo", expect.objectContaining({ primary: false })],
	]);
});

test.each([
	["missing", "container is no longer present"],
	["stopped", "container is not running"],
	["address", "container has no address on the service network"],
	["probe", "HTTP health check on port 8080 at /ready did not pass"],
] as const)("reports the last observed web readiness condition: %s", async (condition, reason) => {
	const f = fixture();
	f.docker.inspectServiceContainer = async (): Promise<DockerContainerDetails | null> =>
		condition === "missing"
			? null
			: {
					id: "new",
					imageId: "image",
					labels: {},
					running: condition !== "stopped",
					networks: condition === "address" ? {} : { network: { address: "10.0.0.2", aliases: [] } },
				};
	const strategy = new RecreateDeploymentStrategy(
		new ResourceRoutingPolicy(),
		f.docker,
		f.routes,
		new DeploymentContainers(f.docker, async () => false, f.pause),
	);
	await expect(strategy.deploy(request)).rejects.toThrow(`Container readiness failed after 30 checks: ${reason}`);
});

function fixture() {
	const calls: { action: string; args: unknown[] }[] = [];
	const record = (action: string, ...args: unknown[]) => {
		calls.push({ action, args });
	};
	const old: ServiceContainer = {
		id: "old",
		imageId: "image",
		resourceId: "app",
		revision: "old",
		spec: "old",
		state: "running",
	};
	const docker: IDockerService = {
		async readServiceContainerLogs() {
			return "";
		},
		async listServiceContainers(...args) {
			record("list", ...args);
			return [old];
		},
		async inspectServiceNetwork(...args) {
			record("network", ...args);
			return { id: "n", name: "network", driver: "bridge", labels: {}, containerIds: ["new"] };
		},
		async inspectServiceContainer(...args) {
			record("inspect", ...args);
			return {
				id: "new",
				imageId: "image",
				running: true,
				labels: {},
				networks: { network: { address: "10.0.0.2", aliases: [] }, other: { address: "wrong", aliases: [] } },
			};
		},
		async prepareServiceNetwork(...args) {
			record("prepare", ...args);
		},
		async resolveImage(...args) {
			record("resolve", ...args);
			return "sha256:new";
		},
		async createResourceContainer(...args) {
			record("create", ...args);
			return "new";
		},
		async startServiceContainer(...args) {
			record("start", ...args);
		},
		async stopServiceContainer(...args) {
			record("stop", ...args);
		},
		async removeServiceContainer(...args) {
			record("remove", ...args);
		},
	};
	const routes: INetworkingService = {
		async routeTo(...args) {
			record("route", ...args);
		},
		async withdraw(serviceId) {
			record("route", serviceId, undefined);
		},
	};
	const probe = async (...args: [string, number, string]) => {
		record("probe", ...args);
		return true;
	};
	const pause = async (ms: number) => {
		record("pause", ms);
	};
	return {
		docker,
		calls,
		routes,
		strategy: new RecreateDeploymentStrategy(
			new ResourceRoutingPolicy(),
			docker,
			routes,
			new DeploymentContainers(docker, probe, pause),
		),
		probe,
		pause,
	};
}

test("recreate resolves first, withdraws routing, replaces scoped containers and publishes only after readiness", async () => {
	const f = fixture();
	await f.strategy.deploy(request);
	expect(f.calls.map((c) => c.action)).toEqual([
		"list",
		"resolve",
		"prepare",
		"network",
		"route",
		"stop",
		"remove",
		"create",
		"start",
		"inspect",
		"probe",
		"route",
	]);
	expect(f.calls.at(0)?.args).toEqual(["demo", "app"]);
	expect(f.calls.find((c) => c.action === "stop")?.args).toEqual(["demo", "old", 45]);
	expect(f.calls.find((c) => c.action === "create")?.args).toEqual([
		{
			serviceId: "demo",
			resourceId: "app",
			revision: "rev",
			spec: "spec",
			imageId: "sha256:new",
			command: ["node", "app.js"],
			env: { FOO: "bar" },
		},
	]);
	expect(f.calls.find((c) => c.action === "probe")?.args).toEqual(["10.0.0.2", 8080, "/ready"]);
	expect(f.calls.filter((c) => c.action === "route").map((c) => c.args)).toEqual([
		["app.demo", undefined],
		[
			"app.demo",
			{
				address: "10.0.0.2",
				port: 8080,
				healthcheckPath: "/ready",
				network: "internet" as const,
				auth: false,
				primary: true,
			},
		],
	]);
});

test("uses default termination and skips omitted health checks", async () => {
	const f = fixture();
	await f.strategy.deploy({
		...request,
		resource: { type: "web", image: "app:1", ingress: { network: "internet", auth: false, port: 8080 } },
	});
	expect(f.calls.find((c) => c.action === "stop")?.args).toEqual(["demo", "old", 30]);
	expect(f.calls.at(-1)?.args).toEqual([
		"app.demo",
		{
			address: "10.0.0.2",
			port: 8080,
			healthcheckPath: undefined,
			network: "internet" as const,
			auth: false,
			primary: true,
		},
	]);
	expect(f.calls.some(({ action }) => action === "probe")).toBe(false);
});

test("null disables recreate readiness probes", async () => {
	const f = fixture();
	await f.strategy.deploy({ ...request, resource: { ...request.resource, healthcheckUrl: null } });
	expect(f.calls.some(({ action }) => action === "probe")).toBe(false);
	expect(f.calls.at(-1)?.action).toBe("route");
});

test("propagates resolved secrets, arbitrary host mounts and CPU/memory limits to the replacement", async () => {
	const f = fixture();
	const volumes = [{ hostPath: "/srv/media", mountPath: "/media", readOnly: true }];
	const devices = [{ hostPath: "/dev/dri", mountPath: "/dev/dri" }];
	const supplementaryGroups = [109];
	const limits = { cpus: 0.5, memoryMiB: 256 };
	const hostPorts = [{ protocol: "tcp" as const, containerPort: 8080, hostPort: 18080, bindAddress: "127.0.0.1" }];
	await f.strategy.deploy({
		...request,
		resource: {
			...request.resource,
			env: [{ name: "TOKEN", value: "resolved-secret" }],
			selinuxLabeling: false,
			volumes,
			devices,
			supplementaryGroups,
			limits,
			hostPorts,
		},
	});
	expect(f.calls.find((c) => c.action === "create")?.args).toEqual([
		expect.objectContaining({
			env: { TOKEN: "resolved-secret" },
			selinuxLabeling: false,
			volumes,
			limits,
			hostPorts,
			devices,
			supplementaryGroups,
		}),
	]);
});

test("initial deployment handles an empty current state", async () => {
	const f = fixture();
	f.docker.listServiceContainers = async () => [];
	await f.strategy.deploy(request);
	expect(f.calls.some((c) => ["stop", "remove"].includes(c.action))).toBe(false);
	expect(f.calls.at(-1)?.action).toBe("route");
});

test.each([false, undefined])("publishes private policy when public is %s", async (publicPolicy) => {
	const f = fixture();
	await f.strategy.deploy({
		...request,
		resource: { ...request.resource, ingress: { port: 8080, network: "internet", auth: !publicPolicy } },
	});
	expect(f.calls.at(-1)?.args).toEqual([
		"app.demo",
		expect.objectContaining({ network: "internet" as const, auth: true }),
	]);
});

test.each(["resolveImage", "prepareServiceNetwork", "inspectServiceNetwork"] as const)(
	"preflight failure preserves existing containers and routing: %s",
	async (method) => {
		const f = fixture();
		f.docker[method] = async () => {
			throw new Error("preflight failed");
		};
		await expect(f.strategy.deploy(request)).rejects.toThrow("preflight failed");
		expect(f.calls.some((c) => ["route", "stop", "remove", "create"].includes(c.action))).toBe(false);
	},
);

test("a missing prepared network fails before withdrawing the active route", async () => {
	const f = fixture();
	f.docker.inspectServiceNetwork = async () => null;
	await expect(f.strategy.deploy(request)).rejects.toThrow("Service network is unavailable");
	expect(f.calls.some((c) => c.action === "route")).toBe(false);
});

test("withdrawal failure prevents stopping containers", async () => {
	const f = fixture();
	f.routes.withdraw = async () => {
		throw new Error("route failed");
	};
	await expect(f.strategy.deploy(request)).rejects.toThrow("route failed");
	expect(f.calls.some((c) => c.action === "stop")).toBe(false);
});

test.each([
	"stopServiceContainer",
	"removeServiceContainer",
	"createResourceContainer",
	"startServiceContainer",
] as const)("deployment failures leave the route withdrawn: %s", async (method) => {
	const f = fixture();
	f.docker[method] = async () => {
		throw new Error("deployment failed");
	};
	await expect(f.strategy.deploy(request)).rejects.toThrow(
		method === "stopServiceContainer" || method === "removeServiceContainer"
			? "Container retirement failed"
			: "deployment failed",
	);
	expect(f.calls.filter((c) => c.action === "route").map((c) => c.args)).toEqual([["app.demo", undefined]]);
});

test("readiness retries transient absence and never probes stopped containers or the wrong network", async () => {
	const f = fixture();
	let attempt = 0;
	f.docker.inspectServiceContainer = async (): Promise<DockerContainerDetails | null> => {
		attempt++;
		return attempt === 1
			? null
			: {
					id: "new",
					imageId: "image",
					labels: {},
					running: attempt > 2,
					networks:
						attempt === 3
							? { other: { address: "wrong", aliases: [] } }
							: { network: { address: "10.0.0.2", aliases: [] } },
				};
	};
	await f.strategy.deploy(request);
	expect(attempt).toBe(4);
	expect(f.calls.filter((c) => c.action === "pause")).toHaveLength(3);
	expect(f.calls.filter((c) => c.action === "probe")).toHaveLength(1);
});

test("readiness exhaustion is bounded and never publishes an unready endpoint", async () => {
	const f = fixture();
	let probes = 0;
	const strategy = new RecreateDeploymentStrategy(
		new ResourceRoutingPolicy(),
		f.docker,
		f.routes,
		new DeploymentContainers(
			f.docker,
			async () => {
				probes++;
				return false;
			},
			f.pause,
		),
	);
	await expect(strategy.deploy(request)).rejects.toThrow("Container readiness failed");
	expect(probes).toBe(30);
	expect(f.calls.filter((c) => c.action === "pause")).toHaveLength(29);
	expect(f.calls.filter((c) => c.action === "route").map((c) => c.args)).toEqual([["app.demo", undefined]]);
	expect(f.calls.slice(-2)).toEqual([
		{ action: "stop", args: ["demo", "new", 45] },
		{ action: "remove", args: ["demo", "new"] },
	]);
});

test("publishes when the thirtieth readiness check succeeds", async () => {
	const f = fixture();
	let probes = 0;
	const strategy = new RecreateDeploymentStrategy(
		new ResourceRoutingPolicy(),
		f.docker,
		f.routes,
		new DeploymentContainers(f.docker, async () => ++probes === 30, f.pause),
	);
	await strategy.deploy(request);
	expect(probes).toBe(30);
	expect(f.calls.filter(({ action }) => action === "pause")).toHaveLength(29);
	expect(f.calls.at(-1)?.action).toBe("route");
});

test("route publication failures propagate for the caller to retry", async () => {
	const f = fixture();
	f.routes.routeTo = async () => {
		throw new Error("publication failed");
	};
	await expect(f.strategy.deploy(request)).rejects.toThrow("publication failed");
	expect(f.calls.filter((c) => ["stop", "remove"].includes(c.action))).toEqual([
		{ action: "stop", args: ["demo", "old", 45] },
		{ action: "remove", args: ["demo", "old", "sha256:new"] },
	]);
});

test.each(["stopServiceContainer", "removeServiceContainer"] as const)(
	"retains startup and candidate cleanup failures: %s",
	async (method) => {
		const f = fixture();
		const startup = new Error("start failed");
		const cleanup = new Error("cleanup failed");
		f.docker.startServiceContainer = async () => {
			throw startup;
		};
		if (method === "stopServiceContainer") {
			const original = f.docker.stopServiceContainer;
			f.docker.stopServiceContainer = async (serviceId, id, timeout) => {
				if (id === "new") throw cleanup;
				await original(serviceId, id, timeout);
			};
		} else {
			const original = f.docker.removeServiceContainer;
			f.docker.removeServiceContainer = async (serviceId, id, preserveImageId) => {
				if (id === "new") throw cleanup;
				await original(serviceId, id, preserveImageId);
			};
		}
		await expect(f.strategy.deploy(request)).rejects.toMatchObject({
			message: "Replacement startup and cleanup failed",
			errors: [startup, expect.objectContaining({ errors: [cleanup] })],
		});
		expect(f.calls.filter(({ action }) => action === "route")).toHaveLength(1);
		if (method === "stopServiceContainer")
			expect(f.calls.some(({ action, args }) => action === "remove" && args.at(1) === "new")).toBe(false);
	},
);
