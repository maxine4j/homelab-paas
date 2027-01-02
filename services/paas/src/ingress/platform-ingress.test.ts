import { expect, test } from "vitest";

import type { Endpoint } from "../reconciler/networking/types.ts";
import { testConfig } from "../util/test/config.ts";
import { selectPlatformIngress, validIngressReturn } from "./platform-ingress.ts";

const config = testConfig({
	services: { demo: { remote: "local", branch: "main", descriptorPath: "/demo.yaml" } },
});
const endpoint: Endpoint = { address: "127.0.0.1", port: 3000, network: "internet", auth: true, primary: true };

test.each([
	[{}, false],
	[{ "app.demo": endpoint }, true],
	[{ "app.demo": { ...endpoint, static: true } }, true],
	[{ "app.demo": { ...endpoint, auth: false } }, false],
	[{ "app.demo": { ...endpoint, network: "tailscale" } }, false],
	[{ "app.removed": endpoint }, false],
] satisfies [Record<string, Endpoint>, boolean][])(
	"selects platform hosts for published routes %j",
	(routes, publicAuth) => {
		const policy = selectPlatformIngress(config, routes);
		expect(policy.management).toEqual({
			network: "tailscale",
			authority: "paas.internal.example.test",
			origin: "https://paas.internal.example.test",
		});
		expect(policy.internalAuth).toEqual({
			network: "tailscale",
			authority: "auth.internal.example.test",
			origin: "https://auth.internal.example.test",
		});
		expect(policy.publicAuth).toEqual(
			publicAuth
				? {
						network: "internet",
						authority: "auth.public.example.test",
						origin: "https://auth.public.example.test",
					}
				: undefined,
		);
	},
);

test("ingress admission and return URLs do not copy every configured source", () => {
	const scoped = {
		...config,
		getServices: () => {
			throw new Error("Unexpected service snapshot");
		},
	};
	const routes = { "app.demo": endpoint };
	const url = "https://demo.public.example.test/";
	expect(selectPlatformIngress(scoped, routes).publicAuth).toBeDefined();
	expect(validIngressReturn(url, scoped, "internet", routes)).toBe(url);
});

test("permits return to same-network, published and authenticated workloads", () => {
	const routes: Record<string, Endpoint> = {
		"app.demo": endpoint,
		"site.demo": { ...endpoint, network: "tailscale", primary: false, static: true },
		"open.demo": { ...endpoint, auth: false, primary: false },
		"app.removed": endpoint,
	};
	for (const host of ["demo.public.example.test", "app--demo.public.example.test"]) {
		const url = `https://${host}/path?q=one%20two`;
		expect(validIngressReturn(url, config, "internet", routes)).toBe(url);
		expect(validIngressReturn(url, config, "tailscale", routes)).toBeUndefined();
	}
	expect(validIngressReturn("https://site--demo.internal.example.test/", config, "tailscale", routes)).toBe(
		"https://site--demo.internal.example.test/",
	);
	for (const url of [
		"http://demo.public.example.test/",
		"https://demo.public.example.test:443/",
		"https://demo.public.example.test:8443/",
		"https://paas.internal.example.test/",
		"https://auth.public.example.test/",
		"https://open--demo.public.example.test/",
		"https://app--removed.public.example.test/",
		"https://missing--demo.public.example.test/",
		"https://user@demo.public.example.test/",
		"https://%64emo.public.example.test/",
		"https://demo.public.example.test\\@evil.test/",
	])
		expect(validIngressReturn(url, config, "internet", routes)).toBeUndefined();
	expect(validIngressReturn("https://demo.public.example.test/", config, "internet", {})).toBeUndefined();
});
