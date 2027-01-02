import type { UiService } from "@homelab-paas/shared-contracts";
import { expect, test, vi } from "vitest";

import { InMemoryKeyValueStore } from "../store/in-memory-store.ts";
import { HealthHistoryService } from "./health-history-service.ts";
import { HealthHistoryStore } from "./health-history-store.ts";

const snapshot = (): UiService => ({
	serviceId: "demo",
	health: "Healthy",
	sync: "Synced",
	source: {},
	descriptorStatus: "available",
	resources: [{ resourceId: "service", type: "web", health: "Degraded", sync: "Synced", containers: [] }],
});

test("tracks aggregate and resource health separately without mutating inspection snapshots", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	const store = new HealthHistoryStore(backing);
	let at = 100;
	const history = new HealthHistoryService(store, () => at);
	const original = snapshot();
	await history.observe(original);
	at = 200;
	const result = await history.observe(original);
	expect(result.healthTimeline).toEqual({ observedAt: 200, periods: [{ start: 100, end: 200, health: "Healthy" }] });
	expect(result.resources.at(0)?.healthTimeline?.periods.at(0)?.health).toBe("Degraded");
	expect(original.healthTimeline).toBeUndefined();
	at = 300;
	const restarted = await new HealthHistoryService(store, () => at).observe(original);
	expect(restarted.healthTimeline?.periods).toHaveLength(2);
	expect(restarted.healthTimeline?.periods.at(0)?.end).toBe(100);
});

test("stable 30-second samples extend live coverage and checkpoint every five minutes without disk reads", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	const get = vi.spyOn(backing, "get");
	const set = vi.spyOn(backing, "set");
	const store = new HealthHistoryStore(backing);
	let at = 0;
	const history = new HealthHistoryService(store, () => at);
	await history.observe(snapshot());
	for (at = 30_000; at < 300_000; at += 30_000) {
		const result = await history.observe(snapshot());
		expect(result.healthTimeline).toEqual({ observedAt: at, periods: [{ start: 0, end: at, health: "Healthy" }] });
		expect(set).toHaveBeenCalledTimes(1);
	}
	await history.observe(snapshot());
	expect(get).toHaveBeenCalledTimes(1);
	expect(set).toHaveBeenCalledTimes(2);
	expect((await store.read("demo"))["$service"]).toEqual({
		observedAt: 300_000,
		periods: [{ start: 0, end: 300_000, health: "Healthy" }],
	});
});

test("resource additions, removals and transitions checkpoint immediately even with steady aggregate health", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	const set = vi.spyOn(backing, "set");
	const store = new HealthHistoryStore(backing);
	let at = 100;
	const history = new HealthHistoryService(store, () => at);
	const original = snapshot();
	await history.observe(original);
	at = 200;
	const resource = { ...original.resources[0]!, health: "Missing" as const };
	await history.observe({ ...original, resources: [resource] });
	expect(set).toHaveBeenCalledTimes(2);
	at = 300;
	await history.observe({ ...original, resources: [] });
	expect(set).toHaveBeenCalledTimes(3);
	expect((await store.read("demo"))["service"]).toBeUndefined();
	at = 400;
	await history.observe({ ...original, resources: [resource] });
	expect(set).toHaveBeenCalledTimes(4);
	expect((await store.read("demo"))["service"]?.periods).toEqual([{ start: 400, end: 400, health: "Missing" }]);
});

test("history failures preserve status without falsely showing complete history, and retry next observation", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	const store = new HealthHistoryStore(backing);
	vi.spyOn(backing, "set").mockRejectedValueOnce(new Error("disk unavailable"));
	const history = new HealthHistoryService(store, () => 100);
	expect(await history.observe(snapshot())).toEqual(snapshot());
	expect((await history.observe(snapshot())).healthTimeline?.observedAt).toBe(100);
});

