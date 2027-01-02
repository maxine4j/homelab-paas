import { tmpdir } from "node:os";
import { join } from "node:path";

import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";
import { expect, test, vi } from "vitest";
import { z } from "zod";

import { DigitalOceanIngressDnsClient } from "../../src/ingress/dns/digitalocean-ingress-dns-client.ts";
import { IngressDnsPolicy } from "../../src/ingress/dns/ingress-dns-policy.ts";
import { IngressDnsReconciler } from "../../src/ingress/dns/ingress-dns-reconciler.ts";
import { IngressDnsSnapshotReader } from "../../src/ingress/dns/ingress-dns-snapshot-reader.ts";
import { IngressDnsStore } from "../../src/ingress/dns/ingress-dns-store.ts";
import type { DnsAction } from "../../src/ingress/dns/types.ts";
import { PlatformAdmission } from "../../src/ingress/platform-admission.ts";
import { selectPlatformIngress } from "../../src/ingress/platform-ingress.ts";
import { EndpointsStore } from "../../src/reconciler/networking/endpoints-store.ts";
import { NetworkingService } from "../../src/reconciler/networking/networking-service.ts";
import type { Endpoint } from "../../src/reconciler/networking/types.ts";
import { atomicWriteFile, mkdtemp, readFile, rm, type FileWriter } from "../../src/util/file.ts";
import type { ISleep } from "../../src/util/sleep.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { stringifyYaml } from "../../src/util/yaml.ts";
import { MockHttpServer } from "../util/http-server.ts";

const zone = "example.test";
const fields = z.object({ type: z.string(), data: z.string(), ttl: z.number(), name: z.string() });
type Row = z.infer<typeof fields>;
const web: Endpoint = { address: "127.0.0.1", port: 8080, auth: false, network: "internet", primary: true };
const row = (name: string, type: string, data: string, ttl = 7200): Row => ({ name, type, data, ttl });

