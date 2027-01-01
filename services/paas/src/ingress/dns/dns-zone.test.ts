import { expect, test } from "vitest";

import { DnsZone } from "./dns-zone.ts";
import type { ZoneRecord } from "./types.ts";

const row = (id: number, name: string, type: string, data: string): ZoneRecord => ({
	id,
	name: `${name}.example.test`,
	type,
	data,
	ttl: 300,
});

test("exact owners of any type and empty non-terminals suppress all inherited wildcard families", () => {
	const wildcard = [
		row(1, "*", "A", "192.0.2.1"),
		row(2, "*", "AAAA", "2001:db8::1"),
		row(3, "txt", "TXT", "operator"),
	];
	const zone = new DnsZone("example.test", wildcard);
	expect(zone.answers("web.demo.example.test")).toEqual(wildcard.slice(0, 2));
	expect(zone.answers("txt.example.test")).toEqual([]);
	expect(zone.answers("example.test")).toEqual([]);
	const changed = zone.project("site.demo.example.test", [
		{ kind: "create", after: { type: "AAAA", data: "fd7a:115c:a1e0::1", ttl: 300 } },
	]);
	expect(changed.answers("demo.example.test")).toEqual([]);
	expect(changed.answers("web.demo.example.test")).toEqual([]);
	expect(changed.answers("site.demo.example.test").map(({ type }) => type)).toEqual(["AAAA"]);
});

test("uses closest CNAME wildcard and stops at delegations", () => {
	const cname = row(2, "*.demo", "CNAME", "edge.other.test");
	const zone = new DnsZone("example.test", [
		row(1, "*", "A", "192.0.2.1"),
		cname,
		row(3, "web.demo", "NS", "ns.other.test"),
		row(4, "web.demo", "A", "192.0.2.2"),
	]);
	expect(zone.answers("static.demo.example.test")).toEqual([cname]);
	expect(zone.delegation("deep.web.demo.example.test")).toBe("web.demo.example.test");
	expect(zone.answers("web.demo.example.test")).toEqual([]);
	expect(zone.exact("web.demo.example.test")).toEqual([{ id: 4, type: "A", data: "192.0.2.2", ttl: 300 }]);
});
