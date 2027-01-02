import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { uiLiveServerSchema } from "@homelab-paas/shared-contracts";
import { expect, test, vi } from "vitest";
import { WebSocket } from "ws";

import { decodeDescriptorYaml } from "../../src/config/paas-config.ts";
import type { ServiceContainer } from "../../src/docker/types.ts";
import { ChangeBus } from "../../src/events/change-bus.ts";
import { CachedPaasUiService } from "../../src/frontend/cached-paas-ui-service.ts";
import { ManagementStateTask } from "../../src/frontend/management-state-task.ts";
import { PaasUiService } from "../../src/frontend/paas-ui-service.ts";
import { UiLiveService } from "../../src/frontend/ui-live-service.ts";
import { UiWebSocket } from "../../src/frontend/ui-websocket.ts";
import { HealthHistoryService } from "../../src/health/health-history-service.ts";
import { HealthHistoryStore } from "../../src/health/health-history-store.ts";
import { ResourceHealthService } from "../../src/health/resource-health-service.ts";
import { RuntimeObservations } from "../../src/observation/runtime-observations.ts";
import { ResourceRoutingPolicy } from "../../src/reconciler/networking/resource-routing-policy.ts";
import { ResourceSpecification } from "../../src/reconciler/resource-specification.ts";
import { ResourceStatusService } from "../../src/status/resource-status-service.ts";
import { InMemoryKeyValueStore } from "../../src/store/in-memory-store.ts";
import { mkdtemp, rm } from "../../src/util/file.ts";
import { probe } from "../../src/util/healthcheck.ts";
import { sleep } from "../../src/util/sleep.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { administrator } from "../util/administrator.ts";
import { MockHttpServer } from "../util/http-server.ts";