const setup = async (initial: Record<number, Row>, initialPublicAddress?: string) => {
	const directory = await mkdtemp(join(tmpdir(), "ingress-dns-"));
	const records = new Map(Object.entries(initial).map(([id, value]) => [Number(id), value]));
	const journal: string[] = [];
	let idSequence = 20;
	let changeReply: (method: string, id: number, record?: Row) => Response | undefined = () => undefined;
	let rejectChange: (method: string, record?: Row) => Response | undefined = () => undefined;
	const server = await new MockHttpServer(({ method, url, headers, body }) => {
		expect(headers.authorization).toBe("Bearer fixture");
		if (method === "GET" && url.pathname === "/v2/domains")
			return Response.json({ domains: [{ name: zone }], meta: { total: 1 } });
		const path = /^\/v2\/domains\/example\.test\/records(?:\/(\d+))?$/.exec(url.pathname);
		if (!path) return undefined;
		if (method === "GET" && !path[1])
			return Response.json({
				domain_records: [...records].map(([id, value]) => ({ id, ...value })),
				meta: { total: records.size },
			});
		const recordId = path[1] ? Number(path[1]) : idSequence;
		const payload = method === "DELETE" ? undefined : fields.parse(JSON.parse(body));
		journal.push(
			`${method} ${zone} ${recordId} ${payload?.name ?? records.get(recordId)?.name} ${payload?.type ?? records.get(recordId)?.type}`,
		);
		const rejection = rejectChange(method, payload);
		if (rejection) return rejection;
		if (method === "POST" && payload) {
			idSequence++;
			records.set(recordId, payload);
		} else if (method === "PUT" && payload && records.has(recordId)) records.set(recordId, payload);
		else if (method === "DELETE" && records.delete(recordId))
			return changeReply(method, recordId) ?? new Response(null, { status: 204 });
		else return undefined;
		return changeReply(method, recordId, payload) ?? Response.json({ domain_record: { id: recordId, ...payload } });
	}).listen();
	const persisted = new Map<string, unknown>();
	const paused = new Set<string>();
	const config = testConfig({
		services: { demo: { remote: "https://example.test/demo", descriptorPath: "paas.yaml" } },
	});
	const tls = config.getTlsConfig()!;
	let enabled = true;
	let publicAddress = initialPublicAddress;
	config.getTlsConfig = () => ({
		...tls,
		dns: { ...tls.dns, reconcileTailscale: enabled, reconcileIngress: initialPublicAddress !== undefined },
	});
	let gatewayEnabled = true;
	let gateway: UiTailscaleStatus = {
		state: "enrolled",
		reason: "ready",
		observedAt: new Date(0).toISOString(),
		addresses: ["100.64.0.8"],
		forwardingReady: true,
	};
	const endpoints = new EndpointsStore(
		{
			get: async (key) => persisted.get(key),
			set: async (key, value) => {
				persisted.set(key, value);
			},
			update: async (key, update) => {
				persisted.set(key, await update(persisted.get(key)));
			},
			delete: async (key) => {
				persisted.delete(key);
			},
		},
		async () => ["demo"],
	);
	let revoke = async () => {};
	const applied = vi.fn(async (routes: Record<string, Endpoint>) => {
		journal.push(
			`xDS ${Object.entries(routes)
				.map(([key, value]) => `${key}:${value.network}`)
				.join(",")}`,
		);
	});
	const network = new NetworkingService(
		endpoints,
		{
			bootstrap: async () => {},
			configureRoutes: applied,
			waitForDrain: async () => {},
			revokeInternetRoutes: () => revoke(),
		},
		undefined,
		{ admission: new PlatformAdmission(), select: (routes) => selectPlatformIngress(config, routes) },
	);
	const reader = new IngressDnsSnapshotReader(
		config,
		new IngressDnsPolicy(),
		() => network.getConfirmedDnsRoutes(),
		() => endpoints.getAll(),
		async (service) => paused.has(service),
		() => gatewayEnabled,
		() => gateway,
		{ discover: async () => publicAddress },
	);
	const store = new IngressDnsStore(directory, readFile, atomicWriteFile);
	const workers: IngressDnsReconciler[] = [];
	const worker = (options: { write?: FileWriter; request?: typeof fetch; sleep?: ISleep } = {}) => {
		const dns = new IngressDnsReconciler(
			new DigitalOceanIngressDnsClient(() => "fixture", options.request ?? fetch, Date.now, `${server.url}/v2`),
			options.write ? new IngressDnsStore(directory, readFile, options.write) : store,
			() => reader.read(),
			() => ({ retryBackoffSeconds: 1, maxRetryBackoffSeconds: 4 }),
			options.sleep ?? (() => new Promise(() => {})),
		);
		workers.push(dns);
		return dns;
	};
	return {
		records,
		applied,
		journal,
		network,
		store,
		worker,
		paused,
		config,
		setRevoke: (value: typeof revoke) => {
			revoke = value;
		},
		setReply: (value: typeof changeReply) => {
			changeReply = value;
		},
		setRejection: (value: typeof rejectChange) => {
			rejectChange = value;
		},
		setAddresses: (addresses: string[]) => {
			gateway = { ...gateway, addresses };
		},
		setPublicAddress: (address: string | undefined) => {
			publicAddress = address;
		},
		disable: () => {
			enabled = false;
		},
		disableGateway: () => {
			gatewayEnabled = false;
			gateway = { ...gateway, state: "disabled", reason: "disabled", forwardingReady: false, addresses: [] };
		},
		actions: (actions: DnsAction[]) =>
			atomicWriteFile(join(directory, "ingress-dns-actions.yaml"), stringifyYaml({ actions })),
		close: async () => {
			await Promise.all(workers.map((dns) => dns.stop()));
			await server.close();
			await rm(directory, { recursive: true, force: true });
		},
	};
};

