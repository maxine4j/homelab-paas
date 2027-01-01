import { expect, test } from "vitest";

import type { IEnvoyService } from "../../envoy/envoy-service.ts";
import { InMemoryKeyValueStore } from "../../store/in-memory-store.ts";
import { EndpointsStore } from "./endpoints-store.ts";
import { NetworkingError, NetworkingService } from "./networking-service.ts";
import type { Endpoint } from "./types.ts";

const old: Endpoint = { address: "10.0.0.1", port: 8080, healthcheckPath: "/ready", public: true };
const replacement: Endpoint = { ...old, address: "10.0.0.2" };

test("gateway bind changes and ordinary routes publish the same serialized snapshot", async () => {
	const f = fixture();
	const published: [Record<string, Endpoint>, string | undefined][] = [];
	f.envoy.configureRoutes = async (routes, _verify, address) => {
		published.push([routes, address]);
	};
	await Promise.all([
		f.service.routeTo("demo", old),
		f.service.setGatewayAddress("172.27.0.2"),
		f.service.routeTo("demo", replacement),
		f.service.setGatewayAddress("172.27.0.8"),
		f.service.setGatewayAddress(undefined),
	]);
	expect(published).toEqual([
		[{ demo: old }, undefined],
		[{ demo: old }, "172.27.0.2"],
		[{ demo: replacement }, "172.27.0.2"],
		[{ demo: replacement }, "172.27.0.8"],
		[{ demo: replacement }, undefined],
	]);
});

test("cleanup removes legacy and resource routes for removed services and republishes the retained snapshot", async () => {
	const f = fixture();
	await f.service.routeTo("gone", old);
	await f.service.routeTo("site.gone", { ...old, static: true });
	await f.service.routeTo("site.demo", { ...old, static: true });
	expect((await f.service.pruneServices((id) => id === "demo")).routes).toEqual({
		"site.demo": { ...old, static: true },
	});
	expect(f.snapshots.at(-1)).toEqual({ "site.demo": { ...old, static: true } });
});

function fixture() {
	const snapshots: Record<string, Endpoint>[] = [];
	const endpoints = new EndpointsStore(new InMemoryKeyValueStore<unknown>(), async () => ["demo", "other", "gone"]);
	const envoy: IEnvoyService = {
		async bootstrap() {},
		async configureRoutes(routes) {
			snapshots.push(routes);
		},
	};
	return { endpoints, envoy, snapshots, service: new NetworkingService(endpoints, envoy) };
}

test("switches containers and withdraws a service while preserving other services", async () => {
	const f = fixture();
	await f.service.routeTo("other", old);
	await f.service.routeTo("demo", old);
	await f.service.routeTo("demo", replacement);
	await f.service.withdraw("demo");
	expect(f.snapshots.at(-2)).toEqual({ other: old, demo: replacement });
	expect(f.snapshots.at(-1)).toEqual({ other: old });
	expect(await f.endpoints.getAll()).toEqual({ other: old });
});

test("resource routes coexist, migrate legacy primary routes and withdraw independently", async () => {
	const f = fixture();
	await f.service.routeTo("demo", old);
	await f.service.routeTo("admin.demo", { ...replacement, primary: false });
	expect(await f.endpoints.getAll()).toHaveProperty("demo");
	await f.service.routeTo("app.demo", { ...old, primary: true });
	expect(await f.endpoints.getAll()).toEqual({
		"app.demo": { ...old, primary: true },
		"admin.demo": { ...replacement, primary: false },
	});
	await f.service.routeTo("admin.demo", { ...replacement, primary: true });
	expect((await f.endpoints.getAll())["app.demo"]?.primary).toBe(false);
	await f.service.withdraw("admin.demo");
	expect(await f.endpoints.getAll()).toEqual({ "app.demo": { ...old, primary: false } });
});

test("recreate withdrawal removes an unowned legacy alias even when its old web becomes secondary", async () => {
	const f = fixture();
	await f.service.routeTo("demo", old);
	await f.service.routeTo("admin.demo", { ...replacement, primary: false });
	await f.service.withdraw("admin.demo");
	expect(await f.endpoints.getAll()).toEqual({});
	expect(f.snapshots.at(-1)).toEqual({});
	await f.service.routeTo("app.demo", { ...old, primary: true });
	await f.service.routeTo("admin.demo", { ...replacement, primary: false });
	await f.service.withdraw("admin.demo");
	expect(await f.endpoints.getAll()).toEqual({ "app.demo": { ...old, primary: true } });
});

