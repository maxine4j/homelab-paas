import { expect, test, vi } from "vitest";

import type { Endpoint } from "../../reconciler/networking/types.ts";
import { testConfig } from "../../util/test/config.ts";
import { AuthService } from "./auth-service.ts";
import { JwtClient } from "./jwt-client.ts";

test("retains identity only for authenticated private workloads", async () => {
	const f = fixture();
	const user = { userId: "alice", email: "alice@example.test", name: "Alice Smith" };
	f.provider.fetchUserDetails.mockResolvedValue(user);
	const login = f.service.beginLogin("https://private.example.test/");
	const result = await f.service.completeLogin("code", login.state, "random-nonce");
	expect(f.service.verifyAuthCookie(result.session)).toEqual(user);
	expect(await f.service.authorize("private", result.session, "private;v2-internet-session-web")).toEqual(user);
	expect(await f.service.authorize("public", result.session, "public;v2-internet-anonymous-web")).toBe("allowed");
});

test("uses each resource's policy and the primary policy for the service alias", async () => {
	const f = fixture();
	f.getAll.mockResolvedValue({
		"app.demo": {
			address: "10.0.0.1",
			port: 80,
			healthcheckPath: "/",
			network: "internet" as const,
			auth: true,
			primary: true,
		},
		"admin.demo": {
			address: "10.0.0.2",
			port: 80,
			healthcheckPath: "/",
			network: "internet" as const,
			auth: false,
			primary: false,
		},
	});
	expect(await f.service.authorize("demo", undefined, "app.demo;v2-internet-session-web")).toBe("login");
	expect(await f.service.authorize("app.demo", undefined, "app.demo;v2-internet-session-web")).toBe("login");
	expect(await f.service.authorize("admin.demo", undefined, "admin.demo;v2-internet-anonymous-web")).toBe("allowed");
});

test("denies an alias check from an old listener after desired primary policy changes", async () => {
	const f = fixture();
	f.getAll.mockResolvedValue({
		"app.demo": { address: "10.0.0.1", port: 80, network: "internet" as const, auth: true },
		"admin.demo": { address: "10.0.0.2", port: 80, network: "internet" as const, auth: false, primary: true },
	});
	expect(await f.service.authorize("demo", undefined, "app.demo;v2-internet-session-web")).toBe("missing");
	expect(await f.service.authorize("demo", undefined, "")).toBe("missing");
	expect(await f.service.authorize("demo", undefined, "admin.demo;v2-internet-session-web")).toBe("missing");
	expect(await f.service.authorize("demo", undefined, "admin.demo;v2-internet-anonymous-web")).toBe("allowed");
});
const fixture = (
	httpsPort = 443,
	baseDomain = "example.test",
	authIngress?: () => { origin: string; revision: string },
) => {
	let now = 1_800_000_000_000;
	const config = testConfig({ ingress: { httpPort: 80, baseDomain, httpsPort } });
	const tokens = new JwtClient(config, () => now);
	let nextId = 0;
	const provider = {
		getLoginUrl: vi.fn((state: string) => `https://github.com/login?state=${state}`),
		fetchAccessToken: vi.fn(async () => "access"),
		fetchUserDetails: vi.fn(async () => ({ userId: "alice" })),
	};
	const getAll = vi.fn(async (): Promise<Record<string, Endpoint>> => ({
		public: { address: "10.0.0.2", port: 80, healthcheckPath: "/", network: "internet" as const, auth: false },
		private: { address: "10.0.0.3", port: 80, healthcheckPath: "/", network: "internet" as const, auth: true },
	}));
	return {
		service: new AuthService(
			provider,
			tokens,
			config,
			() => (nextId++ === 0 ? "random-nonce" : `random-id-${nextId}`),
			{ getAll },
			authIngress,
		),
		tokens,
		config,
		provider,
		getAll,
		advance: (ms: number) => {
			now += ms;
		},
	};
};