const pass = async (worker: IngressDnsReconciler) => {
	worker.trigger();
	await worker.settle();
};
const intent = (primary: "web" | "site" = "web") =>
	new Map([
		["web.demo", "tailscale"],
		["site.demo", "internet"],
		["demo", primary === "web" ? "tailscale" : "internet"],
	] as const);

test("publishes exact public resource names and aliases over a wildcard pointing to Tailscale", async () => {
	const wildcard = row("*", "CNAME", `${zone}.`);
	const management = row("@", "A", "100.64.0.8", 300);
	const edge = "192.0.2.40";
	const f = await setup({ 1: wildcard, 2: management, 3: row("auth", "CNAME", `${zone}.`) }, edge);
	const dns = f.worker();
	try {
		const ingress = f.config.getIngressConfig();
		f.config.getIngressConfig = () => ({ ...ingress, management: { network: "tailscale" } });
		f.disable();
		await f.network.setGatewayAddress("172.20.0.2", async () => true);
		await f.network.routeTo("web.demo", { ...web, auth: true });
		await f.network.routeTo("site.demo", { ...web, network: "tailscale", static: true, primary: false });
		await pass(dns);
		expect([...f.records.values()]).toEqual(
			expect.arrayContaining([
				wildcard,
				management,
				row("auth", "A", edge, 300),
				row("web.demo", "A", edge, 300),
				row("demo", "A", edge, 300),
				row("site.demo", "A", "100.64.0.8", 300),
			]),
		);
		expect(dns.getStatus(`demo.${zone}`).code).toBe("verified");
		const before = new Map(f.records);
		f.setPublicAddress("192.0.2.41");
		await pass(dns);
		expect(f.records).toEqual(
			new Map(
				[...before].map(([id, record]) => [
					id,
					record.data === edge ? { ...record, data: "192.0.2.41" } : record,
				]),
			),
		);
		const updated = new Map(f.records);
		f.setPublicAddress(undefined);
		await pass(dns);
		expect(f.records).toEqual(updated);
		expect(dns.getStatus(`demo.${zone}`).code).toBe("provider-retry");
	} finally {
		await f.close();
	}
});

