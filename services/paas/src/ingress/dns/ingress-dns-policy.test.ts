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
	gatewayReady: true,
	addresses: ["100.64.0.8", "fd7a:115c:a1e0::8", "172.16.0.9"],
	expected: new Map(),
	pausedOrRemoved: () => false,
	routes: {},
} satisfies IngressDnsInput;
const policy = new IngressDnsPolicy();

test("always manages exact internal platform names and holds them while the gateway is unconfirmed", () => {
	const intent = policy.project(input);
	const management = "paas.internal.example.test";
	const auth = "auth.internal.example.test";
	expect(intent.managedNames).toEqual(new Set([management, auth]));
	expect(intent.publicDiscoveryPending).toBe(false);
	expect(intent.target(management)).toEqual([
		{ type: "A", data: "100.64.0.8", ttl: 300 },
		{ type: "AAAA", data: "fd7a:115c:a1e0::8", ttl: 300 },
	]);
	expect(intent.target(auth)).toEqual(intent.target(management));
	expect(policy.project({ ...input, gatewayReady: false }).target(management)).toBe("hold");
	expect(intent.target("auth.public.example.test")).toBe("withdrawn");
});

test("public auth follows published intent and withdraws when the last qualifying route pauses or changes policy", () => {
	const auth = "auth.public.example.test";
	const main = "demo.public.example.test";
	const project = (auth: boolean, paused = false) =>
		policy.project({
			...input,
			routes: { "web.demo": { ...endpoint, auth } },
			pausedOrRemoved: () => paused,
			publicIngressTarget: "proxy.example.net",
		});
	const protectedRoute = project(true);
	expect(protectedRoute.publicNames).toEqual(new Set(["web--demo.public.example.test", main, auth]));
	expect(protectedRoute.target(auth)).toEqual([{ type: "CNAME", data: "proxy.example.net", ttl: 300 }]);
	expect(project(false).target(auth)).toBe("withdrawn");
	expect(project(true, true).target(auth)).toBe("withdrawn");
	expect(project(false).target(main)).toEqual(protectedRoute.target(main));
	expect(project(true, true).target(main)).toBe("withdrawn");
});

test("a primary transfer changes the alias DNS zone while retaining the separate resource names", () => {
	const project = (staticPrimary: boolean) =>
		policy.project({
			...input,
			routes: {
				"web.demo": { ...endpoint, primary: !staticPrimary },
				"site.demo": { ...endpoint, network: "tailscale", static: true, primary: staticPrimary },
			},
			expected: new Map([
				["demo", new Map([["demo", staticPrimary ? ("tailscale" as const) : ("internet" as const)]])],
			]),
			publicIngressTarget: "192.0.2.4",
		});
	const previous = project(false);
	const changed = project(true);
	expect(previous.target("demo.public.example.test")).toEqual([{ type: "A", data: "192.0.2.4", ttl: 300 }]);
	expect(changed.target("demo.public.example.test")).toBe("withdrawn");
	expect(changed.target("demo.internal.example.test")).toEqual(changed.target("site--demo.internal.example.test"));
	expect(changed.target("web--demo.public.example.test")).toEqual(previous.target("web--demo.public.example.test"));
});

test("holds matching desired names until route confirmation, and retries missing public address discovery", () => {
	const pending = policy.project({
		...input,
		expected: new Map([["demo", new Map([["web.demo", "internet" as const]])]]),
	});
	expect(pending.target("web--demo.public.example.test")).toBe("hold");
	expect(pending.target("web--demo.internal.example.test")).toBe("withdrawn");
	expect(pending.target("auth.public.example.test")).toBe("withdrawn");
	expect(pending.publicDiscoveryPending).toBe(false);
	const published = policy.project({ ...input, routes: { "web.demo": endpoint } });
	expect(published.publicDiscoveryPending).toBe(true);
	expect(published.target("web--demo.public.example.test")).toBe("hold");
});
