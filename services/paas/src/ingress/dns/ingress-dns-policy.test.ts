import { expect, test } from "vitest";

import type { Endpoint } from "../../reconciler/networking/types.ts";
import { IngressDnsPolicy } from "./ingress-dns-policy.ts";
import type { IngressDnsInput } from "./types.ts";

const endpoint = {
	address: "127.0.0.1",
	port: 8080,
	network: "internet",
	primary: true,
	auth: false,
} satisfies Endpoint;
const input = {
	baseDomain: "example.test",
	managementNetwork: "internet",
	authEnabled: true,
	enabled: true,
	gateway: "ready",
	addresses: ["100.64.0.8", "fd7a:115c:a1e0::8"],
	expected: new Map(),
	pausedOrRemoved: () => false,
	routes: {},
} satisfies IngressDnsInput;

test("projects mixed web and static ingress and follows a confirmed primary transfer", () => {
	const project = (staticPrimary: boolean) =>
		new IngressDnsPolicy().project({
			...input,
			routes: {
				"web.demo": { ...endpoint, primary: !staticPrimary },
				"site.demo": { ...endpoint, network: "tailscale", static: true, primary: staticPrimary },
			},
		});
	expect(project(false).publicNames).toEqual(
		new Set(["example.test", "auth.example.test", "web.demo.example.test", "demo.example.test"]),
	);
	const transferred = project(true);
	expect(transferred.target("demo.example.test")).toEqual([
		{ type: "A", data: "100.64.0.8", ttl: 300 },
		{ type: "AAAA", data: "fd7a:115c:a1e0::8", ttl: 300 },
	]);
	expect(transferred.target("web.demo.example.test")).toBe("internet");
});

test.each([
	[["100.64.0.8"], ["A"]],
	[["fd7a:115c:a1e0::8", "malformed"], ["AAAA"]],
])("publishes only available address families for %j", (addresses, families) => {
	const intent = new IngressDnsPolicy().project({
		...input,
		addresses,
		routes: { "web.demo": { ...endpoint, network: "tailscale" } },
	});
	expect(intent.target("web.demo.example.test")).toEqual(
		families.map((type, index) => ({ type, data: addresses[index], ttl: 300 })),
	);
});

test("holds through uncertain gateway and unpublished routes, and cleans up confirmed pause or disable", () => {
	const target = (changes: Partial<IngressDnsInput>) =>
		new IngressDnsPolicy()
			.project({
				...input,
				expected: new Map([["demo", new Map([["web.demo", "tailscale"]])]]),
				...changes,
			})
			.target("web.demo.example.test");
	const routes = { "web.demo": { ...endpoint, network: "tailscale" as const } };
	expect(target({})).toBe("hold");
	expect(target({ routes, gateway: "uncertain" })).toBe("hold");
	expect(target({ pausedOrRemoved: () => true })).toBe("withdrawn");
	expect(target({ routes, gateway: "disabled" })).toBe("withdrawn");
	expect(target({ routes, enabled: false })).toBe("withdrawn");
});