test("waits for targeted withdrawal, restores exact baselines, and cleans up confirmed lifecycle changes", async () => {
	const untouched = {
		1: row("@", "NS", "ns1.example.test."),
		3: row("site.demo", "A", "192.0.2.3"),
		5: row("@", "MX", "mail.example.test."),
		6: row("auth", "A", "192.0.2.6"),
		7: row("_acme-challenge", "TXT", "fixture"),
	};
	const f = await setup({
		...untouched,
		2: row("demo", "A", "192.0.2.2"),
		4: row("web.demo", "CNAME", "edge.other.test."),
	});
	const dns = f.worker();
	const terminated = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	try {
		await f.network.routeTo("web.demo", web);
		await f.network.routeTo("site.demo", { ...web, static: true, primary: false });
		await pass(dns);
		expect(f.journal.every((event) => event.startsWith("xDS"))).toBe(true);
		f.setRevoke(async () => {
			entered.resolve();
			await terminated.promise;
			f.journal.push("terminated");
		});
		const cutover = f.network.prepareIngress("demo", ["web"], true, intent());
		await entered.promise;
		// Read-only observation while the barrier is pending.
		const early = f.worker();
		await pass(early);
		await early.stop();
		expect(f.journal.every((event) => event.startsWith("xDS"))).toBe(true);
		terminated.resolve();
		await cutover;
		await f.network.setGatewayAddress("172.20.0.2", async () => true);
		await f.network.routeTo("web.demo", { ...web, network: "tailscale" });
		await pass(dns);
		expect((await f.store.read()).owners).toEqual([]);
		const adopt: DnsAction[] = [
			{
				id: "web",
				action: "adopt",
				zone,
				name: `web.demo.${zone}`,
				expected: [{ id: 4, type: "CNAME", data: "edge.other.test", ttl: 7200 }],
			},
			{
				id: "alias",
				action: "adopt",
				zone,
				name: `demo.${zone}`,
				expected: [{ id: 2, type: "A", data: "192.0.2.2", ttl: 7200 }],
			},
		];
		await f.actions(adopt);
		await pass(dns);
		const writes = () => f.journal.filter((event) => /^(POST|PUT|DELETE)/.test(event));
		expect(writes()).toEqual([
			"DELETE example.test 4 web.demo CNAME",
			"POST example.test 20 web.demo A",
			"PUT example.test 2 demo A",
		]);
		expect(f.journal.indexOf("terminated")).toBeLessThan(f.journal.indexOf(writes()[0]!));
		const deployed = f.applied.mock.calls.length;
		await pass(dns);
		expect(writes()).toHaveLength(3);
		expect(f.applied).toHaveBeenCalledTimes(deployed);

		f.setAddresses(["fd7a:115c:a1e0::8"]);
		await pass(dns);
		expect(writes().slice(3)).toEqual([
			"POST example.test 21 web.demo AAAA",
			"DELETE example.test 20 web.demo A",
			"POST example.test 22 demo AAAA",
			"DELETE example.test 2 demo A",
		]);
		await f.network.prepareIngress("demo", ["web"], false, intent("site"));
		await f.network.routeTo("site.demo", { ...web, static: true });
		await pass(dns);
		expect(writes().slice(7)).toEqual(["POST example.test 23 demo A", "DELETE example.test 22 demo AAAA"]);
		expect(f.records.get(23)).toEqual(row("demo", "A", "192.0.2.2"));

		f.paused.add("demo");
		await f.network.withdraw("demo");
		await pass(dns);
		expect(writes().slice(9)).toEqual([
			"DELETE example.test 21 web.demo AAAA",
			"POST example.test 24 web.demo CNAME",
		]);
		expect((await f.store.read()).owners).toEqual([]);
		expect(f.records.get(24)).toEqual(row("web.demo", "CNAME", "edge.other.test."));

		f.paused.delete("demo");
		await f.network.routeTo("site.demo", { ...web, static: true });
		await f.network.routeTo("web.demo", { ...web, network: "tailscale", primary: false });
		await pass(dns);
		expect(writes()).toHaveLength(11);
		await f.actions([
			...adopt,
			{ ...adopt[0]!, id: "resume-web", expected: [{ ...adopt[0]!.expected[0]!, id: 24 }] },
		]);
		await pass(dns);
		f.disableGateway();
		await f.network.setGatewayAddress(undefined);
		await pass(dns);
		expect(writes().slice(11)).toEqual([
			"DELETE example.test 24 web.demo CNAME",
			"POST example.test 25 web.demo AAAA",
			"DELETE example.test 25 web.demo AAAA",
			"POST example.test 26 web.demo CNAME",
		]);
		for (const [id, record] of Object.entries(untouched)) expect(f.records.get(Number(id))).toEqual(record);
	} finally {
		terminated.resolve();
		await f.close();
	}
});

