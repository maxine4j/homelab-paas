import Koa from "koa";
import { describe, expect, it, vi } from "vitest";

import { startTestApi } from "../../util/test/router.ts";
import { createAuthRouter, validManagementReturn } from "./auth-router.ts";
import type { IAuthService } from "./auth-service.ts";
import type { IAuthStore } from "./auth-store.ts";
import type { IPasskeyAuthentication } from "./passkey-authentication.ts";
import type { IPasskeyRegistration } from "./passkey-registration.ts";
import type { AuthAudience, AuthScope, IssuedAuthSession } from "./types.ts";

const baseDomain = "example.test";
const scopes = {
	management: { origin: "https://paas.internal.example.test", audience: "management" },
	internal: { origin: "https://auth.internal.example.test", audience: "internal" },
	public: { origin: "https://auth.public.example.test", audience: "public" },
} satisfies Record<AuthAudience, AuthScope>;
const nonce = "a".repeat(43);
const token = "b".repeat(43);
const managementSession = {
	id: "session",
	audience: "management",
	expiresAt: 604800000,
	token,
	user: { id: "id", username: "owner", email: "owner@example.test", role: "admin" },
} satisfies IssuedAuthSession;
const registrationBody = {
	id: "Y3JlZA",
	rawId: "Y3JlZA",
	type: "public-key",
	clientExtensionResults: {},
	response: {
		clientDataJSON: Buffer.from(JSON.stringify({ challenge: "Y2hhbGxlbmdl" })).toString("base64url"),
		attestationObject: "YXR0",
	},
};

