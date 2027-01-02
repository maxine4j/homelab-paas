import { test, expect } from "../util/browser-fixtures.ts";
import { waitFor } from "../util/wait.ts";

test.use({ onboarding: true });

test("one-time setup, passkey restart, separate workload sign-in and management logout", async ({
	environment: env,
	context,
	page,
}) => {
	const webAuthn = await context.newCDPSession(page);
	await webAuthn.send("WebAuthn.enable");
	const { authenticatorId } = await webAuthn.send("WebAuthn.addVirtualAuthenticator", {
		options: {
			protocol: "ctap2",
			transport: "internal",
			hasResidentKey: true,
			hasUserVerification: true,
			isUserVerified: true,
			automaticPresenceSimulation: true,
		},
	});
	try {
		const base = env.url("");
		await page.goto(base);
		await page.getByLabel("Setup code").fill(env.setupCode);
		await page.getByLabel("Username").fill("Alice");
		await page.getByLabel("Email").fill("alice@example.test");
		await page.getByRole("button", { name: "Create passkey" }).click();
		await expect(page.getByRole("heading", { name: /^Services\b/, level: 1 })).toBeVisible();
		expect(page.url()).not.toContain(env.setupCode);
		const { credentials } = await webAuthn.send("WebAuthn.getCredentials", { authenticatorId });
		expect(credentials).toMatchObject([{ isResidentCredential: true, rpId: env.config.ingress.baseDomain }]);
		const [management] = (await context.cookies()).filter((cookie) => cookie.name === "__Host-paas_management");
		expect(management).toMatchObject({ domain: new URL(base).hostname, secure: true, httpOnly: true, path: "/" });
		const account = await page.request.get(env.url("", "/api/ui/account"));
		expect(await account.json()).toMatchObject({
			user: { username: "Alice", email: "alice@example.test", role: "admin" },
			passkeys: [{ id: expect.any(String) }],
		});
		const retry = await page.request.post(env.url("", "/auth/setup/options"), {
			headers: { origin: new URL(base).origin },
			data: { code: env.setupCode, username: "Other", email: "other@example.test" },
		});
		expect(retry.ok()).toBe(false);
		await env.docker(["restart", env.controller]);
		await waitFor(
			"session survives restart",
			async () =>
				(await env.request(env.url("", "/api/ui/account"), `__Host-paas_management=${management!.value}`)).ok,
		);
		const target = env.url("private", "/identity?original=one%20two");
		await page.goto(target);
		const login = new URL(page.url());
		expect(login.origin).toBe(new URL(env.url("auth")).origin);
		expect(login.searchParams.get("redirect_uri")).toBe(target);
		const [identity] = await Promise.all([
			page.waitForResponse((response) => response.url() === target && response.ok()),
			page.getByRole("button", { name: "Sign in with a passkey" }).click(),
		]);
		await expect(page).toHaveURL(target);
		expect(await identity.json()).toMatchObject({ user: "Alice", email: "alice@example.test" });
		expect((await context.cookies(target)).filter((cookie) => cookie.name.startsWith("__"))).toMatchObject([
			{
				name: "__Secure-paas_public",
				domain: `.public.${env.config.ingress.baseDomain}`,
				httpOnly: true,
				secure: true,
			},
		]);
		await page.goto(base);
		await page.getByRole("link", { name: "Account", exact: true }).click();
		await page.getByRole("button", { name: "Add passkey" }).click();
		await expect
			.poll(async () => (await (await page.request.get(env.url("", "/api/ui/account"))).json()).passkeys.length)
			.toBe(2);
		await page.getByRole("button", { name: "Sign out" }).click();
		await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
		expect(
			(await env.request(env.url("", "/api/ui/account"), `__Host-paas_management=${management!.value}`)).ok,
		).toBe(false);
		expect((await page.request.get(target, { maxRedirects: 0 })).ok()).toBe(true);
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(page.getByRole("heading", { name: /^Services\b/, level: 1 })).toBeVisible();
	} finally {
		await webAuthn.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
		await webAuthn.detach();
	}
});
