import { expect, test, vi } from "vitest";

import { InMemoryKeyValueStore } from "../../store/in-memory-store.ts";
import { ReconciliationStore } from "../reconciliation-store.ts";
import { EndpointsStore } from "./endpoints-store.ts";
import { routeBinding } from "./route-binding.ts";

const endpoint = { address: "10.0.0.2", port: 80, network: "internet" as const, auth: false, primary: false };

test("a bound resource or alias reads only its owner's pause and route state", async () => {
	const values = new InMemoryKeyValueStore<unknown>();
	const read = vi.spyOn(values, "get");
	const list = vi.fn(async () => ["demo", "other"]);
	const state = new ReconciliationStore(values);
	const store = new EndpointsStore(values, list, state);
	const primary = { ...endpoint, primary: true };
	const binding = routeBinding("web.demo", primary);
	await store.set("web.demo", primary);
	await values.set("other.state", null);
	await values.set("other.routes", null);
	read.mockClear();
	for (const host of ["web.demo", "demo"]) {
		expect(await store.getBoundEndpoint(host, binding, "internet")).toEqual(["web.demo", primary]);
	}
	expect(read.mock.calls).toEqual([["demo.state"], ["demo.routes"], ["demo.state"], ["demo.routes"]]);
	expect(list).not.toHaveBeenCalled();
	read.mockClear();
	for (const [host, header] of [
		["other", binding],
		["web.demo", "web.aa.demo;v2"],
		["../demo", binding],
	] as const)
		expect(await store.getBoundEndpoint(host, header, "internet")).toBeUndefined();
	expect(read).not.toHaveBeenCalled();
	await expect(store.getAll()).rejects.toThrow("Cannot read reconciliation data");
	await values.set("demo.state", null);
	await expect(store.getBoundEndpoint("demo", binding, "internet")).rejects.toThrow(
		"Cannot read reconciliation data",
	);
	await values.set("demo.state", { phase: "ready", paused: true });
	await values.set("demo.routes", null);
	read.mockClear();
	expect(await store.getBoundEndpoint("demo", binding, "internet")).toBeUndefined();
	expect(read.mock.calls).toEqual([["demo.state"]]);
	await values.set("demo.state", { phase: "ready", paused: false });
	await expect(store.getBoundEndpoint("demo", binding, "internet")).rejects.toThrow(
		"Cannot read reconciliation data",
	);
});

test("scoped reads enforce pending cutover before persistence succeeds and after restart", async () => {
	const values = new InMemoryKeyValueStore<unknown>();
	const list = vi.fn(async () => ["demo"]);
	const store = new EndpointsStore(values, list);
	await store.set("main.demo", { ...endpoint, primary: true });
	await store.set("moving.demo", endpoint);
	const main = routeBinding("main.demo", endpoint);
	const moving = routeBinding("moving.demo", endpoint);
	const assertWithdrawal = async (reader: EndpointsStore) => {
		expect(await reader.getBoundEndpoint("moving.demo", moving, "internet")).toBeUndefined();
		expect(await reader.getBoundEndpoint("demo", main, "internet")).toBeUndefined();
		expect(await reader.getBoundEndpoint("main.demo", main, "internet")).toEqual(["main.demo", endpoint]);
	};
	vi.spyOn(values, "set").mockRejectedValueOnce(new Error("storage failure"));
	await expect(store.beginCutover("demo", ["moving"], true)).rejects.toThrow("Cannot write reconciliation data");
	await assertWithdrawal(store);
	await store.beginCutover("demo", ["moving"], true);
	await assertWithdrawal(new EndpointsStore(values, list));
	expect(list).not.toHaveBeenCalled();
});
test("paused routes are hidden from every reader across restart, and service withdrawal removes all routes", async () => {
	const values = new InMemoryKeyValueStore<unknown>();
	const state = new ReconciliationStore(values);
	const services = async () => ["demo", "other"];
	const store = new EndpointsStore(values, services, state);
	await store.set("web.demo", endpoint);
	await store.set("site.demo", { ...endpoint, static: true, primary: true });
	await store.set("web.other", endpoint);
	await state.write("demo", { phase: "ready", paused: true });
	expect(await new EndpointsStore(values, services, state).getAll()).toEqual({ "web.other": endpoint });
	await store.set("demo", undefined);
	await state.write("demo", { phase: "ready", paused: false });
	expect(await store.getAll()).toEqual({ "web.other": endpoint });
	expect(await values.get("demo.routes")).toEqual({ routes: {} });
});
test("writes only the affected service and restores a complete snapshot including removed services", async () => {
	const values = new InMemoryKeyValueStore<unknown>();
	const services = async () => ["demo", "gone"];
	const store = new EndpointsStore(values, services);
	await store.set("web.demo", endpoint);
	await store.set("web.gone", endpoint);
	expect(await values.get("demo.routes")).toEqual({ routes: { "web.demo": endpoint } });
	expect(await values.get("gone.routes")).toEqual({ routes: { "web.gone": endpoint } });
	expect(await values.get("routes")).toBeUndefined();
	expect(await new EndpointsStore(values, services).getAll()).toEqual({ "web.demo": endpoint, "web.gone": endpoint });
	await store.set("web.demo", undefined);
	expect(await store.getAll()).toEqual({ "web.gone": endpoint });
});
test("rejects routes belonging to another service and unreadable files instead of publishing partial state", async () => {
	const values = new InMemoryKeyValueStore<unknown>();
	const store = new EndpointsStore(values, async () => ["demo", "other"]);
	await values.set("demo.routes", { routes: { "web.other": endpoint } });
	await expect(store.getAll()).rejects.toThrow("Cannot read reconciliation data");
	await values.set("demo.routes", { routes: {} });
	await values.set("other.routes", null);
	await expect(store.getAll()).rejects.toThrow("Cannot read reconciliation data");
	const failure = new Error("unreadable route file");
	const unreadable = new EndpointsStore(
		{
			get: async (key) => {
				if (key === "other.routes") throw failure;
				return { routes: { "web.demo": endpoint } };
			},
			set: async () => {},
			update: async () => {},
			delete: async () => {},
		},
		async () => ["demo", "other"],
	);
	await expect(unreadable.getAll()).rejects.toMatchObject({ cause: failure });
});

test.each([
	{ address: "10.0.0.2", port: 80, public: true },
	{ ...endpoint, network: undefined },
	{ ...endpoint, network: "local" },
	{ ...endpoint, auth: undefined },
	{ ...endpoint, auth: "false" },
	{ ...endpoint, primary: undefined },
])("rejects a snapshot with invalid or obsolete policy %j", async (invalid) => {
	const values = new InMemoryKeyValueStore<unknown>();
	await values.set("demo.routes", { routes: { "web.demo": invalid } });
	await expect(new EndpointsStore(values, async () => ["demo"]).getAll()).rejects.toThrow("Cannot read");
});

test("persists a policy-only change and skips the next identical write", async () => {
	const values = new InMemoryKeyValueStore<unknown>();
	const set = vi.spyOn(values, "set");
	const store = new EndpointsStore(values, async () => ["demo"]);
	await store.set("web.demo", endpoint);
	const changed = { ...endpoint, network: "tailscale" as const, auth: true };
	await store.set("web.demo", changed);
	await store.set("web.demo", changed);
	expect(set).toHaveBeenCalledTimes(2);
	expect(await new EndpointsStore(values, async () => ["demo"]).getAll()).toEqual({ "web.demo": changed });
});
