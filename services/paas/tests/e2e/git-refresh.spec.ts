import { uiLiveServerSchema } from "@homelab-paas/shared-contracts";
import type { Route } from "@playwright/test";

import { test, expect } from "../util/browser-fixtures.ts";

test("manual refresh fetches one service independently and all services on demand", async ({
	environment: env,
	page,
}) => {
	// Restart after changing the interval to discard the previously scheduled one-second refresh.
	await page.goto(env.url("", "/#/cluster"));
	await page
		.getByRole("region", { name: "git", exact: true })
		.getByLabel("pollIntervalSeconds", { exact: true })
		.fill("3600");
	await page.getByRole("button", { name: "Save configuration" }).click();
	await expect(page.getByRole("status")).toHaveText("Configuration saved");
	await env.docker(["restart", env.controller]);
	await env.waitReady("public", "v1");
	await page.goto(env.url("", "/#/services"));
	// Join any startup refresh before publishing the revision used to prove isolation.
	await page.getByRole("button", { name: "Refresh all", exact: true }).click();
	await expect(page.getByRole("status").filter({ hasText: "Git refresh complete" })).toBeVisible();
	// Deliver the first service snapshot while the refresh request is in flight.
	const snapshot = Promise.withResolvers<void>();
	await page.routeWebSocket("**/api/ui/live", (socket) => {
		const server = socket.connectToServer();
		server.onMessage(async (frame) => {
			const message = uiLiveServerSchema.parse(JSON.parse(String(frame)));
			if (
				message.type === "snapshot"
				&& message.target.kind === "service"
				&& message.target.serviceId === "public"
			)
				await snapshot.promise;
			socket.send(frame);
		});
	});
	const refresh = Promise.withResolvers<Route>();
	await page.route("**/api/ui/services/public/refresh", (route) => refresh.resolve(route), { times: 1 });
	await page.goto(env.url("", "/#/services/public"));
	const loading = page.getByText("Loading service data…", { exact: true });
	await expect(loading).toBeVisible();
	const before = (await env.checkpoint("second"))!.activeRevision;
	const revision = await env.update("public", "v2");
	const response = page.waitForResponse(
		(result) => result.url().endsWith("/api/ui/services/public/refresh") && result.request().method() === "POST",
	);
	const button = page.getByRole("button", { name: "Refresh", exact: true });
	await button.click();
	const request = await refresh.promise;
	snapshot.resolve();
	await expect(page.getByRole("region", { name: "Service revisions" })).toBeVisible();
	await expect(button).toBeDisabled();
	await request.continue();
	expect((await response).status()).toBe(200);
	await expect(page.getByRole("status").filter({ hasText: "Git refresh complete" })).toBeVisible();
	await env.waitReady("public", "v2");
	expect((await env.checkpoint("public"))!.activeRevision).toBe(revision);
	// The shared repository still tracks the last fetched descriptor separately for each service.
	expect((await env.checkpoint("second"))!.activeRevision).toBe(before);
	await page.goto(env.url("", "/#/services"));
	await page.getByRole("button", { name: "Refresh all", exact: true }).click();
	await expect(page.getByRole("status").filter({ hasText: "Git refresh complete" })).toBeVisible();
	expect((await env.checkpoint("second"))!.activeRevision).toBe(revision);
});
