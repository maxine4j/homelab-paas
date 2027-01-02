import type { ServiceDescriptor } from "@homelab-paas/shared-contracts";
import type { Page } from "@playwright/test";

import { parseYaml, stringifyYaml } from "../../src/util/yaml.ts";
import { test, expect } from "../util/browser-fixtures.ts";
import { waitFor } from "../util/wait.ts";

test.use({ onboarding: true });

const signInToWorkload = async (page: Page, target: string) => {
	const [navigation] = await Promise.all([
		page.waitForResponse((response) => response.url() === target && response.request().isNavigationRequest(), {
			timeout: 15_000,
		}),
		page.getByRole("button", { name: "Sign in with a passkey" }).click(),
	]);
	await expect(page).toHaveURL(target);
	// Management and authentication can recover before Envoy's next workload health probe.
	const response =
		navigation.status() === 503
			? await waitFor(
					`authenticated workload at ${target}`,
					async () => {
						const result = await page.reload({ timeout: 5_000 });
						return result !== null && result.status() !== 503 && result;
					},
					15_000,
				)
			: navigation;
	expect(response.url()).toBe(target);
	expect(response.status()).toBe(200);
	return response.json();
};

test("one-time setup, passkey restart, separate workload sign-in and management logout", async ({
	environment: env,
	context,
	page,
}) => {
	const webAuthn = await context.newCDPSession(page);
	await webAuthn.send("WebAuthn.enable");
	const addAuthenticator = () =>
		webAuthn.send("WebAuthn.addVirtualAuthenticator", {
			options: {
				protocol: "ctap2",
				transport: "internal",
				hasResidentKey: true,
				hasUserVerification: true,
				isUserVerified: true,
				automaticPresenceSimulation: true,
			},
		});
	let { authenticatorId } = await addAuthenticator();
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
		const account = () => page.evaluate(async () => (await fetch("/api/ui/account")).json());
		expect(await account()).toMatchObject({
			user: { username: "Alice", email: "alice@example.test", role: "admin" },
			passkeys: [{ id: expect.any(String) }],
		});
		const retry = await page.evaluate(
			async (code) =>
				(
					await fetch("/auth/setup/options", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ code, username: "Other", email: "other@example.test" }),
					})
				).ok,
			env.setupCode,
		);
		expect(retry).toBe(false);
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
		expect(await signInToWorkload(page, target)).toMatchObject({ user: "Alice", email: "alice@example.test" });
		expect((await context.cookies(target)).filter((cookie) => cookie.name.startsWith("__"))).toMatchObject([
			{
				name: "__Secure-paas_public",
				domain: `.public.${env.config.ingress.baseDomain}`,
				httpOnly: true,
				secure: true,
			},
		]);
		const descriptor = parseYaml(await env.descriptor("second", "v1"), "second") as ServiceDescriptor;
		const app = descriptor.resources["app"]!;
		if (app.type !== "web") throw new Error("Expected a web fixture");
		app.ingress.network = "tailscale";
		const revision = await env.git.commit({ "second.sd.yaml": stringifyYaml(descriptor) });
		const internal = env.url("second", "/identity", "internal");
		await waitFor(
			"internal sign-in redirect",
			async () =>
				(await env.checkpoint("second"))?.activeRevision === revision
				&& (await env.request(internal)).status === 302,
		);
		await page.goto(internal);
		expect(new URL(page.url()).origin).toBe(new URL(env.url("auth", "/", "internal")).origin);
		expect(await signInToWorkload(page, internal)).toMatchObject({ user: "Alice", email: "alice@example.test" });
		expect((await context.cookies(internal)).filter((cookie) => cookie.name.startsWith("__"))).toMatchObject([
			{
				name: "__Secure-paas_internal",
				domain: `.internal.${env.config.ingress.baseDomain}`,
				httpOnly: true,
				secure: true,
			},
		]);
		await page.goto(base);
		await page.getByRole("link", { name: "Account", exact: true }).click();
		await expect(page.getByRole("button", { name: "Remove passkey" })).toBeDisabled();
		await webAuthn.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
		({ authenticatorId } = await addAuthenticator());
		await page.getByRole("button", { name: "Add passkey" }).click();
		await expect.poll(async () => (await account()).passkeys.length).toBe(2);
		await page.getByRole("button", { name: "Sign out" }).click();
		await expect(page.getByRole("button", { name: "Sign in with a passkey" })).toBeVisible();
		expect(
			(await env.request(env.url("", "/api/ui/account"), `__Host-paas_management=${management!.value}`)).ok,
		).toBe(false);
		for (const url of [target, internal]) {
			const cookie = (await context.cookies(url)).map(({ name, value }) => `${name}=${value}`).join("; ");
			expect((await env.request(url, cookie)).ok).toBe(true);
		}
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(page.getByRole("heading", { name: /^Services\b/, level: 1 })).toBeVisible();
	} finally {
		await webAuthn.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
		await webAuthn.detach();
	}
});
