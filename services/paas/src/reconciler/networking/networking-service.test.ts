import { expect, test, vi } from "vitest";

import type { IEnvoyService } from "../../envoy/envoy-service.ts";
import { PlatformAdmission } from "../../ingress/platform-admission.ts";
import { selectPlatformIngress } from "../../ingress/platform-ingress.ts";
import { InMemoryKeyValueStore } from "../../store/in-memory-store.ts";
import { testConfig } from "../../util/test/config.ts";
import { EndpointsStore } from "./endpoints-store.ts";
import { NetworkingError, NetworkingService } from "./networking-service.ts";
import { routeBinding } from "./route-binding.ts";
import type { Endpoint } from "./types.ts";

const old: Endpoint = {
	address: "10.0.0.1",
	port: 8080,
	healthcheckPath: "/ready",
	network: "internet" as const,
	auth: false,
	primary: false,
};
const replacement: Endpoint = { ...old, address: "10.0.0.2" };

const platformFixture = () => {
	const { endpoints, envoy } = fixture();
	const admission = new PlatformAdmission();
	const config = testConfig({ services: { demo: { remote: "local", descriptorPath: "/demo.yaml" } } });
	const service = new NetworkingService(endpoints, envoy, undefined, {
		admission,
		select: (routes) => selectPlatformIngress(config, routes),
	});
	return { service, envoy, admission };
};

test("admits public auth only after publication and closes it before xDS withdrawal", async () => {
	const { service, envoy, admission } = platformFixture();
	const configure = vi.fn<IEnvoyService["configureRoutes"]>();
	envoy.configureRoutes = configure;
	await service.setGatewayAddress("172.27.0.2", async () => true);
	const initial = admission.current();
	expect(initial.management?.authority).toBe("paas.internal.example.test");
	expect(initial.internalAuth?.authority).toBe("auth.internal.example.test");
	expect(initial.publicAuth).toBeUndefined();

	const started = Promise.withResolvers<void>();
	const added = Promise.withResolvers<void>();
	configure.mockImplementationOnce(async () => {
		started.resolve();
		await added.promise;
	});
	const add = service.routeTo("app.demo", { ...old, auth: true });
	await started.promise;
	expect(admission.current().publicAuth).toBeUndefined();
	expect(service.getLoginRoutes()).toEqual({});
	added.resolve();
	await add;
	const publicAuth = admission.current().publicAuth!;
	expect(publicAuth.authority).toBe("auth.public.example.test");
	expect(service.getLoginRoutes()["app.demo"]?.auth).toBe(true);
	expect(admission.current().management).toBe(initial.management);
	expect(admission.current().internalAuth).toBe(initial.internalAuth);

	const disconnected = vi.fn();
	admission.retain(publicAuth, disconnected);
	configure.mockImplementationOnce(async () => {
		expect(admission.current().publicAuth).toBeUndefined();
		expect(disconnected).toHaveBeenCalledOnce();
		expect(service.getLoginRoutes()).toEqual({});
		throw new Error("xDS withdrawal failed");
	});
	await expect(service.routeTo("app.demo", old)).rejects.toThrow(NetworkingError);
	expect(admission.current().publicAuth).toBeUndefined();
	expect(admission.current().management).toBe(initial.management);
	await service.verifyRoutes();
	expect(service.getLoginRoutes()["app.demo"]?.auth).toBe(false);
});

test("keeps public auth admitted when gateway forwarding is lost and reconfirmed", async () => {
	const { service, admission } = platformFixture();
	await service.routeTo("app.demo", { ...old, auth: true });
	const publicAuth = admission.current().publicAuth;
	await service.setGatewayAddress("172.27.0.2", async () => true);
	const management = admission.current().management!;
	const disconnected = vi.fn();
	admission.retain(management, disconnected);
	const before = service.getConfirmedDnsRoutes()!;
	await service.setGatewayAddress("172.27.0.2", async () => true);
	expect(before.isCurrent()).toBe(true);
	expect(admission.current().management).toBe(management);
	await service.setGatewayAddress("172.27.0.2", async () => false);
	expect(before.isCurrent()).toBe(false);
	expect(admission.current().management).toBeUndefined();
	expect(admission.current().internalAuth).toBeUndefined();
	expect(admission.current().publicAuth).toBe(publicAuth);
	expect(disconnected).toHaveBeenCalledOnce();
});