test("uses the selected callback for exchange and rejects state after admission changes", async () => {
	const origin = "https://auth.example.test:8443";
	let revision = "first";
	const f = fixture(9443, "example.test", () => ({ origin, revision }));
	const login = f.service.beginLogin("https://example.test:8443/path?q=1");
	expect(f.provider.getLoginUrl).toHaveBeenCalledWith(login.state, `${origin}/auth/callback`);
	await f.service.completeLogin("code", login.state, login.nonce);
	expect(f.provider.fetchAccessToken).toHaveBeenCalledExactlyOnceWith("code", `${origin}/auth/callback`);
	revision = "replacement";
	await expect(f.service.completeLogin("code", login.state, login.nonce)).rejects.toThrow("Authentication failed");
	expect(f.provider.fetchAccessToken).toHaveBeenCalledOnce();
});

test("binds login state to the browser and return target before issuing an allowlisted session", async () => {
	const f = fixture();
	const login = f.service.beginLogin("https://demo.example.test/a?b=c");
	expect(login.url).toBe(`https://github.com/login?state=${login.state}`);
	const result = await f.service.completeLogin("code", login.state, "random-nonce");
	expect(result.redirectUri).toBe("https://demo.example.test/a?b=c");
	expect(f.service.verifyAuthCookie(result.session)).toEqual({ userId: "alice" });
	expect(f.service.verifyEnrollmentSession(result.session)).toEqual({ userId: "alice", sessionId: "random-id-2" });
	expect(f.provider.fetchAccessToken).toHaveBeenCalledWith("code", "https://auth.example.test/auth/callback");
	expect(f.provider.fetchUserDetails).toHaveBeenCalledWith("access");
	f.advance(3600_000);
	expect(f.service.verifyAuthCookie(result.session)).toBeUndefined();
	expect(f.service.verifyEnrollmentSession(result.session)).toBeUndefined();
});

test("issues passkey sessions with distinct IDs and authorizes workloads without querying GitHub", async () => {
	const f = fixture();
	const first = f.service.issuePasskeySession("ALICE");
	const second = f.service.issuePasskeySession("ALICE");
	expect(f.tokens.verify(first, "session")).toEqual({
		userId: "ALICE",
		provider: "passkey",
		sessionId: "random-nonce",
	});
	expect(f.tokens.verify(second, "session")).toEqual({
		userId: "ALICE",
		provider: "passkey",
		sessionId: "random-id-2",
	});
	expect(await f.service.authorize("private", first, "private;v2-internet-session-web")).toEqual({ userId: "ALICE" });
	expect(f.service.verifyEnrollmentSession(first)).toBeUndefined();
	expect(f.service.verifyManagementSession(first)).toEqual({
		userId: "ALICE",
		sessionId: "random-nonce",
		canEnrollPasskeys: false,
	});
	expect(f.provider.fetchAccessToken).not.toHaveBeenCalled();
	expect(f.provider.fetchUserDetails).not.toHaveBeenCalled();
});

test("checks the current allowlist for issuance, existing sessions and enrollment", async () => {
	const f = fixture();
	const login = f.service.beginLogin("https://demo.example.test/");
	const github = await f.service.completeLogin("code", login.state, "random-nonce");
	expect(f.service.verifyManagementSession(github.session)).toMatchObject({
		userId: "alice",
		sessionId: expect.any(String),
		canEnrollPasskeys: true,
	});
	const passkey = f.service.issuePasskeySession("alice");
	expect(f.tokens.verify(passkey, "session")?.sessionId).not.toBe(
		f.tokens.verify(github.session, "session")?.sessionId,
	);
	f.config.getAuthConfig()!.github.allowedUsers.splice(0);
	await expect(f.service.completeLogin("code", login.state, "random-nonce")).rejects.toThrow("Authentication failed");
	expect(() => f.service.issuePasskeySession("alice")).toThrow("Authentication failed");
	expect(f.service.verifyEnrollmentSession(github.session)).toBeUndefined();
	expect(f.service.verifyAuthCookie(github.session)).toBeUndefined();
	expect(f.service.verifyAuthCookie(passkey)).toBeUndefined();
	expect(f.service.verifyManagementSession(passkey)).toBeUndefined();
});

