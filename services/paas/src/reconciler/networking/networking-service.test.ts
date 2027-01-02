import { expect, test, vi } from "vitest";

import type { IEnvoyService } from "../../envoy/envoy-service.ts";
import { PlatformAdmission } from "../../ingress/platform-admission.ts";
import type { PlatformAuthority } from "../../ingress/types.ts";
import { InMemoryKeyValueStore } from "../../store/in-memory-store.ts";
import { EndpointsStore } from "./endpoints-store.ts";
import { NetworkingError, NetworkingService } from "./networking-service.ts";
import type { Endpoint } from "./types.ts";

const old: Endpoint = {
	address: "10.0.0.1",
	port: 8080,
	healthcheckPath: "/ready",
	network: "internet" as const,
	auth: false,
};
const replacement: Endpoint = { ...old, address: "10.0.0.2" };

test("hands off acceptance before source revocation and retries failed publication with admission closed", async () => {
	const { endpoints, envoy } = fixture();
	const admission = new PlatformAdmission();
	const publicHost = { network: "internet", authority: "example.test", origin: "https://example.test" } as const;
	const privateHost = {
		network: "tailscale",
		authority: "example.test:8443",
		origin: "https://example.test:8443",
	} as const;
	let management: PlatformAuthority = publicHost;
	const service = new NetworkingService(endpoints, envoy, undefined, { admission, select: () => ({ management }) });
	envoy.waitForDrain = async () => {};
	await service.setGatewayAddress("172.27.0.2", async () => true);
	const handoff = Promise.withResolvers<void>();
	const close = vi.fn();
	admission.retain(publicHost, close);
	const publish = vi
		.fn<IEnvoyService["configureRoutes"]>()
		.mockRejectedValueOnce(new Error("LDS failed"))
		.mockResolvedValue(undefined);
	envoy.configureRoutes = publish;
	await service.applyManagementCutover(
		"tailscale",
		async () => {
			management = privateHost;
		},
		() => handoff.promise,
	);
	expect(admission.current().management).toBe(publicHost);
	expect(close).not.toHaveBeenCalled();
	expect(publish).not.toHaveBeenCalled();
	handoff.resolve();
	await service.verifyRoutes();
	expect(publish.mock.calls[0]?.[4]?.management).toBeUndefined();
	expect(close).toHaveBeenCalledOnce();
	expect(admission.current().management).toBe(privateHost);
	expect(service.isPlatformCutoverPending()).toBe(false);
});

test("revokes superseded connections before withdrawal and retries failed drain with admission closed", async () => {
	const { endpoints, envoy } = fixture();
	const admission = new PlatformAdmission();
	const internet: PlatformAuthority = {
		network: "internet",
		authority: "auth.example.test",
		origin: "https://auth.example.test",
	};
	const tailscale: PlatformAuthority = {
		network: "tailscale",
		authority: "auth.example.test:8443",
		origin: "https://auth.example.test:8443",
	};
	const service = new NetworkingService(endpoints, envoy, undefined, {
		admission,
		select: (routes) => ({ auth: routes["demo"]?.auth ? internet : tailscale }),
	});
	envoy.waitForDrain = vi.fn(async () => {});
	await service.routeTo("demo", { ...old, auth: true });
	const previous = service.getConfirmedDnsRoutes()!;
	const terminate = vi.fn();
	admission.retain(admission.match("internet", internet.authority)!, terminate);
	await service.setGatewayAddress("172.27.0.2", async () => true);
	expect(admission.match("tailscale", internet.authority)).toBeUndefined();
	envoy.configureRoutes = async (_routes, _verify, _address, _ready, platform) => {
		expect(admission.current().auth).toBeUndefined();
		expect(terminate).toHaveBeenCalledOnce();
		expect(platform?.auth?.network).not.toBe("internet");
	};
	envoy.waitForDrain = vi.fn().mockRejectedValueOnce(new Error("Missing drain gauges"));
	await expect(service.routeTo("demo", old)).rejects.toThrow(NetworkingError);
	expect(admission.current().auth).toBeUndefined();
	expect(previous.isCurrent()).toBe(false);
	expect(service.getConfirmedDnsRoutes()).toBeUndefined();
	await service.verifyRoutes();
	expect(admission.match("tailscale", tailscale.authority)).toEqual(tailscale);
	expect(service.getConfirmedDnsRoutes()?.platform?.auth).toEqual(tailscale);
});

test("preserves the confirmed DNS generation across unchanged gateway readiness checks", async () => {
	const { service } = fixture();
	await service.setGatewayAddress("172.27.0.2", async () => true);
	const snapshot = service.getConfirmedDnsRoutes()!;
	expect(snapshot.isCurrent()).toBe(true);
	await service.setGatewayAddress("172.27.0.2", async () => true);
	expect(snapshot.isCurrent()).toBe(true);
	await service.setGatewayAddress("172.27.0.2", async () => false);
	expect(snapshot.isCurrent()).toBe(false);
});

