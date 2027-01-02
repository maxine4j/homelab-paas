import { expect, test } from "vitest";

import type { Endpoint } from "../reconciler/networking/types.ts";
import { testConfig } from "../util/test/config.ts";
import { selectPlatformIngress, validIngressReturn } from "./platform-ingress.ts";

const config = testConfig({
	ingress: { baseDomain: "example.test", httpPort: 8081, httpsPort: 9443, management: { network: "tailscale" } },
	services: { demo: { remote: "local", branch: "main", descriptorPath: "/demo.yaml" } },
});
const endpoint: Endpoint = { address: "127.0.0.1", port: 3000, network: "internet", auth: true, primary: true };

test.each([
	[{}, "tailscale", "auth.example.test"],
	[{ "app.demo": endpoint }, "internet", "auth.example.test:9443"],
	[{ "app.demo": { ...endpoint, static: true } }, "internet", "auth.example.test:9443"],
	[{ "app.demo": { ...endpoint, auth: false } }, "tailscale", "auth.example.test"],
	[{ "app.demo": { ...endpoint, network: "tailscale" } }, "tailscale", "auth.example.test"],
	[{ "app.removed": endpoint }, "tailscale", "auth.example.test"],
] satisfies [Record<string, Endpoint>, string, string][])(
	"selects auth for routes %j",
	(routes, network, authority) => {
		const policy = selectPlatformIngress(config, routes);
		expect(policy.management).toEqual({
			network: "tailscale",
			authority: "example.test",
			origin: "https://example.test",
		});
		expect(policy.auth).toMatchObject({ network, authority });
	},
);

test("accepts only published return authorities and preserves path and query", () => {
	const routes = { "app.demo": endpoint };
	const policy = selectPlatformIngress(config, routes);
	for (const authority of ["example.test", "demo.example.test:9443", "app.demo.example.test:9443"]) {
		const url = `https://${authority}/path?q=one%20two`;
		expect(validIngressReturn(url, config, policy, routes)).toBe(url);
	}
	for (const authority of [
		"example.test:9443",
		"demo.example.test:8443",
		"missing.demo.example.test:9443",
		"auth.example.test:9443",
		"someone@example.test:8443",
	]) {
		expect(validIngressReturn(`https://${authority}/`, config, policy, routes)).toBeUndefined();
	}
	expect(validIngressReturn("https://demo.example.test:9443/", config, policy, {})).toBeUndefined();
});

test("uses default HTTPS for tailnet workload returns and the management probe", () => {
	const routes = { "app.demo": { ...endpoint, network: "tailscale" as const } };
	const policy = selectPlatformIngress(config, routes);
	for (const host of ["demo.example.test", "app.demo.example.test"]) {
		expect(validIngressReturn(`https://${host}/path?q=1`, config, policy, routes)).toBe(`https://${host}/path?q=1`);
		expect(validIngressReturn(`https://${host}:8443/`, config, policy, routes)).toBeUndefined();
	}
	const internetManagement = testConfig({ ingress: { baseDomain: "example.test", httpPort: 80, httpsPort: 443 } });
	expect(selectPlatformIngress(internetManagement, {}).probe?.origin).toBe("https://paas-tailnet-probe.example.test");
});
