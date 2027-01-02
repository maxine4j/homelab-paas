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
import { PlatformAdmission } from "../../src/ingress/platform-admission.ts";
import { selectPlatformIngress } from "../../src/ingress/platform-ingress.ts";
import { EndpointsStore } from "../../src/reconciler/networking/endpoints-store.ts";
import { NetworkingService } from "../../src/reconciler/networking/networking-service.ts";
import type { Endpoint } from "../../src/reconciler/networking/types.ts";
import { atomicWriteFile, mkdtemp, readFile, rm, type FileWriter } from "../../src/util/file.ts";
import type { ISleep } from "../../src/util/sleep.ts";
import { testConfig } from "../../src/util/test/config.ts";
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
	let publicAddress = initialPublicAddress;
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
test("publishes exact hosts and withdraws public auth through workload policy and pause changes", async () => {
	const edge = "192.0.2.40";
	const wildcard = row("*", "CNAME", "edge.example.org.");
	const f = await setup({ 1: wildcard }, edge);
	const dns = f.worker();
	const target = (name: string) => [...f.records.values()].find((record) => record.name === name);
	try {
		await f.network.setGatewayAddress("172.20.0.2", async () => true);
		await pass(dns);
		expect(target("paas.internal")).toEqual(row("paas.internal", "A", "100.64.0.8", 300));
		expect(target("auth.internal")).toEqual(row("auth.internal", "A", "100.64.0.8", 300));
		expect(target("auth.public")).toBeUndefined();

		await f.network.routeTo("web.demo", web);
		await f.network.routeTo("site.demo", { ...web, network: "tailscale", static: true, primary: false });
		await pass(dns);
		expect(target("web--demo.public")).toEqual(row("web--demo.public", "A", edge, 300));
		expect(target("demo.public")).toEqual(row("demo.public", "A", edge, 300));
		expect(target("site--demo.internal")).toEqual(row("site--demo.internal", "A", "100.64.0.8", 300));
		expect(target("auth.public")).toBeUndefined();

		await f.network.routeTo("web.demo", { ...web, auth: true });
		await pass(dns);
		expect(target("auth.public")).toEqual(row("auth.public", "A", edge, 300));
		expect(dns.getStatus(`auth.public.${zone}`).code).toBe("verified");

		await f.network.routeTo("web.demo", web);
		await pass(dns);
		expect(target("auth.public")).toBeUndefined();
		expect(target("web--demo.public")).toEqual(row("web--demo.public", "A", edge, 300));

		await f.network.routeTo("web.demo", { ...web, auth: true });
		await pass(dns);
		expect(target("auth.public")).toBeDefined();
		f.paused.add("demo");
		await f.network.withdraw("demo");
		await pass(dns);
		expect([...f.records.values()].map(({ name }) => name)).toEqual(["*", "paas.internal", "auth.internal"]);
		expect(f.records.get(1)).toEqual(wildcard);
	} finally {
		await f.close();
	}
});

test("waits for old public route withdrawal then restores owned baselines and publishes new tailnet names", async () => {
	const baseline = row("web--demo.public", "A", "192.0.2.2");
	const f = await setup({ 1: baseline }, "192.0.2.40");
	const dns = f.worker();
	const blocked = Promise.withResolvers<void>();
	const revoking = Promise.withResolvers<void>();
	try {
		await f.network.setGatewayAddress("172.20.0.2", async () => true);
		await f.network.routeTo("web.demo", { ...web, auth: true });
		await pass(dns);
		expect(f.records.get(1)).toEqual({ ...baseline, data: "192.0.2.40", ttl: 300 });

		f.setRevoke(async () => {
			revoking.resolve();
			await blocked.promise;
		});
		const cutover = f.network.prepareIngress(
			"demo",
			["web"],
			true,
			new Map([
				["web.demo", "tailscale"],
				["demo", "tailscale"],
			]),
		);
		await revoking.promise;
		const before = new Map(f.records);
		const early = f.worker();
		await pass(early);
		await early.stop();
		expect(f.records).toEqual(before);
		blocked.resolve();
		await cutover;
		await f.network.routeTo("web.demo", { ...web, auth: true, network: "tailscale" });
		await pass(dns);
		expect(f.records.get(1)).toEqual(baseline);
		expect([...f.records.values()]).toEqual(
			expect.arrayContaining([
				row("web--demo.internal", "A", "100.64.0.8", 300),
				row("demo.internal", "A", "100.64.0.8", 300),
			]),
		);
		expect([...f.records.values()].some(({ name }) => name === "auth.public" || name === "demo.public")).toBe(
			false,
		);
	} finally {
		blocked.resolve();
		await f.close();
	}
});

test("keeps a public address while discovery is uncertain and recovers a committed withdrawal", async () => {
	const f = await setup({}, "192.0.2.40");
	const dns = f.worker();
	try {
		await f.network.routeTo("web.demo", { ...web, auth: true });
		await pass(dns);
		const initial = new Map(f.records);
		f.setPublicAddress(undefined);
		await pass(dns);
		expect(f.records).toEqual(initial);
		expect(dns.getStatus(`auth.public.${zone}`).code).toBe("provider-retry");
		await dns.stop();

		f.setPublicAddress("192.0.2.40");
		f.setReply((method) => (method === "DELETE" ? new Response(null, { status: 503 }) : undefined));
		await f.network.routeTo("web.demo", web);
		const fail = f.worker();
		await pass(fail);
		expect((await f.store.read()).owners.find(({ name }) => name === `auth.public.${zone}`)?.pending?.kind).toBe(
			"delete",
		);
		expect([...f.records.values()].some(({ name }) => name === "auth.public")).toBe(false);
		await fail.stop();
		f.setReply(() => undefined);
		const recovered = f.worker();
		await pass(recovered);
		expect((await f.store.read()).owners.some(({ name }) => name === `auth.public.${zone}`)).toBe(false);
		expect(f.journal.filter((event) => event.startsWith("DELETE") && event.includes("auth.public"))).toHaveLength(
			1,
		);
	} finally {
		await f.close();
	}
});
