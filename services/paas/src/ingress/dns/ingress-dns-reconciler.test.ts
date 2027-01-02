import { expect, test, vi } from "vitest";

import { DnsProviderError, type IIngressDnsClient } from "./digitalocean-ingress-dns-client.ts";
import { IngressDnsReconciler } from "./ingress-dns-reconciler.ts";
import type { IIngressDnsStore } from "./ingress-dns-store.ts";
import type { DnsState, DnsTuple, ZoneRecord } from "./types.ts";

const apex = "demo.example.test";
const parent = "example.test";
const outside = "other.example.test";
const recordsFor = (name: string, ...records: [number, string, string][]): ZoneRecord[] =>
	records.map(([id, type, data]) => ({ id, type, name, data, ttl: 300 }));
const tailnet = { type: "A", data: "100.64.0.7", ttl: 300 } satisfies DnsTuple;
const setup = (
	inventory: Record<string, ZoneRecord[]>,
	initial?: DnsState,
	options: { invalidateOnSave?: boolean; rejectFirstSave?: boolean; providerFailure?: boolean } = {},
) => {
	let valid = true;
	let rejectSave = options.rejectFirstSave;
	let state: DnsState = initial ?? { version: 1, owners: [], actions: {} };
	const store: IIngressDnsStore = {
		read: async () => structuredClone(state),
		readActions: async () => [],
		save: async (next) => {
			if (rejectSave) {
				rejectSave = false;
				throw new Error("fixture ownership write failed");
			}
			state = structuredClone(next);
			if (options.invalidateOnSave) valid = false;
		},
	};
	const mutate = vi.fn<IIngressDnsClient["mutate"]>(async ({ zone, name }, change) => {
		if (change.kind !== "create") throw new Error("Unexpected mutation");
		const result = { id: 500, ...change.after };
		inventory[zone]?.push({ name, ...result });
		return result;
	});
	const dns = new IngressDnsReconciler(
		{
			zones: async () => {
				if (options.providerFailure) throw new DnsProviderError("provider-payload-sentinel");
				return Object.keys(inventory);
			},
			records: async (zone) => structuredClone(inventory[zone] ?? []),
			mutate,
		},
		store,
		async () => ({
			isCurrent: () => valid,
			intent: { protectedNames: new Set([apex, outside]), publicNames: new Set(), target: () => [tailnet] },
		}),
		() => ({ retryBackoffSeconds: 1, maxRetryBackoffSeconds: 4 }),
		() => new Promise(() => {}),
	);
	return { dns, mutate, store };
};

test("uses the longest managed zone even at its apex and preserves a matching unowned RRset", async () => {
	const f = setup({
		[parent]: [
			...recordsFor(apex, [1, "NS", "ns1.example.test."]),
			...recordsFor(outside, [2, "A", tailnet.data], [3, "AAAA", "fd7a:115c:a1e0::7"]),
		],
		[apex]: recordsFor(apex, [4, "NS", "ns1.example.test."], [5, "TXT", "operator"]),
	});
	f.dns.trigger();
	await f.dns.settle();
	expect(f.mutate.mock.calls).toEqual([
		[
			{ zone: apex, name: apex },
			{ kind: "create", after: tailnet },
		],
	]);
	expect((await f.store.read()).owners.map(({ name }) => name)).toEqual([apex]);
	expect(f.dns.getStatus(apex)).toEqual({ code: "verified", hostname: apex });
	expect(f.dns.getStatus(outside)).toEqual({ code: "ownership-conflict", hostname: outside });
	await f.dns.stop();
});

test("rejects a delegated name and a replacement ID even when its tuple matches", async () => {
	const f = setup(
		{
			[parent]: [
				...recordsFor(apex, [1, "NS", "ns.other.test."]),
				...recordsFor(outside, [3, "A", tailnet.data]),
			],
		},
		{
			version: 1,
			actions: {},
			owners: [{ name: outside, zone: parent, records: [{ id: 2, ...tailnet }], baseline: [], held: false }],
		},
	);
	f.dns.trigger();
	await f.dns.settle();
	expect(f.mutate).not.toHaveBeenCalled();
	expect((await f.store.read()).owners.at(0)?.records).toEqual([{ id: 2, ...tailnet }]);
	await f.dns.stop();
});

test("rechecks confirmed generation after journaling and before any provider mutation", async () => {
	const f = setup({ [parent]: [] }, undefined, { invalidateOnSave: true });
	f.dns.trigger();
	await f.dns.settle();
	expect(f.mutate).not.toHaveBeenCalled();
	expect((await f.store.read()).owners.at(0)?.pending).toBeUndefined();
	expect(f.dns.getStatus(apex)).toEqual({ code: "waiting-for-route", hostname: apex });
	await f.dns.stop();
});

test("projects a provider failure without its response data", async () => {
	const f = setup({}, undefined, { providerFailure: true });
	f.dns.trigger();
	await f.dns.settle();
	expect(f.dns.getStatus(apex)).toEqual({ code: "provider-retry", hostname: apex });
	await f.dns.stop();
});

test("an unrelated successful write does not persist a failed mutation journal", async () => {
	const f = setup(
		{ [parent]: [] },
		{
			version: 1,
			owners: [{ zone: parent, name: apex, held: false, records: [], baseline: [] }],
			actions: {},
		},
		{ rejectFirstSave: true },
	);
	f.dns.trigger();
	await f.dns.settle();
	expect(f.mutate.mock.calls).toEqual([
		[
			{ zone: parent, name: outside },
			{ kind: "create", after: tailnet },
		],
	]);
	expect((await f.store.read()).owners.find(({ name }) => name === apex)?.pending).toBeUndefined();
	await f.dns.stop();
});
