import { expect, test } from "vitest";

import type { IDockerService } from "../../../docker/docker-service.ts";
import type { DockerContainerDetails, ServiceContainer } from "../../../docker/types.ts";
import type { INetworkingService } from "../../networking/networking-service.ts";
import { ResourceRoutingPolicy } from "../../networking/resource-routing-policy.ts";
import { ResourceSpecification } from "../../resource-specification.ts";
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
		() => "instance",
		new ResourceSpecification(),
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
	const current = new Map([[old.id, old]]);
	let instance = 0;
	const docker: IDockerService = {
		async readServiceContainerLogs() {
			return "";
		},
		async listServiceContainers(...args) {
			record("list", ...args);
			return [...current.values()];
		},
		async inspectServiceNetwork(...args) {
			record("network", ...args);
			return { id: "n", name: "network", driver: "bridge", labels: {}, containerIds: [...current.keys()] };
		},
		async inspectServiceContainer(serviceId, id) {
			record("inspect", serviceId, id);
			return {
				id,
				imageId: current.get(id)?.imageId ?? "image",
				running: current.get(id)?.state === "running",
				labels: {},
				limits: { nanoCpus: 0, memoryBytes: 0 },
				networks: {
					network: { address: "10.0.0.2", aliases: ["app"] },
					other: { address: "wrong", aliases: [] },
				},
			};
		},
		async prepareServiceNetwork(...args) {
			record("prepare", ...args);
		},
		async resolveImage(...args) {
			record("resolve", ...args);
			return "sha256:new";
		},
		async createResourceContainer(options) {
			record("create", options);
			current.set("new", {
				id: "new",
				imageId: options.imageId,
				resourceId: options.resourceId,
				revision: options.revision,
				spec: options.spec,
				state: "created",
			});
			return "new";
		},
		async startServiceContainer(serviceId, id) {
			record("start", serviceId, id);
			current.get(id)!.state = "running";
		},
		async stopServiceContainer(serviceId, id, timeout) {
			record("stop", serviceId, id, timeout);
			const container = current.get(id);
			if (container) container.state = "exited";
		},
		async removeServiceContainer(...args) {
			record("remove", ...args);
			current.delete(args[1]);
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
	const newStrategy = () =>
		new RecreateDeploymentStrategy(
			new ResourceRoutingPolicy(),
			docker,
			routes,
			new DeploymentContainers(docker, probe, pause),
			() => `instance-${++instance}`,
			new ResourceSpecification(),
		);
	return {
		docker,
		calls,
		current,
		routes,
		strategy: newStrategy(),
		newStrategy,
		probe,
		pause,
	};
}

test("recreate withdraws the route and stops the previous container before startup, then retires it after publication", async () => {
	const f = fixture();
	await f.strategy.deploy(request);
	expect(f.calls.map((c) => c.action)).toEqual([
		"list",
		"prepare",
		"network",
		"resolve",
		"route",
		"stop",
		"create",
		"start",
		"inspect",
		"probe",
		"route",
		"remove",
	]);
	expect(f.calls.at(0)?.args).toEqual(["demo", "app"]);
	expect(f.calls.find((c) => c.action === "stop")?.args).toEqual(["demo", "old", 45]);
	expect(f.calls.find((c) => c.action === "create")?.args).toEqual([
		{
			serviceId: "demo",
			resourceId: "app",
			revision: "rev",
			spec: "spec",
			instanceId: "instance-1",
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
	expect(f.calls.findLast(({ action }) => action === "route")?.args).toEqual([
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
	expect(f.calls.at(-1)?.action).toBe("remove");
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
	expect(f.calls.findLast(({ action }) => action === "route")?.args).toEqual([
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

test.each(["stopServiceContainer", "createResourceContainer", "startServiceContainer"] as const)(
	"prepublication failure retains the predecessor and leaves its route withdrawn: %s",
	async (method) => {
		const f = fixture();
		f.docker[method] = async () => {
			throw new Error("deployment failed");
		};
		await expect(f.strategy.deploy(request)).rejects.toThrow(
			method === "stopServiceContainer" ? "Failed to stop previous containers" : "deployment failed",
		);
		expect(f.calls.filter((c) => c.action === "route").map((c) => c.args)).toEqual([["app.demo", undefined]]);
		expect(f.current.get("old")?.state).toBe(method === "stopServiceContainer" ? "running" : "exited");
		if (method === "stopServiceContainer") expect(f.calls.some(({ action }) => action === "create")).toBe(false);
	},
);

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
		() => "instance",
		new ResourceSpecification(),
	);
	await expect(strategy.deploy(request)).rejects.toThrow("Container readiness failed");
	expect(probes).toBe(30);
	expect(f.calls.filter((c) => c.action === "pause")).toHaveLength(29);
	expect(f.calls.filter((c) => c.action === "route").map((c) => c.args)).toEqual([["app.demo", undefined]]);
	expect(f.calls.slice(-2)).toEqual([
		{ action: "stop", args: ["demo", "new", 45] },
		{ action: "remove", args: ["demo", "new", "retain-image"] },
	]);
	expect(f.current.get("old")?.state).toBe("exited");
});

test("publishes when the thirtieth readiness check succeeds", async () => {
	const f = fixture();
	let probes = 0;
	const strategy = new RecreateDeploymentStrategy(
		new ResourceRoutingPolicy(),
		f.docker,
		f.routes,
		new DeploymentContainers(f.docker, async () => ++probes === 30, f.pause),
		() => "instance",
		new ResourceSpecification(),
	);
	await strategy.deploy(request);
	expect(probes).toBe(30);
	expect(f.calls.filter(({ action }) => action === "pause")).toHaveLength(29);
	expect(f.calls.at(-1)?.action).toBe("remove");
});

test("after uncertain route publication a fresh strategy rechecks and republishes the running replacement", async () => {
	const f = fixture();
	const routeTo = f.routes.routeTo;
	f.routes.routeTo = async () => {
		throw new Error("publication failed");
	};
	await expect(f.strategy.deploy(request)).rejects.toThrow("publication failed");
	expect(f.current.get("old")?.state).toBe("exited");
	expect(f.current.get("new")?.state).toBe("running");
	f.routes.routeTo = routeTo;
	f.calls.length = 0;
	await f.newStrategy().deploy(request);
	expect([...f.current.keys()]).toEqual(["new"]);
	expect(f.calls.filter(({ action }) => action === "route")).toEqual([
		{ action: "route", args: ["app.demo", expect.objectContaining({ address: "10.0.0.2" })] },
	]);
	expect(f.calls.filter(({ action }) => ["resolve", "create", "start"].includes(action))).toEqual([]);
	expect(f.calls.map(({ action }) => action).slice(-3)).toEqual(["probe", "route", "remove"]);
});

test("a retirement failure leaves the accepted replacement running for retry", async () => {
	const f = fixture();
	const remove = f.docker.removeServiceContainer;
	f.docker.removeServiceContainer = async () => {
		throw new Error("cannot remove predecessor");
	};
	await expect(f.strategy.deploy(request)).rejects.toThrow("Container retirement failed");
	expect(f.current.get("old")?.state).toBe("exited");
	expect(f.current.get("new")?.state).toBe("running");
	f.docker.removeServiceContainer = remove;
	await f.newStrategy().deploy(request);
	expect([...f.current.keys()]).toEqual(["new"]);
	expect(f.calls.filter(({ action }) => action === "create")).toHaveLength(1);
});

test("a forced same-spec rollout uses a fresh name and does not reuse the running predecessor", async () => {
	const f = fixture();
	f.current.get("old")!.spec = request.spec;
	await f.strategy.deploy({ ...request, force: true });
	expect(f.calls.find(({ action }) => action === "create")?.args).toEqual([
		expect.objectContaining({ spec: request.spec, instanceId: "instance-1" }),
	]);
	expect([...f.current.keys()]).toEqual(["new"]);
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
			f.docker.removeServiceContainer = async (serviceId, id) => {
				if (id === "new") throw cleanup;
				await original(serviceId, id);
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