const fixture = async () => {
	const sessions = {
		verifySession: vi.fn<IAuthService["verifySession"]>(),
		verifyManagementSession: vi.fn<IAuthService["verifyManagementSession"]>(),
		logout: vi.fn<IAuthService["logout"]>(),
	};
	const store = {
		getSetupStatus: vi.fn<IAuthStore["getSetupStatus"]>(() => "incomplete"),
		listPasskeys: vi.fn<IAuthStore["listPasskeys"]>(() => []),
		removePasskey: vi.fn<IAuthStore["removePasskey"]>(),
	};
	const login = {
		begin: vi.fn<IPasskeyAuthentication["begin"]>(async () => ({ options: { challenge: "test" }, nonce })),
		finish: vi.fn<IPasskeyAuthentication["finish"]>(),
	};
	const registration = {
		beginSetup: vi.fn<IPasskeyRegistration["beginSetup"]>(async () => ({ options: { challenge: "test" }, nonce })),
		finishSetup: vi.fn<IPasskeyRegistration["finishSetup"]>(async () => managementSession),
		beginAccount: vi.fn<IPasskeyRegistration["beginAccount"]>(),
		finishAccount: vi.fn<IPasskeyRegistration["finishAccount"]>(),
	};
	const router = createAuthRouter({
		baseDomain,
		scope: (request) => {
			const audience = request.headers["x-fixture-audience"];
			return audience === "management" || audience === "public" || audience === "internal"
				? scopes[audience]
				: undefined;
		},
		validWorkloadReturn: (value, audience) =>
			value === `https://workload.${audience}.example.test/a?x=1` ? value : undefined,
		sessions,
		store,
		login,
		registration,
		frontend: {
			resolve: async () => ({ kind: "file", path: "login.html", content: Buffer.from("<html>Log in</html>") }),
		},
		now: () => 0,
	});
	const api = await startTestApi(new Koa().use(router.routes()).use(router.allowedMethods()));
	const request = (path: string, audience: AuthAudience, body?: unknown, headers?: Record<string, string>) =>
		fetch(`${api.origin}${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: {
				"x-fixture-audience": audience,
				origin: scopes[audience].origin,
				...headers,
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: "manual",
		});
	return { ...api, request, sessions, store, login, registration };
};

describe("authentication router", () => {
	it("limits setup state and registration to the admitted management origin", async () => {
		const f = await fixture();
		try {
			expect(await (await f.request("/auth/status", "management")).json()).toEqual({ state: "setup" });
			expect(await (await f.request("/auth/status", "internal")).json()).toEqual({ state: "sign-in" });
			const body = { code: "setup-code", username: "owner", email: "owner@example.test" };
			expect((await f.request("/auth/setup/options", "internal", body)).status).toBe(404);
			expect(
				(await f.request("/auth/setup/options", "management", body, { origin: scopes.internal.origin })).status,
			).toBe(403);
			expect(f.registration.beginSetup).not.toHaveBeenCalled();
			const options = await f.request("/auth/setup/options", "management", body);
			expect(options.headers.get("set-cookie")).toContain(`__Host-paas_setup=${nonce}`);
			expect(await options.json()).toEqual({ challenge: "test" });
			const response = await f.request("/auth/setup/verify", "management", registrationBody, {
				cookie: `__Host-paas_setup=${nonce}`,
			});
			expect(response.status).toBe(204);
			expect(response.headers.get("set-cookie")).toContain(`__Host-paas_management=${token}`);
			expect(response.headers.get("set-cookie")).not.toContain("Domain");
			expect(f.registration.finishSetup).toHaveBeenCalledWith(
				scopes.management.origin,
				nonce,
				expect.anything(),
				expect.any(Function),
			);
		} finally {
			await f.close();
		}
	});

	it("validates same-network workload redirects and clears only the current audience on logout", async () => {
		const f = await fixture();
		try {
			const redirectUri = "https://workload.public.example.test/a?x=1";
			const headers = { "x-paas-passkey-client-address": "192.0.2.1" };
			expect((await f.request("/auth/passkey/options", "internal", { redirectUri }, headers)).status).toBe(400);
			expect((await f.request("/auth/passkey/options", "public", { redirectUri }, headers)).status).toBe(200);
			expect(f.login.begin).toHaveBeenCalledWith(scopes.public, redirectUri, "192.0.2.1", undefined);
			const response = await f.request(
				"/auth/logout",
				"public",
				{},
				{
					cookie: `__Secure-paas_public=${token}; __Host-paas_management=${nonce}`,
				},
			);
			expect(response.status).toBe(204);
			expect(response.headers.get("set-cookie")).toContain("__Secure-paas_public=; Domain=public.example.test;");
			expect(f.sessions.logout).toHaveBeenCalledWith(token, "public");
		} finally {
			await f.close();
		}
	});

	it("denies account access without a management session and protects the last passkey", async () => {
		const f = await fixture();
		try {
			expect((await f.request("/api/ui/account", "internal")).status).toBe(404);
			expect((await f.request("/api/ui/account", "management")).status).toBe(401);
			f.sessions.verifyManagementSession.mockReturnValue(managementSession);
			expect(await (await f.request("/api/ui/account", "management")).json()).toEqual({
				user: managementSession.user,
				passkeys: [],
			});
			f.store.removePasskey.mockReturnValue("last");
			const removal = await fetch(`${f.origin}/api/ui/account/passkeys/Y3JlZA`, {
				method: "DELETE",
				headers: { "x-fixture-audience": "management", origin: scopes.management.origin },
			});
			expect(removal.status).toBe(409);
		} finally {
			await f.close();
		}
	});
});

describe("management return destinations", () => {
	it("preserves local destinations and rejects cross-origin or auth redirects", () => {
		const { origin } = scopes.management;
		expect(validManagementReturn(undefined, origin)).toBe("/");
		expect(validManagementReturn(`${origin}/path?query=value#/service`, origin)).toBe("/path?query=value#/service");
		for (const value of [
			"//attacker.example",
			"https://attacker.example",
			"/%2f%2fattacker.example",
			"/auth/login",
			"/api/ui/account",
			"/%61uth/logout",
			"/\\attacker.example",
			"javascript:document.domain",
		])
			expect(validManagementReturn(value, origin)).toBeUndefined();
	});
});