test("tailnet checks scope reads to a ready gateway and require confirmation of the bound route and alias", async () => {
	const { endpoints, service, envoy } = fixture();
	const inventory = vi.spyOn(endpoints, "getAll");
	const lookup = vi.spyOn(endpoints, "getBoundEndpoint");
	const tailnet: Endpoint = { ...old, network: "tailscale", primary: false };
	const binding = routeBinding("app.demo", tailnet);
	const canonical = () => service.getBoundTailnetEndpoint("app.demo", binding);
	const alias = () => service.getBoundTailnetEndpoint("demo", binding);
	await service.routeTo("app.demo", tailnet);
	expect(await canonical()).toBeUndefined();
	expect(lookup).not.toHaveBeenCalled();
	await service.setGatewayAddress("172.27.0.2", async () => true);
	inventory.mockClear();
	expect(await canonical()).toEqual(["app.demo", tailnet]);
	expect(lookup).toHaveBeenLastCalledWith("app.demo", binding, "tailscale");
	expect(await alias()).toBeUndefined();
	expect(inventory).not.toHaveBeenCalled();

	const primary = { ...tailnet, primary: true };
	const hold = Promise.withResolvers<void>();
	const publishing = Promise.withResolvers<void>();
	vi.spyOn(envoy, "configureRoutes").mockImplementationOnce(() => {
		publishing.resolve();
		return hold.promise;
	});
	const transfer = service.routeTo("app.demo", primary);
	await publishing.promise;
	expect(await alias()).toBeUndefined();
	expect(await canonical()).toEqual(["app.demo", tailnet]);
	hold.resolve();
	await transfer;
	expect(await alias()).toEqual(["app.demo", primary]);
	await endpoints.set("app.demo", { ...primary, auth: true });
	expect(await canonical()).toBeUndefined();
	expect(
		await service.getBoundTailnetEndpoint("demo", routeBinding("app.demo", { ...primary, auth: true })),
	).toBeUndefined();
	await service.setGatewayAddress("172.27.0.2", async () => false);
	lookup.mockClear();
	expect(await alias()).toBeUndefined();
	expect(lookup).not.toHaveBeenCalled();
});

test("gateway bind changes and ordinary routes publish the same serialized snapshot", async () => {
	const f = fixture();
	const published: [Record<string, Endpoint>, string | undefined][] = [];
	f.envoy.configureRoutes = async (routes, _verify, address) => {
		published.push([routes, address]);
	};
	await Promise.all([
		f.service.routeTo("app.demo", old),
		f.service.setGatewayAddress("172.27.0.2", async () => true),
		f.service.routeTo("app.demo", replacement),
		f.service.setGatewayAddress("172.27.0.8", async () => true),
		f.service.setGatewayAddress(undefined),
	]);
	expect(published).toEqual([
		[{ "app.demo": old }, undefined],
		[{ "app.demo": old }, "172.27.0.2"],
		[{ "app.demo": old }, "172.27.0.2"],
		[{ "app.demo": replacement }, "172.27.0.2"],
		[{ "app.demo": replacement }, "172.27.0.8"],
		[{ "app.demo": replacement }, "172.27.0.8"],
		[{ "app.demo": replacement }, undefined],
	]);
});

test("cleanup removes resource routes for removed services and republishes the retained snapshot", async () => {
	const f = fixture();
	await f.service.routeTo("app.gone", old);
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
	await f.service.routeTo("app.other", old);
	await f.service.routeTo("app.demo", old);
	await f.service.routeTo("app.demo", replacement);
	await f.service.withdraw("demo");
	expect(f.snapshots.at(-2)).toEqual({ "app.other": old, "app.demo": replacement });
	expect(f.snapshots.at(-1)).toEqual({ "app.other": old });
	expect(await f.endpoints.getAll()).toEqual({ "app.other": old });
});

test("resource routes coexist, transfer the primary alias and withdraw independently", async () => {
	const f = fixture();
	await f.service.routeTo("admin.demo", { ...replacement, primary: false });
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
	const first = f.service.routeTo("app.demo", old).then(() => {
		resolved = true;
	});
	await publishing;
	const second = f.service.routeTo("app.other", replacement);
	expect(resolved).toBe(false);
	expect(f.snapshots).toHaveLength(1);
	release();
	await Promise.all([first, second]);
	expect(f.snapshots.at(-1)).toEqual({ "app.demo": old, "app.other": replacement });
});

