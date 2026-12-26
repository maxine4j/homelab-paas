import Koa from "koa";
import { expect, test, vi } from "vitest";

import { startTestApi } from "../util/test/router.ts";
import { createDiscoveryRouter } from "./discovery-router.ts";

test("requires the exact scraper credential before inventory access and sanitizes failures", async () => {
	const token = "fixture-token";
	const listTargets = vi.fn(async () => []);
	const api = await startTestApi(new Koa().use(createDiscoveryRouter({ listTargets }, token).routes()));
	const url = `${api.origin}/discovery/metrics`;
	try {
		for (const authorization of ["", "Bearer wrong-token", "Basic fixture-token"]) {
			const response = await fetch(url, { headers: { authorization } });
			expect(response.status).toBe(401);
		}
		expect(listTargets).not.toHaveBeenCalled();
		const headers = { authorization: `Bearer ${token}` };
		const response = await fetch(url, { headers });
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("application/json");
		expect(await response.json()).toEqual([]);
		listTargets.mockRejectedValueOnce(new Error("private-inventory-error"));
		const failed = await fetch(url, { headers });
		expect(failed.status).toBe(503);
		expect(await failed.text()).toBe("Discovery unavailable");
	} finally {
		await api.close();
	}
});