test("preflights public wildcard siblings and leaves a missing public return pending", async () => {
	const f = await setup({ 1: row("*", "A", "192.0.2.1"), 2: row("*", "AAAA", "2001:db8::1") });
	const dns = f.worker();
	try {
		await f.network.setGatewayAddress("172.20.0.2", async () => true);
		await f.network.prepareIngress("demo", ["web"], false, intent("site"));
		await f.network.routeTo("site.demo", { ...web, static: true });
		await f.network.routeTo("web.demo", { ...web, network: "tailscale", primary: false });
		await pass(dns);
		expect(f.records.size).toBe(2);
		f.records.set(3, row("demo", "A", "192.0.2.3"));
		f.records.set(4, row("*.demo", "CNAME", "edge.other.test."));
		await pass(dns);
		expect(f.records.get(20)).toEqual(row("web.demo", "A", "100.64.0.8", 300));

		f.records.delete(4);
		await f.network.prepareIngress(
			"demo",
			[],
			false,
			new Map([
				["web.demo", "internet"],
				["site.demo", "internet"],
				["demo", "internet"],
			]),
		);
		await f.network.routeTo("web.demo", { ...web, primary: false });
		await pass(dns);
		expect(f.records.has(20)).toBe(true);
		expect((await f.store.read()).owners).toHaveLength(1);
		f.records.set(4, row("*.demo", "CNAME", "edge.other.test."));
		await pass(dns);
		expect(f.records.has(20)).toBe(false);
		expect((await f.store.read()).owners).toEqual([]);

		await f.network.prepareIngress("demo", ["web"], false, intent("site"));
		await f.network.routeTo("web.demo", { ...web, network: "tailscale", primary: false });
		await pass(dns);
		expect(f.records.get(21)?.data).toBe("100.64.0.8");
		f.disable();
		await pass(dns);
		expect(f.records.has(21)).toBe(false);
		expect(f.applied.mock.lastCall?.[0]["web.demo"]?.network).toBe("tailscale");
	} finally {
		await f.close();
	}
});

test("recovers partial failures and ambiguous updates without deployment churn, and requires adoption for lost create receipts", async () => {
	const f = await setup({ 1: row("*", "A", "192.0.2.1") });
	const retry = Promise.withResolvers<void>();
	const sleep = vi.fn<ISleep>(() => retry.promise);
	const first = f.worker({ sleep });
	try {
		await f.network.setGatewayAddress("172.20.0.2", async () => true);
		await f.network.prepareIngress("demo", ["web"], false, new Map([["web.demo", "tailscale"]]));
		await f.network.routeTo("web.demo", { ...web, network: "tailscale", primary: false });
		const deployments = f.applied.mock.calls.length;
		f.setAddresses(["100.64.0.8", "fd7a:115c:a1e0::8"]);
		f.setRejection((_method, record) =>
			record?.type === "AAAA" ? new Response(null, { status: 429, headers: { "Retry-After": "3" } }) : undefined,
		);
		await pass(first);
		expect(sleep).toHaveBeenCalledWith(3000, expect.any(AbortSignal));
		expect(f.records.get(20)?.type).toBe("A");
		expect(f.records.has(21)).toBe(false);
		f.setRejection(() => undefined);
		retry.resolve();
		await vi.waitFor(() => expect(f.records.get(21)?.type).toBe("AAAA"));
		await first.settle();
		await first.stop();

		f.setAddresses(["100.64.0.9", "fd7a:115c:a1e0::8"]);
		const disconnect: typeof fetch = async (url, init) => {
			const response = await fetch(url, init);
			if (init?.method === "PUT") {
				await response.body?.cancel();
				throw new DOMException("fixture timeout after commit", "TimeoutError");
			}
			return response;
		};
		const timedOut = f.worker({ request: disconnect });
		await pass(timedOut);
		expect((await f.store.read()).owners[0]?.pending).toMatchObject({ kind: "update", id: 20 });
		await timedOut.stop();
		const recovered = f.worker();
		await pass(recovered);
		expect(f.journal.filter((event) => event.startsWith("PUT"))).toEqual(["PUT example.test 20 web.demo A"]);
		expect((await f.store.read()).owners[0]?.pending).toBeUndefined();
		expect(f.applied).toHaveBeenCalledTimes(deployments);

		// Lose a local commit after an acknowledged create on a second exact name.
		await f.network.prepareIngress(
			"demo",
			["web", "site"],
			false,
			new Map([
				["web.demo", "tailscale"],
				["site.demo", "tailscale"],
			]),
		);
		await f.network.routeTo("site.demo", { ...web, static: true, network: "tailscale", primary: false });
		let failed = false;
		const crash = f.worker({
			write: async (path, value, options) => {
				if (!failed && f.records.has(22)) {
					failed = true;
					throw new Error("fixture state commit interrupted");
				}
				await atomicWriteFile(path, value, options);
			},
		});
		await pass(crash);
		await crash.stop();
		const writesBeforeRecovery = f.journal.length;
		await pass(recovered);
		expect(f.journal).toHaveLength(writesBeforeRecovery);
		const site = `site.demo.${zone}`;
		const adopt: DnsAction = {
			id: "adopt-site",
			zone,
			name: site,
			action: "adopt",
			expected: [{ id: 22, type: "A", data: "100.64.0.9", ttl: 300 }],
		};
		await f.actions([adopt]);
		await pass(recovered);
		expect(f.records.get(23)?.type).toBe("AAAA");

		const records = (await f.store.read()).owners.find(({ name }) => name === site)!.records;
		f.records.set(22, { ...f.records.get(22)!, ttl: 351 });
		await f.actions([adopt, { ...adopt, id: "stale-handoff", action: "handoff", expected: records }]);
		await pass(recovered);
		expect((await f.store.read()).actions["stale-handoff"]).toBe("stale");
		expect(f.records.get(22)?.ttl).toBe(351);
		const handoff = {
			...adopt,
			id: "handoff",
			action: "handoff",
			expected: [...records.filter(({ id }) => id !== 22), { ...adopt.expected[0]!, ttl: 351 }],
		} satisfies DnsAction;
		await f.actions([adopt, handoff]);
		await pass(recovered);
		expect((await f.store.read()).owners.find(({ name }) => name === site)?.held).toBe(true);
		f.records.set(99, f.records.get(22)!);
		f.records.delete(22);
		const resume = {
			...handoff,
			id: "resume",
			action: "resume",
			expected: handoff.expected.map((record) => (record.id === 22 ? { ...record, id: 99 } : record)),
		} satisfies DnsAction;
		const writeCount = f.journal.length;
		await f.actions([adopt, handoff, resume]);
		await pass(recovered);
		expect((await f.store.read()).actions["resume"]).toBe("applied");
		expect(f.journal).toHaveLength(writeCount);
		expect(f.records.get(99)?.ttl).toBe(351);

		f.config.getServices = () => ({});
		await f.network.pruneServices(() => false);
		await pass(recovered);
		expect(f.records.has(20)).toBe(false);
		expect(f.records.has(21)).toBe(false);
		expect(f.records.has(99)).toBe(true);
	} finally {
		await f.close();
	}
});

