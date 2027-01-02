import { test, expect } from "../util/browser-fixtures.ts";

test("management PWA assets require a session", async ({ environment: env, page, context }) => {
	const manifestPath = "/manifest.webmanifest";
	const touchIconPath = "/pwa/apple-touch-icon.png";
	const icons = [
		{ src: "/pwa/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
		{ src: "/pwa/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
		{ src: "/pwa/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
	];
	for (const path of [manifestPath, touchIconPath, ...icons.map(({ src }) => src)]) {
		const target = env.url("", path);
		const anonymous = await env.request(target);
		expect(anonymous.status, path).toBe(302);
		const login = new URL(anonymous.headers.get("location")!, target);
		expect(login.origin).toBe(new URL(target).origin);
		expect(login.pathname).toBe("/auth/login");
		expect(login.searchParams.get("redirect_uri")).toBe(path);
		expect((await env.request(env.url("auth", path))).status, path).toBe(404);
	}

	const management = env.url("");
	await page.goto(management);
	await expect(page).toHaveURL(management);
	await expect(page.getByRole("heading", { name: /^Services\b/, level: 1 })).toBeVisible();
	const manifestLink = page.locator('link[rel="manifest"]');
	await expect(manifestLink).toHaveAttribute("href", manifestPath);
	await expect(manifestLink).toHaveAttribute("crossorigin", "use-credentials");
	await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", touchIconPath);

	// Read Chromium's native manifest fetch so a regular fetch cannot hide missing manifest credentials.
	const cdp = await context.newCDPSession(page);
	const manifest = await cdp.send("Page.getAppManifest");
	expect(manifest.url).toBe(env.url("", manifestPath));
	expect(manifest.errors).toEqual([]);
	expect(JSON.parse(manifest.data!)).toMatchObject({
		name: "Homelab PaaS",
		display: "standalone",
		start_url: "/",
		scope: "/",
		icons,
	});

	for (const { src, sizes } of [...icons, { src: touchIconPath, sizes: "180x180" }]) {
		const actualSize = await page.evaluate(async (path) => {
			const image = new Image();
			image.src = path;
			await image.decode();
			return `${image.naturalWidth}x${image.naturalHeight}`;
		}, src);
		expect(actualSize, src).toBe(sizes);
	}
	for (const path of ["/missing.webmanifest", "/pwa/missing.png"]) {
		expect(await page.evaluate(async (url) => (await fetch(url)).status, path), path).toBe(404);
	}
});