test("preserves desired endpoints after uncertain publication and retries after failure", async () => {
	const f = fixture();
	const cause = new Error("sensitive infrastructure detail");
	f.envoy.configureRoutes = async () => {
		throw cause;
	};
	await expect(f.service.routeTo("app.demo", replacement)).rejects.toMatchObject({ cause });
	expect(await f.endpoints.getAll()).toEqual({ "app.demo": replacement });
	f.envoy.configureRoutes = async (routes) => {
		f.snapshots.push(routes);
	};
	await f.service.routeTo("app.demo", replacement);
	expect(f.snapshots).toEqual([{ "app.demo": replacement }]);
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
	await expect(f.service.routeTo("app.demo", old)).rejects.toThrow(NetworkingError);
	expect(f.snapshots).toEqual([]);
});

test("endpoint snapshots and supplied objects cannot mutate stored state", async () => {
	const f = fixture();
	const endpoint = { ...old };
	const publication = f.service.routeTo("app.demo", endpoint);
	endpoint.address = "changed";
	await publication;
	const snapshot = await f.endpoints.getAll();
	const stored = snapshot["app.demo"];
	if (stored) stored.address = "changed";
	expect(await f.endpoints.getAll()).toEqual({ "app.demo": old });
});

test("audit restores externally changed persisted endpoints and forces discovery verification", async () => {
	const f = fixture();
	await f.service.routeTo("app.demo", old);
	await f.endpoints.set("app.demo", replacement);
	await f.endpoints.set("new.other", replacement);
	let verified = false;
	f.envoy.configureRoutes = async (_routes, verify) => {
		verified = verify === true;
	};
	await f.service.verifyRoutes({ "app.demo": old });
	expect(await f.endpoints.getAll()).toEqual({ "app.demo": old });
	expect(verified).toBe(true);
});

test.each(["persistence", "connections", "CDS", "LDS"] as const)(
	"retries the cutover after %s failure",
	async (failure) => {
		const values = new InMemoryKeyValueStore<unknown>();
		const store = () => new EndpointsStore(values, async () => ["demo"]);
		const endpoints = store();
		const trace: string[] = [];
		let inject = false;
		const fail = (step: string) => {
			trace.push(step);
			if (inject && step === failure) throw new Error("Injected cutover failure");
		};
		const envoy: IEnvoyService = {
			bootstrap: async () => {},
			configureRoutes: async (routes) => {
				expect(routes["old.demo"]?.primary).toBe(false);
				expect(routes["moved.demo"]?.network).not.toBe("internet");
				fail("CDS");
				fail("LDS");
			},
			revokeInternetRoutes: async (ids) => {
				expect(ids).toEqual(["moved.demo", "demo"]);
				fail("connections");
			},
		};
		const service = new NetworkingService(endpoints, envoy);
		await endpoints.set("old.demo", { ...old, primary: true });
		await endpoints.set("moved.demo", old);
		const savedSet = values.set.bind(values);
		vi.spyOn(values, "set").mockImplementation(async (key, value) => {
			if (inject && failure === "persistence") fail("persistence");
			await savedSet(key, value);
		});
		inject = true;
		await expect(service.prepareIngress("demo", ["moved"], true)).rejects.toThrow("Ingress cutover is pending");
		expect(await endpoints.getAll()).toEqual({ "old.demo": { ...old, primary: false } });
		if (failure === "persistence") {
			expect(trace).toEqual(["persistence"]);
		} else {
			const restarted = store();
			expect(await restarted.pendingCutovers()).toEqual([{ service: "demo", routeIds: ["moved.demo", "demo"] }]);
			await expect(
				restarted.set("moved.demo", { ...old, primary: true, network: "tailscale" }),
			).rejects.toThrow();
			inject = false;
			await new NetworkingService(restarted, envoy).verifyRoutes({ "moved.demo": old });
			expect(await restarted.pendingCutovers()).toEqual([]);
			expect(await restarted.getAll()).toEqual({ "old.demo": { ...old, primary: false } });
		}
		inject = false;
		trace.length = 0;
		await service.prepareIngress("demo", ["moved"], true);
		expect(trace).toEqual(failure === "persistence" ? ["connections", "CDS", "LDS"] : []);
		await service.routeTo("moved.demo", { ...old, network: "tailscale", primary: true });
		expect((await endpoints.getAll())["moved.demo"]).toMatchObject({ network: "tailscale", primary: true });
	},
);
