import Koa from "koa";
import { expect, test, vi } from "vitest";

import { testConfig } from "../../util/test/config.ts";
import { startTestApi } from "../../util/test/router.ts";
import { createAuthRouter } from "./auth-router.ts";
import type { IAuthService } from "./auth-service.ts";
import { PasskeyAuthenticationError } from "./passkey-authentication.ts";

const authOrigin = "https://auth.example.test:8443";
const target = "https://example.test:8443/#/cluster/auth";
const attemptCookie = "__Host-paas_passkey=nonce";
const cookieAttributes = "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=";

const fixture = async () => {
	const auth = {
		authorize: vi.fn(),
		verifyAuthCookie: vi.fn(),
		beginLogin: vi.fn(),
		completeLogin: vi.fn(),
	} satisfies IAuthService;
	const begin = vi.fn(async () => ({ options: { challenge: "challenge", rpId: "example.test" }, nonce: "nonce" }));
	const finish = vi.fn(async () => ({ session: "session", redirectUri: target }));
	const config = testConfig({
		ingress: { httpPort: 80, baseDomain: "example.test", httpsPort: 8443 },
	});
	const api = await startTestApi(
		new Koa()
			.use((ctx, next) => {
				// The test transport uses HTTP and supplies the external authority separately.
				ctx.req.headers.host = ctx.get("test-authority");
				return next();
			})
			.use(createAuthRouter(auth, config, { passkeys: { begin, finish } }).routes()),
	);
	const post = (action: string, body: string, headers?: Record<string, string>) =>
		fetch(`${api.origin}/auth/passkey/${action}`, {
			method: "POST",
			headers: {
				"test-authority": "auth.example.test:8443",
				origin: authOrigin,
				"x-paas-passkey-client-address": "192.0.2.1",
				"content-type": "application/json",
				...headers,
			},
			body,
		});
	return { api, begin, finish, post, ttl: config.getAuthConfig()!.session.ttlSeconds };
};

test("sets a host-only attempt cookie and returns the stored destination with the shared session", async () => {
	const { api, begin, finish, post, ttl } = await fixture();
	try {
		const options = await post("options", JSON.stringify({ redirectUri: target }));
		expect(options.status).toBe(200);
		expect(options.headers.get("cache-control")).toBe("no-store");
		expect(options.headers.getSetCookie()).toEqual([`${attemptCookie}${cookieAttributes}300`]);
		expect(await options.json()).toEqual({ challenge: "challenge", rpId: "example.test" });
		expect(begin).toHaveBeenCalledWith(target, authOrigin, "192.0.2.1", undefined);
		expect((await post("options", JSON.stringify({ redirectUri: target }), { cookie: attemptCookie })).status).toBe(
			200,
		);
		expect(begin).toHaveBeenLastCalledWith(target, authOrigin, "192.0.2.1", "nonce");

		const assertion = { id: "credential", redirectUri: "https://other.test/" };
		const verify = await post("verify", JSON.stringify(assertion), { cookie: attemptCookie });
		expect(verify.status).toBe(200);
		expect(verify.headers.get("cache-control")).toBe("no-store");
		expect(verify.headers.getSetCookie()).toEqual([
			`__Secure-paas_session=session; Domain=example.test${cookieAttributes}${ttl}`,
		]);
		expect(finish).toHaveBeenCalledWith("nonce", authOrigin, assertion);
		expect(await verify.json()).toEqual({ redirectUri: target });
	} finally {
		await api.close();
	}
});

