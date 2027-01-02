import { expect, test } from "vitest";

import type { Endpoint } from "../reconciler/networking/types.ts";
import { hasPublishedInternetRoutes } from "./public-routing-intent.ts";

const endpoint = { address: "10.0.0.1", port: 80, network: "internet", auth: false, primary: true } satisfies Endpoint;

test("publishes host ports only for configured service resource intent", () => {
	const services = { demo: {} };
	expect(
		hasPublishedInternetRoutes(
			{
				"site.removed": endpoint,
				demo: endpoint,
				"broken.id.demo": endpoint,
				"private.demo": { ...endpoint, network: "tailscale" },
			},
			services,
		),
	).toBe(false);
	expect(hasPublishedInternetRoutes({ "site.demo": endpoint }, services)).toBe(true);
	expect(hasPublishedInternetRoutes({}, services)).toBe(false);
});
