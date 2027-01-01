import { test, expect } from "../util/browser-fixtures.ts";
import { waitFor } from "../util/wait.ts";

test("passkey survives a restart and shares the workload session with management", async ({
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
		const authSettings = env.url("", "/#/cluster/auth");
		await page.goto(authSettings);
		const settingsPath = "**/api/ui/auth/passkeys";
		const release = Promise.withResolvers<void>();
		await page.route(
			settingsPath,
			async (route) => {
				await release.promise;
				await route.fulfill({ status: 503 });
			},
			{ times: 1 },
		);
		await page.getByRole("link", { name: "Continue with GitHub" }).click();
		await expect(page).toHaveTitle("Homelab PaaS");
		await expect(page).toHaveURL(authSettings);
		try {
			await expect(page.getByRole("status")).toHaveText("Loading account and passkey settings…");
			await expect(page.getByRole("link", { name: "Sign in with GitHub" })).toHaveCount(0);
		} finally {
			release.resolve();
		}
		await expect(page.getByRole("alert")).toHaveText("Could not load account and passkey settings.");
		const [settingsResponse] = await Promise.all([
			page.waitForResponse((response) => response.url().endsWith("/api/ui/auth/passkeys") && response.ok()),
			page.getByRole("button", { name: "Retry" }).click(),
		]);
		await settingsResponse.finished();
		console.log("Cluster Auth settings request duration (ms):", settingsResponse.request().timing().responseEnd);
		await expect(page.getByRole("region", { name: "GitHub account" }).getByText("@Alice")).toBeVisible();
		await expect(page.getByText("No passkeys registered.")).toBeVisible();
		await page.getByRole("button", { name: "Create passkey" }).click();
		await expect(page.getByText("Passkey created.", { exact: true })).toBeVisible();
		await expect(page.getByRole("listitem").filter({ hasText: "Passkey 1" })).toBeVisible();
		await expect(page.getByText("No passkeys registered.")).toHaveCount(0);
		const { credentials } = await webAuthn.send("WebAuthn.getCredentials", { authenticatorId });
		expect(credentials).toMatchObject([{ isResidentCredential: true, rpId: env.config.ingress.baseDomain }]);
		const githubRequests = env.github.server.requests.length;
		expect(githubRequests).toBeGreaterThan(0);

		await env.compose(["restart", "paas"]);
		await env.waitReady("private", "v1");
		await context.clearCookies();
		const target = env.url("private", "/identity?original=one%20two");
		const chooserUrl = env.url("auth", `/auth/login?redirect_uri=${encodeURIComponent(target)}`);
		await waitFor("auth chooser after control-plane restart", async () => (await env.request(chooserUrl)).ok);
		expect((await page.goto(target))?.status()).toBe(200);
		const chooser = new URL(page.url());
		expect(chooser.origin).toBe(new URL(env.url("auth")).origin);
		expect(chooser.pathname).toBe("/auth/login");
		expect(chooser.searchParams.get("redirect_uri")).toBe(target);
		const wrongPort = new URL(target);
		wrongPort.port = "8443";
		expect(
			(await env.request(env.url("auth", `/auth/login?redirect_uri=${encodeURIComponent(wrongPort.href)}`)))
				.status,
		).toBe(400);
		expect(
			(
				await env.request(env.url("auth", "/auth/passkey/options"), "", {
					method: "POST",
					headers: { origin: new URL(authSettings).origin, "content-type": "application/json" },
					body: JSON.stringify({ redirectUri: target }),
				})
			).status,
		).toBe(403);
		const [identity] = await Promise.all([
			page.waitForResponse((response) => response.url() === target && response.ok()),
			page.getByRole("button", { name: "Sign in with a passkey" }).click(),
		]);
		await expect(page).toHaveURL(target);
		expect(await identity.json()).toEqual({ user: "Alice", email: "", name: "" });

		expect((await page.goto(authSettings))?.status()).toBe(200);
		await expect(page.getByRole("heading", { name: "Passkeys" })).toBeVisible();
		const github = page.getByRole("link", { name: "Sign in with GitHub" });
		await expect(github).toBeVisible();
		await expect(page.getByRole("region", { name: "GitHub account" }).getByText("@Alice")).toBeVisible();
		await expect(page.getByRole("listitem").filter({ hasText: "Passkey 1" })).toBeVisible();
		await expect(
			page.getByText("You’re already signed in. GitHub authorization is required to add a passkey."),
		).toBeVisible();
		await expect(page.getByRole("button", { name: "Create passkey" })).toHaveCount(0);
		const cookies = await context.cookies();
		const session = cookies.find((cookie) => cookie.name === "__Secure-paas_session");
		expect(session).toBeDefined();
		expect(cookies.find((cookie) => cookie.name === "__Host-paas_passkey")).toMatchObject({
			domain: new URL(chooserUrl).hostname,
			httpOnly: true,
			secure: true,
			path: "/",
		});
		expect((await context.cookies(target)).some((cookie) => cookie.name === "__Host-paas_passkey")).toBe(false);
		const inspection = await env.request(
			env.url("private", "/inspect"),
			`app=yes; __Secure-paas_session=${session!.value}; __Host-paas_oauth=nonce; __Host-paas_passkey=attempt`,
		);
		expect(inspection.status).toBe(200);
		expect(await inspection.json()).toEqual({ version: "v1", cookie: "app=yes" });
		expect(env.github.server.requests).toHaveLength(githubRequests);

		await context.clearCookies();
		await page.goto("about:blank");
		await page.goto(authSettings);
		await page.getByRole("button", { name: "Sign in with a passkey" }).click();
		await expect(page).toHaveURL(authSettings);
		await expect(github).toBeVisible();
		expect(env.github.server.requests).toHaveLength(githubRequests);

		await github.click();
		await expect(page).toHaveURL(authSettings);
		await expect(page.getByRole("button", { name: "Create passkey" })).toBeEnabled();
		expect(env.github.server.requests.slice(githubRequests).map((request) => request.url.pathname)).toEqual([
			"/authorize",
			"/token",
			"/user",
			"/user/emails",
		]);
		const [authorize, exchange] = env.github.server.requests.slice(githubRequests);
		expect(authorize?.url.searchParams.get("redirect_uri")).toBe(env.url("auth", "/auth/callback"));
		expect(JSON.parse(exchange!.body)).toMatchObject({ redirect_uri: env.url("auth", "/auth/callback") });
	} finally {
		await webAuthn.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });
		await webAuthn.detach();
	}
});