test("rejects invalid authorities, origins, targets and JSON before dispatching a ceremony", async () => {
	const { api, begin, finish, post } = await fixture();
	try {
		for (const action of ["options", "verify"]) {
			expect((await post(action, "{}", { "test-authority": "example.test:8443" })).status).toBe(404);
			expect((await post(action, "{}", { "test-authority": "auth.example.test" })).status).toBe(404);
			expect((await post(action, "{}", { origin: "https://auth.example.test" })).status).toBe(403);
			expect((await post(action, "{}", { origin: "" })).status).toBe(403);
		}
		expect((await post("options/", "{}")).status).toBe(404);
		expect(
			(await post("options", JSON.stringify({ redirectUri: "https://unknown.example.test:8443/" }))).status,
		).toBe(400);
		expect((await post("options", "{}")).status).toBe(400);
		expect((await post("options", "{}", { "content-type": "text/plain" })).status).toBe(415);
		expect((await post("options", "{")).status).toBe(400);
		expect((await post("options", JSON.stringify({ redirectUri: "x".repeat(65_536) }))).status).toBe(413);
		const duplicate = await post("verify", "{}", { cookie: `${attemptCookie}; ${attemptCookie}` });
		expect(duplicate.status).toBe(400);
		expect(duplicate.headers.getSetCookie()).toEqual([]);
		expect(
			(
				await post("options", JSON.stringify({ redirectUri: target }), {
					cookie: `${attemptCookie}; ${attemptCookie}`,
				})
			).status,
		).toBe(400);
		expect(begin).not.toHaveBeenCalled();
		expect(finish).not.toHaveBeenCalled();
	} finally {
		await api.close();
	}
});

test("preserves the attempt cookie on a stale submission so the newer assertion can finish", async () => {
	const { api, finish, post } = await fixture();
	finish.mockRejectedValueOnce(new PasskeyAuthenticationError("attempt"));
	try {
		const stale = await post("verify", '{"id":"older"}', { cookie: attemptCookie });
		expect(stale.status).toBe(400);
		expect(stale.headers.getSetCookie()).toEqual([]);
		const current = await post("verify", '{"id":"newer"}', { cookie: attemptCookie });
		expect(current.status).toBe(200);
		expect(current.headers.getSetCookie().at(0)).toMatch(/^__Secure-paas_session=/);
	} finally {
		await api.close();
	}
});

test("bounds the normalized destination while retaining paths, queries and fragments", async () => {
	const { api, begin, post } = await fixture();
	try {
		const oversized = `https://example.test:8443/${"é".repeat(800)}`;
		expect((await post("options", JSON.stringify({ redirectUri: oversized }))).status).toBe(400);
		expect(begin).not.toHaveBeenCalled();
		const destination = "https://example.test:8443/team/café?filter=open#latest";
		expect((await post("options", JSON.stringify({ redirectUri: destination }))).status).toBe(200);
		expect(begin).toHaveBeenCalledWith(new URL(destination).href, authOrigin, "192.0.2.1", undefined);
	} finally {
		await api.close();
	}
});

test.each([true, false])(
	"preserves a newer attempt cookie when an older verification completes (success: %s)",
	async (success) => {
		const { api, begin, finish, post } = await fixture();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		finish.mockImplementationOnce(async () => {
			started.resolve();
			await release.promise;
			if (!success) throw new PasskeyAuthenticationError("verification", { cause: new Error("private") });
			return { session: "session", redirectUri: target };
		});

		const pending = post("verify", "{}", { cookie: attemptCookie });
		try {
			await started.promise;
			begin.mockResolvedValueOnce({ options: { challenge: "new", rpId: "example.test" }, nonce: "new" });
			const options = await post("options", JSON.stringify({ redirectUri: target }), { cookie: attemptCookie });
			expect(options.status).toBe(200);
			expect(options.headers.getSetCookie()).toEqual([`__Host-paas_passkey=new${cookieAttributes}300`]);

			release.resolve();
			const response = await pending;
			expect(response.status).toBe(success ? 200 : 400);
			expect(
				response.headers.getSetCookie().filter((cookie) => cookie.startsWith("__Host-paas_passkey=")),
			).toEqual([]);
			if (!success) expect(await response.json()).toEqual({ message: "Passkey verification failed." });
			expect((await post("verify", "{}", { cookie: "__Host-paas_passkey=new" })).status).toBe(200);
			expect(finish).toHaveBeenLastCalledWith("new", authOrigin, {});
		} finally {
			release.resolve();
			await api.close();
		}
	},
);

test("reports rate limiting without replacing the client's attempt cookie", async () => {
	const { api, begin, post } = await fixture();
	begin.mockRejectedValue(new PasskeyAuthenticationError("rateLimit"));
	try {
		const response = await post("options", JSON.stringify({ redirectUri: target }), { cookie: attemptCookie });
		expect(response.status).toBe(429);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.getSetCookie()).toEqual([]);
		expect(await response.json()).toEqual({
			message: "Too many passkey sign-in requests. Try again in a few minutes.",
		});
	} finally {
		await api.close();
	}
});
