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
	authNetwork: "internet",
	enabled: true,
	gateway: "ready",
	addresses: ["100.64.0.8", "fd7a:115c:a1e0::8"],
	expected: new Map(),
	pausedOrRemoved: () => false,
	routes: {},
} satisfies IngressDnsInput;

test("holds tailnet platform DNS during withdrawal, projects recovery, and restores internet intent", () => {
	const policy = new IngressDnsPolicy();
	const managementName = "example.test";
	const authName = "auth.example.test";
	const mixed = { ...input, managementNetwork: "tailscale" as const, authNetwork: "internet" as const };
	expect(policy.project(mixed).protectedNames).toEqual(new Set([managementName]));
	expect(policy.project(mixed).target(authName)).toBe("internet");
	for (const gateway of ["disabled", "uncertain"] as const) {
		const withdrawn = policy.project({ ...mixed, authNetwork: "tailscale", gateway });
		expect(withdrawn.target(managementName)).toBe("hold");
		expect(withdrawn.target(authName)).toBe("hold");
	}
	const recovered = policy.project({ ...mixed, authNetwork: "tailscale" });
	expect(recovered.protectedNames).toEqual(new Set([managementName, authName]));
	expect(recovered.target(authName)).toEqual(recovered.target(managementName));
	const restored = policy.project(input);
	expect(restored.target(managementName)).toBe("internet");
	expect(restored.target(authName)).toBe("internet");
});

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