test("does not resolve or publish a concurrent snapshot before acceptance", async () => {
	const f = fixture();
	let release: () => void = () => {};
	const accepted = new Promise<void>((resolve) => {
		release = resolve;
	});
	let entered: () => void = () => {};
	const publishing = new Promise<void>((resolve) => {
		entered = resolve;
	});
	f.envoy.configureRoutes = async (routes) => {
		f.snapshots.push(routes);
		if (f.snapshots.length === 1) {
			entered();
			await accepted;
		}
	};
	let resolved = false;
	const first = f.service.routeTo("demo", old).then(() => {
		resolved = true;
	});
	await publishing;
	const second = f.service.routeTo("other", replacement);
	expect(resolved).toBe(false);
	expect(f.snapshots).toHaveLength(1);
	release();
	await Promise.all([first, second]);
	expect(f.snapshots.at(-1)).toEqual({ demo: old, other: replacement });
});

test("preserves desired endpoints after uncertain publication and retries after failure", async () => {
	const f = fixture();
	const cause = new Error("sensitive infrastructure detail");
	f.envoy.configureRoutes = async () => {
		throw cause;
	};
	await expect(f.service.routeTo("demo", replacement)).rejects.toMatchObject({ cause });
	expect(await f.endpoints.getAll()).toEqual({ demo: replacement });
	f.envoy.configureRoutes = async (routes) => {
		f.snapshots.push(routes);
	};
	await f.service.routeTo("demo", replacement);
	expect(f.snapshots).toEqual([{ demo: replacement }]);
});

test("persists all selected withdrawals before Envoy confirms the new snapshot", async () => {
	const f = fixture();
	const other = { ...old, primary: false };
	await f.service.routeTo("app.demo", { ...old, primary: true });
	await f.service.routeTo("site.demo", { ...old, static: true, primary: false });
	await f.service.routeTo("other.demo", other);
	const removal = Promise.withResolvers<void>();
	const publishing = Promise.withResolvers<Record<string, Endpoint>>();
	f.envoy.configureRoutes = (routes) => {
		publishing.resolve(routes);
		return removal.promise;
	};
	const pending = f.service.withdrawIngress("demo", ["app", "site"]);
	expect(await publishing.promise).toEqual({ "other.demo": other });
	expect(await f.endpoints.getAll()).toEqual({ "other.demo": other });
	removal.reject(new Error("Publication failed"));
	await expect(pending).rejects.toThrow(NetworkingError);
	f.envoy.configureRoutes = async (routes) => {
		f.snapshots.push(routes);
	};
	await f.service.withdrawIngress("demo", ["app", "site"]);
	expect(f.snapshots.at(-1)).toEqual({ "other.demo": other });
});

test("store failure prevents publication", async () => {
	const f = fixture();
	f.endpoints.set = async () => {
		throw new Error("storage failed");
	};
	await expect(f.service.routeTo("demo", old)).rejects.toThrow(NetworkingError);
	expect(f.snapshots).toEqual([]);
});

test("endpoint snapshots and supplied objects cannot mutate stored state", async () => {
	const f = fixture();
	const endpoint = { ...old };
	const publication = f.service.routeTo("demo", endpoint);
	endpoint.address = "changed";
	await publication;
	const snapshot = await f.endpoints.getAll();
	const stored = snapshot["demo"];
	if (stored) stored.address = "changed";
	expect(await f.endpoints.getAll()).toEqual({ demo: old });
});

test("audit restores externally changed persisted endpoints and forces discovery verification", async () => {
	const f = fixture();
	await f.service.routeTo("demo", old);
	await f.endpoints.set("demo", replacement);
	await f.endpoints.set("unexpected", replacement);
	let verified = false;
	f.envoy.configureRoutes = async (_routes, verify) => {
		verified = verify === true;
	};
	await f.service.verifyRoutes({ demo: old });
	expect(await f.endpoints.getAll()).toEqual({ demo: old });
	expect(verified).toBe(true);
});