test("HTTP health polling pushes resource health over WebSocket with independent sync while retaining container state", async () => {
	let ready = true;
	const endpoint = await new MockHttpServer((request) =>
		request.url.pathname === "/ready" ? new Response("ready", { status: ready ? 200 : 503 }) : undefined,
	).listen();
	const server = createServer();
	const changes = new ChangeBus();
	const config = testConfig({ services: { demo: { remote: "local", descriptorPath: "/demo.yaml" } } });
	const git = {
		fetchFile: async () => ({
			revision: "rev",
			content: JSON.stringify({
				version: 1,
				metadata: { serviceId: "demo" },
				resources: {
					app: {
						type: "web",
						image: "app:1",
						ingress: { network: "internet", auth: false, port: Number(new URL(endpoint.url).port) },
						healthcheckUrl: "/ready",
					},
				},
			}),
		}),
		readCommit: async () => ({ message: "Deploy app", authorName: "CI", authoredAt: "2026-10-30T00:00:00Z" }),
	};
	const file = await git.fetchFile();
	const resource = decodeDescriptorYaml(file.content, "demo", file.revision).resources["app"];
	if (resource?.type !== "web") throw new Error("Expected web fixture");
	const spec = new ResourceSpecification().get("app", { ...resource, primary: true, env: [] });
	const containers: ServiceContainer[] = [
		{ id: "c", resourceId: "app", imageId: "image", revision: "rev", state: "running", spec },
	];
	const docker = {
		listServiceContainers: vi.fn(async () => containers),
		inspectServiceContainer: vi.fn(async () => ({
			id: "c",
			imageId: "image",
			running: true,
			labels: {},
			networks: { internal: { address: "127.0.0.1", aliases: [] } },
		})),
		inspectServiceNetwork: vi.fn(async () => ({
			id: "net",
			name: "internal",
			driver: "bridge",
			labels: {},
			containerIds: ["c"],
		})),
		readServiceContainerLogs: async () => "",
	};
	const observations = new RuntimeObservations(docker, Date.now);
	const health = new ResourceHealthService(
		config,
		git,
		decodeDescriptorYaml,
		observations,
		probe,
		changes,
		observations,
	);
	const ui = new PaasUiService(
		new ResourceRoutingPolicy(),
		new ResourceStatusService(new ResourceSpecification(), {
			resolve: async (_serviceId, env) =>
				env.map((entry) => ({ name: entry.name, value: "value" in entry ? entry.value : "test-secret" })),
		}),
		config,
		git,
		decodeDescriptorYaml,
		observations,
		{ read: async () => ({ phase: "ready", activeRevision: "rev" }), write: async () => {} },
		{ list: async () => [], append: async () => {} },
		health,
	);
	const cache = new CachedPaasUiService(
		ui,
		config,
		changes,
		new HealthHistoryService(new HealthHistoryStore(new InMemoryKeyValueStore<unknown>()), Date.now),
	);
	const task = new ManagementStateTask(health, cache);
	const directory = await mkdtemp(join(tmpdir(), "health-session-"));
	const { auth, token, sessions } = await administrator(directory);
	const origin = "https://paas.internal.example.test";
	const headers = { origin, host: new URL(origin).host, cookie: `__Host-paas_management=${token}` };
	const adapter = new UiWebSocket(new UiLiveService(cache, ui, changes), () => origin, sessions, sleep, {
		allowed: (request) => request.headers.host === headers.host,
		retain: () => () => {},
	});
	adapter.attach(server);
	let socket: WebSocket | undefined;
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing listener");
		socket = new WebSocket(`ws://127.0.0.1:${address.port}/api/ui/live`, { headers });
		await once(socket, "open");
		const received: unknown[] = [];
		socket.on("message", (bytes) => received.push(uiLiveServerSchema.parse(JSON.parse(String(bytes)))));
		const latest = async (expected: Record<string, unknown>) => {
			await vi.waitFor(() => expect(received.at(-1)).toMatchObject(expected));
		};
		const next = async () => uiLiveServerSchema.parse(JSON.parse(String((await once(socket!, "message"))[0])));
		const snapshot = next();
		socket.send(
			JSON.stringify({
				type: "subscribe",
				id: "health",
				target: { kind: "resource", serviceId: "demo", resourceId: "app" },
			}),
		);
		expect(await snapshot).toMatchObject({
			type: "snapshot",
			data: { sync: "Synced", health: "Unknown", containers: [{ state: "running" }] },
		});
		const reads = docker.listServiceContainers.mock.calls.length;
		await cache.getResource("demo", "app");
		await cache.getResource("demo", "app");
		expect(docker.listServiceContainers).toHaveBeenCalledTimes(reads);
		await task.run();
		const before = [
			docker.listServiceContainers.mock.calls.length,
			docker.inspectServiceContainer.mock.calls.length,
			docker.inspectServiceNetwork.mock.calls.length,
		];
		for (let pass = 0; pass < 3; pass++) {
			await task.run();
			await cache.listServices();
			await cache.getService("demo");
			await cache.getResource("demo", "app");
		}
		expect([
			docker.listServiceContainers.mock.calls.length - before[0]!,
			docker.inspectServiceContainer.mock.calls.length - before[1]!,
			docker.inspectServiceNetwork.mock.calls.length - before[2]!,
		]).toEqual([3, 3, 3]);
		for (const [isReady, expected] of [
			[true, "Healthy"],
			[false, "Degraded"],
			[true, "Healthy"],
		] as const) {
			ready = isReady;
			await task.run();
			await latest({
				type: "snapshot",
				data: { sync: "Synced", health: expected, containers: [{ state: "running" }] },
			});
		}
		health.started("demo", "app");
		expect((await cache.getResource("demo", "app")).health).toBe("Healthy");
		await task.run();
		await latest({ data: { health: "Progressing" } });
		health.finished("demo", "app");
		await task.run();
		await latest({ data: { health: "Healthy" } });
		containers.length = 0;
		await task.run();
		await latest({ data: { health: "Missing", containers: [] } });
		expect(await cache.getService("demo")).toMatchObject({ sync: "OutOfSync", health: "Missing" });
		const timeline = (await cache.getService("demo")).resources.at(0)?.healthTimeline;
		expect(timeline?.periods).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ health: "Healthy" }),
				expect.objectContaining({ health: "Degraded" }),
				expect.objectContaining({ health: "Progressing" }),
				expect.objectContaining({ health: "Missing" }),
			]),
		);
		expect(endpoint.requests.map(({ url }) => url.pathname)).toEqual(Array.from({ length: 8 }, () => "/ready"));
	} finally {
		socket?.terminate();
		await adapter.close();
		auth.close();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await endpoint.close();
		await rm(directory, { recursive: true, force: true });
	}
});