test("retains and recovers a cleanup journal when the provider commits a delete before failing", async () => {
	const f = await setup({ 1: row("*", "A", "192.0.2.1") });
	const dns = f.worker();
	try {
		await f.network.setGatewayAddress("172.20.0.2", async () => true);
		await f.network.prepareIngress("demo", ["web"], false, new Map([["web.demo", "tailscale"]]));
		await f.network.routeTo("web.demo", { ...web, network: "tailscale", primary: false });
		await pass(dns);
		expect(f.records.get(20)?.data).toBe("100.64.0.8");

		f.setReply((method) => (method === "DELETE" ? new Response(null, { status: 503 }) : undefined));
		await f.network.prepareIngress("demo", [], false, new Map([["web.demo", "internet"]]));
		await f.network.routeTo("web.demo", { ...web, primary: false });
		await pass(dns);
		expect(f.records.has(20)).toBe(false);
		expect((await f.store.read()).owners[0]?.pending).toEqual({ kind: "delete", id: 20 });
		await dns.stop();

		const restarted = f.worker();
		await pass(restarted);
		expect((await f.store.read()).owners).toEqual([]);
		expect(f.journal.filter((event) => event.startsWith("DELETE"))).toEqual(["DELETE example.test 20 web.demo A"]);
		expect(f.records.get(1)).toEqual(row("*", "A", "192.0.2.1"));
	} finally {
		await f.close();
	}
});
