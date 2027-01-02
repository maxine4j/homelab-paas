import { expect, test, vi } from "vitest";

import { InMemoryKeyValueStore } from "../store/in-memory-store.ts";
import { HealthHistoryStore } from "./health-history-store.ts";
import type { HealthHistory } from "./types.ts";

test("checkpoints complete service and resource timelines without reading storage", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	const get = vi.spyOn(backing, "get");
	const history: HealthHistory = {
		$service: { observedAt: 300_000, periods: [{ start: 100, end: 300_000, health: "Paused" }] },
		app: {
			observedAt: 300_000,
			periods: [
				{ start: 100, end: 200, health: "Healthy" },
				{ start: 300_000, end: 300_000, health: "Paused" },
			],
		},
	};
	await new HealthHistoryStore(backing).write("demo", history);
	expect(get).not.toHaveBeenCalled();
	const restarted = new HealthHistoryStore(backing);
	expect(await restarted.read("demo")).toEqual(history);
	expect(await restarted.read("other")).toEqual({});
});

test("validates bounded timelines and service identity on reads and writes", async () => {
	const backing = new InMemoryKeyValueStore<unknown>();
	const store = new HealthHistoryStore(backing);
	await expect(store.read("../secret")).rejects.toThrow("Invalid health history identity");
	await expect(store.write("../secret", {})).rejects.toThrow("Invalid health history identity");
	const invalid: HealthHistory = {
		service: { observedAt: 1, periods: [{ start: 5, end: 1, health: "Healthy" }] },
	};
	await expect(store.write("demo", invalid)).rejects.toThrow("Cannot record health history");
	await backing.set("demo.health", invalid);
	await expect(store.read("demo")).rejects.toThrow("Cannot read health history");
});
