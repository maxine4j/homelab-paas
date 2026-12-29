import { test, expect } from "../util/browser-fixtures.ts";

test("browser OAuth works when the chooser script fails to load", async ({ environment: env, page }) => {
	const authOrigin = new URL(env.url("auth")).origin;
	let blocked = false;
	await page.route(
		(url) => url.origin === authOrigin && url.pathname.startsWith("/assets/"),
		async (route) => {
			blocked = true;
			await route.abort();
		},
	);
	const target = env.url("private", "/version?original=one%20two");
	await page.goto(target);
	expect(blocked).toBe(true);
	await page.getByRole("link", { name: "Continue with GitHub" }).click();
	await expect(page).toHaveURL(target);
	expect(env.github.server.requests.filter((request) => request.url.pathname === "/token")).toHaveLength(1);
});

test("browser OAuth returns to the original private URL and shares a session with management", async ({
	environment: env,
	page,
	context,
}) => {
	const target = env.url("private", "/version?original=one%20two");
	await page.goto(target);
	const [response] = await Promise.all([
		page.waitForResponse((response) => response.url() === target && response.ok()),
		page.getByRole("link", { name: "Continue with GitHub" }).click(),
	]);
	await expect(page).toHaveURL(target);
	expect(await response.json()).toEqual({ version: "v1" });
	expect(env.github.server.requests.map((r) => r.url.pathname)).toEqual([
		"/authorize",
		"/token",
		"/user",
		"/user/emails",
	]);
	const cookies = await context.cookies();
	expect(cookies.find((c) => c.name === "__Secure-paas_session")).toMatchObject({
		domain: `.${env.config.ingress.baseDomain}`,
		httpOnly: true,
		secure: true,
		sameSite: "Lax",
		path: "/",
	});
	expect(cookies.find((c) => c.name === "__Host-paas_oauth")).toBeUndefined();
	const second = await page.goto(env.url("second", "/version"));
	expect(await second!.json()).toEqual({ version: "v1" });
	await page.goto(env.url(""));
	await expect(page).toHaveTitle("Homelab PaaS");
	await expect(page.getByRole("heading", { name: /^Services\b/, level: 1 })).toBeVisible();
	await expect(page.getByRole("heading", { name: "private", level: 2, exact: true })).toBeVisible();
	expect(env.github.server.requests.filter((r) => r.url.pathname === "/token")).toHaveLength(1);
});

test("browser OAuth denies a GitHub user outside the allowlist", async ({ environment: env, page, context }) => {
	env.github.user = "Mallory";
	await page.goto(env.url("private", "/version"));
	const [callback] = await Promise.all([
		page.waitForResponse((response) => new URL(response.url()).pathname === "/auth/callback"),
		page.getByRole("link", { name: "Continue with GitHub" }).click(),
	]);
	expect(callback.status()).toBe(403);
	await expect(page).toHaveURL(callback.url());
	expect((await context.cookies()).find((c) => c.name === "__Secure-paas_session")).toBeUndefined();
});