test("keeps a verified management probe admitted during a workload route refresh", async () => {
	const { endpoints, envoy } = fixture();
	const admission = new PlatformAdmission();
	const management = { network: "internet", origin: "https://example.test", authority: "example.test" } as const;
	const probe = {
		network: "tailscale",
		origin: "https://paas-tailnet-probe.example.test",
		authority: "paas-tailnet-probe.example.test",
	} as const;
	const service = new NetworkingService(endpoints, envoy, undefined, {
		admission,
		select: () => ({ management: { ...management }, probe: { ...probe } }),
	});
	envoy.waitForDrain = async () => {};
	await service.setGatewayAddress("172.27.0.2", async () => true);
	const admitted = admission.current().probe;
	expect(admitted).toEqual(probe);
	const observations: (PlatformAuthority | undefined)[] = [];
	envoy.configureRoutes = async () => {
		observations.push(admission.current().probe);
	};
	await service.verifyRoutes();
	expect(observations[0]).toBe(admitted);
	expect(admission.current().probe).toBe(admitted);
	envoy.configureRoutes = async () => {
		throw new Error("xDS failed");
	};
	await expect(service.verifyRoutes()).rejects.toThrow(NetworkingError);
	expect(admission.current().probe).toBeUndefined();
});

test("losing the alternate probe revokes it without draining Internet management", async () => {
	const { endpoints, envoy } = fixture();
	const admission = new PlatformAdmission();
	const management = { network: "internet", origin: "https://example.test", authority: "example.test" } as const;
	const probe = {
		network: "tailscale",
		origin: "https://probe.example.test:8443",
		authority: "probe.example.test:8443",
	} as const;
	const service = new NetworkingService(endpoints, envoy, undefined, {
		admission,
		select: () => ({ management, probe }),
	});
	const drain = vi.fn(async () => {});
	envoy.waitForDrain = drain;
	await service.setGatewayAddress("172.27.0.2", async () => true);
	expect(admission.current().probe).toBe(probe);
	drain.mockClear();
	await service.setGatewayAddress(undefined);
	expect(drain).not.toHaveBeenCalled();
	expect(admission.current().probe).toBeUndefined();
	expect(admission.current().management).toBe(management);
	expect(service.isPlatformCutoverPending()).toBe(false);
});

test("rejects an apply if current forwarding fails its live recheck", async () => {
	const { service } = fixture();
	const probe = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
	await service.setGatewayAddress("172.27.0.2", probe);
	const save = vi.fn();
	const handoff = vi.fn();
	await expect(service.applyManagementCutover("tailscale", save, handoff)).rejects.toThrow("Ingress cutover");
	expect(save).not.toHaveBeenCalled();
	expect(handoff).not.toHaveBeenCalled();
});

test("keeps tailnet platform admission closed when forwarding is lost during replacement publication", async () => {
	const { endpoints, envoy } = fixture();
	const admission = new PlatformAdmission();
	const management: PlatformAuthority = {
		network: "tailscale",
		authority: "example.test:8443",
		origin: "https://example.test:8443",
	};
	const service = new NetworkingService(endpoints, envoy, undefined, {
		admission,
		select: () => ({ management }),
	});
	const active = vi.fn(async () => {});
	envoy.configureRoutes = active;
	envoy.waitForDrain = async () => {};
	await service.verifyRoutes();
	const probe = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
	await expect(service.setGatewayAddress("172.27.0.2", probe)).rejects.toThrow("cutover");
	expect(admission.current().management).toBeUndefined();
	expect(service.getConfirmedDnsRoutes()).toBeUndefined();
	expect(active).toHaveBeenLastCalledWith({}, true, "172.27.0.2", false, {});
	await service.setGatewayAddress("172.27.0.2", async () => true);
	expect(admission.match("tailscale", management.authority)).toEqual(management);
	const close = vi.fn();
	admission.retain(management, close);
	active.mockRejectedValueOnce(new Error("LDS revision rejected"));
	await expect(service.verifyRoutes()).rejects.toThrow(NetworkingError);
	expect(close).toHaveBeenCalledOnce();
	expect(admission.current().management).toBeUndefined();
	await service.verifyRoutes();
	expect(admission.match("tailscale", management.authority)).toEqual(management);
});

test("gateway bind changes and ordinary routes publish the same serialized snapshot", async () => {
	const f = fixture();
	const published: [Record<string, Endpoint>, string | undefined][] = [];
	f.envoy.configureRoutes = async (routes, _verify, address) => {
		published.push([routes, address]);
	};
	await Promise.all([
		f.service.routeTo("demo", old),
		f.service.setGatewayAddress("172.27.0.2", async () => true),
		f.service.routeTo("demo", replacement),
		f.service.setGatewayAddress("172.27.0.8", async () => true),
		f.service.setGatewayAddress(undefined),
	]);
	expect(published).toEqual([
		[{ demo: old }, undefined],
		[{ demo: old }, "172.27.0.2"],
		[{ demo: old }, "172.27.0.2"],
		[{ demo: replacement }, "172.27.0.2"],
		[{ demo: replacement }, "172.27.0.8"],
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
			waitForDrain: async () => {
				throw new Error("Workload cutovers must not drain shared listeners");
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
		expect(trace).toEqual(["connections", "CDS", "LDS"]);
		await service.routeTo("moved.demo", { ...old, network: "tailscale", primary: true });
		expect((await endpoints.getAll())["moved.demo"]).toMatchObject({ network: "tailscale", primary: true });
	},
);
