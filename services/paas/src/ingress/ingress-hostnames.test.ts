import { expect, test } from "vitest";

import { authHostname, managementHostname, resourceHostnames } from "./ingress-hostnames.ts";

test.each([
	["tailscale", "internal"],
	["internet", "public"],
] as const)("assigns %s workloads and auth to the %s wildcard zone", (network, zone) => {
	const domain = `${zone}.example.test`;
	const canonical = `web--demo.${domain}`;
	expect(resourceHostnames("web.demo", { network, primary: true }, "example.test")).toEqual([
		canonical,
		`demo.${domain}`,
	]);
	expect(resourceHostnames("web.demo", { network, primary: false }, "example.test")).toEqual([canonical]);
	expect(authHostname("example.test", network)).toBe(`auth.${domain}`);
});

test("management always uses internal ingress", () => {
	expect(managementHostname("example.test")).toBe("paas.internal.example.test");
});
