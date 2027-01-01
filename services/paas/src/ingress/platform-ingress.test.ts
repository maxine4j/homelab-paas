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
	[{}, "tailscale", "auth.example.test:8443"],
	[{ "app.demo": endpoint }, "internet", "auth.example.test:9443"],
	[{ "app.demo": { ...endpoint, static: true } }, "internet", "auth.example.test:9443"],
	[{ "app.demo": { ...endpoint, auth: false } }, "tailscale", "auth.example.test:8443"],
	[{ "app.demo": { ...endpoint, network: "tailscale" } }, "tailscale", "auth.example.test:8443"],
	[{ "app.removed": endpoint }, "tailscale", "auth.example.test:8443"],
] satisfies [Record<string, Endpoint>, string, string][])(
	"selects auth for routes %j",
	(routes, network, authority) => {
		const policy = selectPlatformIngress(config, routes);
		expect(policy.management).toEqual({
			network: "tailscale",
			authority: "example.test:8443",
			origin: "https://example.test:8443",
		});
		expect(policy.auth).toMatchObject({ network, authority });
	},
);

test("accepts only published return authorities and preserves path and query", () => {
	const routes = { "app.demo": endpoint };
	const policy = selectPlatformIngress(config, routes);
	for (const authority of ["example.test:8443", "demo.example.test:9443", "app.demo.example.test:9443"]) {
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