test("requires both GitHub provenance and a session ID for enrollment", () => {
	const f = fixture();
	for (const provenance of [{}, { provider: "github" as const }, { sessionId: "session-1" }]) {
		const token = f.tokens.issue({ userId: "alice", ...provenance }, "session");
		expect(f.service.verifyAuthCookie(token)).toEqual({ userId: "alice" });
		expect(f.service.verifyEnrollmentSession(token)).toBeUndefined();
		expect(f.service.verifyManagementSession(token)).toEqual({
			userId: "alice",
			sessionId: f.tokens.verify(token, "session")?.sessionId,
			canEnrollPasskeys: false,
		});
	}
});

test.each([443, 8443])(
	"derives the same platform callback for authorization and token exchange on port %s",
	async (port) => {
		const f = fixture(port);
		const login = f.service.beginLogin("https://demo.example.test/");
		const callback = `https://auth.example.test${port === 443 ? "" : `:${port}`}/auth/callback`;
		expect(f.provider.getLoginUrl).toHaveBeenCalledWith(login.state, callback);
		await f.service.completeLogin("code", login.state, "random-nonce");
		expect(f.provider.fetchAccessToken).toHaveBeenCalledWith("code", callback);
	},
);

test("derives the local development callback", () => {
	const f = fixture(443, "local.maxine4j.com");
	const login = f.service.beginLogin("https://test-service.local.maxine4j.com/");
	expect(f.provider.getLoginUrl).toHaveBeenCalledWith(login.state, "https://auth.local.maxine4j.com/auth/callback");
});

test("rejects tampered, expired and browser-mismatched state before contacting GitHub", async () => {
	const f = fixture();
	const login = f.service.beginLogin("https://demo.example.test/");
	for (const [state, nonce] of [
		[`${login.state}x`, "random-nonce"],
		[login.state, "other"],
		[login.state, undefined],
	]) {
		await expect(f.service.completeLogin("code", state!, nonce)).rejects.toThrow("Authentication failed");
	}
	f.advance(600_000);
	await expect(f.service.completeLogin("code", login.state, "random-nonce")).rejects.toThrow("Authentication failed");
	expect(f.provider.fetchAccessToken).not.toHaveBeenCalled();
	expect(f.service.verifyAuthCookie(login.state)).toBeUndefined();
});

test("denies users outside the allowlist and sanitizes provider failures", async () => {
	const f = fixture();
	const login = f.service.beginLogin("https://demo.example.test/");
	f.provider.fetchUserDetails.mockResolvedValue({ userId: "mallory" });
	await expect(f.service.completeLogin("code", login.state, "random-nonce")).rejects.toThrow("Authentication failed");
	const cause = new Error("SECRET");
	f.provider.fetchAccessToken.mockRejectedValue(cause);
	await expect(f.service.completeLogin("code", login.state, "random-nonce")).rejects.toMatchObject({
		message: "Authentication failed",
		cause,
	});
});

test("authorizes public and private routed services locally, and denies unknown routes", async () => {
	const f = fixture();
	expect(await f.service.authorize("public", undefined, "public;v2-internet-anonymous-web")).toBe("allowed");
	expect(await f.service.authorize("private", undefined, "private;v2-internet-session-web")).toBe("login");
	expect(await f.service.authorize("missing", undefined, "missing;v2-internet-anonymous-web")).toBe("missing");
	const login = f.service.beginLogin("https://private.example.test/");
	const { session } = await f.service.completeLogin("code", login.state, "random-nonce");
	expect(await f.service.authorize("private", session, "private;v2-internet-session-web")).toEqual({
		userId: "alice",
	});
	f.getAll.mockRejectedValue(new Error("unavailable"));
	await expect(f.service.authorize("public", session, "public;v2-internet-anonymous-web")).rejects.toThrow();
	expect(f.provider.fetchUserDetails).toHaveBeenCalledTimes(1);
});