test("a failed history write retains recorded service and resource coverage without extending it", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	const store = new HealthHistoryStore(backing);
	let at = 100;
	const history = new HealthHistoryService(store, () => at);
	const recorded = await history.observe(snapshot());
	at = 200;
	await history.observe(snapshot());
	vi.spyOn(backing, "set").mockRejectedValueOnce(new Error("ENOSPC: no space left on device"));
	at = 300;
	const current = { ...snapshot(), health: "Degraded" as const, sync: "OutOfSync" as const, retryAt: 1000 };
	const failed = await history.observe(current);
	expect(failed).toMatchObject({ health: "Degraded", sync: "OutOfSync", retryAt: 1000 });
	expect(failed.healthTimeline).toEqual(recorded.healthTimeline);
	expect(failed.resources.at(0)?.healthTimeline).toEqual(recorded.resources.at(0)?.healthTimeline);
	expect(current.healthTimeline).toBeUndefined();
	at = 400;
	const recovered = await history.observe(current);
	expect(recovered.healthTimeline?.periods).toEqual([
		{ start: 100, end: 100, health: "Healthy" },
		{ start: 400, end: 400, health: "Degraded" },
	]);
});

test("an interrupted inspection leaves a gap even when the next observation arrives promptly", async () => {
	let at = 100;
	const backing = new InMemoryKeyValueStore<unknown>();
	const store = new HealthHistoryStore(backing);
	const history = new HealthHistoryService(store, () => at);
	await history.observe(snapshot());
	at = 200;
	await history.observe(snapshot());
	await history.interrupt("demo");
	expect((await store.read("demo"))["$service"]?.observedAt).toBe(200);
	at = 300;
	const result = await history.observe(snapshot());
	expect(result.healthTimeline?.periods).toEqual([
		{ start: 100, end: 200, health: "Healthy" },
		{ start: 300, end: 300, health: "Healthy" },
	]);
});

test("a gap over 90 seconds immediately persists both prior continuous coverage and the new sample", async () => {
	const store = new HealthHistoryStore(new InMemoryKeyValueStore<unknown>());
	let at = 0;
	const history = new HealthHistoryService(store, () => at);
	await history.observe(snapshot());
	at = 30_000;
	await history.observe(snapshot());
	at = 120_001;
	await history.observe(snapshot());
	expect((await store.read("demo"))["$service"]).toEqual({
		observedAt: at,
		periods: [
			{ start: 0, end: 30_000, health: "Healthy" },
			{ start: at, end: at, health: "Healthy" },
		],
	});
});

test("discarding a removed service rereads storage when the ID is re-added", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	let at = 100;
	const history = new HealthHistoryService(new HealthHistoryStore(backing), () => at);
	await history.observe(snapshot());
	at = 200;
	await history.observe(snapshot());
	history.forget("demo");
	await backing.delete("demo.health");
	at = 300;
	expect((await history.observe(snapshot())).healthTimeline).toEqual({
		observedAt: 300,
		periods: [{ start: 300, end: 300, health: "Healthy" }],
	});
});

test("an in-flight read for a removed service cannot recreate its checkpoint", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	const set = vi.spyOn(backing, "set");
	let finishRead = () => {};
	const reading = new Promise<void>((resolve) => {
		finishRead = resolve;
	});
	const get = vi.spyOn(backing, "get").mockImplementationOnce(async () => {
		await reading;
		return {};
	});
	const history = new HealthHistoryService(new HealthHistoryStore(backing), () => 100);
	const removed = history.observe(snapshot());
	await Promise.resolve();
	expect(get).toHaveBeenCalledTimes(1);
	history.forget("demo");
	const readded = history.observe(snapshot());
	finishRead();
	expect((await removed).healthTimeline).toBeUndefined();
	expect((await readded).healthTimeline?.observedAt).toBe(100);
	expect(set).toHaveBeenCalledTimes(1);
});

test("live and persisted histories retain at most 24 hours and 2000 periods", async () => {
	const store = new HealthHistoryStore(new InMemoryKeyValueStore<unknown>());
	let at = 0;
	const history = new HealthHistoryService(store, () => at);
	for (; at < 2005; at++) await history.observe({ ...snapshot(), health: at % 2 ? "Healthy" : "Degraded" });
	expect((await store.read("demo"))["$service"]?.periods).toHaveLength(2000);
	at = 86_500_000;
	expect((await history.observe(snapshot())).healthTimeline?.periods).toHaveLength(1);
});
