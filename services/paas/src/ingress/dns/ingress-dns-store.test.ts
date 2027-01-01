import { expect, test, vi } from "vitest";

import type { FileWriter } from "../../util/file.ts";
import { IngressDnsStore } from "./ingress-dns-store.ts";
import type { DnsState } from "./types.ts";

const state: DnsState = {
	version: 1,
	owners: [
		{
			zone: "example.test",
			name: "web.demo.example.test",
			held: true,
			records: [{ id: 7, type: "A", data: "100.64.0.8", ttl: 300 }],
			baseline: [{ type: "CNAME", data: "edge.other.test", ttl: 3600 }],
			pending: { kind: "delete", id: 7 },
		},
	],
	actions: { "hold-1": "applied" },
};

test("validates and round-trips the private, atomic ownership file with the recovery journal", async () => {
	let saved: string | undefined;
	const write = vi.fn<FileWriter>(async (_path, value) => {
		saved = String(value);
	});
	const store = new IngressDnsStore("/state", async () => saved, write);
	expect(await store.read()).toEqual({ version: 1, owners: [], actions: {} });
	await store.save(state);
	expect(write).toHaveBeenCalledWith("/state/ingress-dns.yaml", expect.any(String), { mode: 0o600 });
	expect(await store.read()).toEqual(state);
	const invalid = structuredClone(state);
	invalid.owners[0]!.pending = { kind: "delete", id: 99 };
	await expect(store.save(invalid)).rejects.toThrow("Cannot persist ingress DNS ownership");
	expect(write).toHaveBeenCalledTimes(1);
	saved = "version: 1\nowners: invalid";
	await expect(store.read()).rejects.toThrow("Cannot read or validate ingress-dns.yaml");
});
