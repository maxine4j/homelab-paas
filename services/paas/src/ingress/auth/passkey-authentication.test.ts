import { expect, test, vi } from "vitest";

import { testConfig } from "../../util/test/config.ts";
import { AuthService } from "./auth-service.ts";
import { JwtClient } from "./jwt-client.ts";
import { PasskeyAttempts } from "./passkey-attempts.ts";
import { PasskeyAuthentication } from "./passkey-authentication.ts";
import { PasskeyLoginRateLimit } from "./passkey-login-rate-limit.ts";
import type { IPasskeyAuthenticationWebAuthn } from "./passkey-webauthn.ts";
import type { PasskeyAssertion, PasskeyAuthenticationAttempt, PasskeyCredential } from "./types.ts";

const rpId = "example.test";
const origin = "https://auth.example.test:8443";
const redirectUri = "https://demo.example.test:8443/path?key=value";
const nonce = "cookie-nonce";
const address = "192.0.2.1";
const options = { challenge: "challenge" };
const credential: PasskeyCredential = {
	id: "Y3JlZGVudGlhbA",
	githubUsername: "Alice",
	userHandle: new Uint8Array(32).fill(42),
	publicKey: new Uint8Array([1]),
	counter: 0,
};
const assertion: PasskeyAssertion = {
	id: credential.id,
	rawId: credential.id,
	type: "public-key",
	response: {
		clientDataJSON: "Y2xpZW50",
		authenticatorData: "YXV0aA",
		signature: "c2ln",
		userHandle: Buffer.from(credential.userHandle).toString("base64url"),
	},
};

const fixture = (authIngress?: () => { origin: string; revision: string }) => {
	let now = 0;
	const attempts = new PasskeyAttempts<PasskeyAuthenticationAttempt>(() => now);
	const rateLimit = new PasskeyLoginRateLimit(() => now);
	const generateNonce = vi.fn(() => nonce);
	const config = testConfig();
	const tokens = new JwtClient(config, () => now);
	const provider = { getLoginUrl: vi.fn(), fetchAccessToken: vi.fn(), fetchUserDetails: vi.fn() };
	const sessions = new AuthService(provider, tokens, config, () => "session-id", { getAll: vi.fn() });
	const issue = vi.spyOn(sessions, "issuePasskeySession");
	const store = {
		findCredential: vi.fn<(id: string) => PasskeyCredential | undefined>(() => credential),
		updateCounter: vi.fn(() => true),
	};
	const webauthn = {
		generateAuthentication: vi
			.fn<IPasskeyAuthenticationWebAuthn["generateAuthentication"]>()
			.mockResolvedValue(options),
		parseAssertion: vi.fn<IPasskeyAuthenticationWebAuthn["parseAssertion"]>().mockReturnValue({
			challenge: options.challenge,
			response: assertion,
		}),
		verifyAuthentication: vi.fn<IPasskeyAuthenticationWebAuthn["verifyAuthentication"]>().mockResolvedValue(7),
	};
	const service = new PasskeyAuthentication(
		{ origin, rpId },
		sessions,
		store,
		webauthn,
		attempts,
		rateLimit,
		generateNonce,
		authIngress,
	);
	return {
		service,
		store,
		webauthn,
		issue,
		tokens,
		config,
		provider,
		begin: (previousNonce?: string) => service.begin(redirectUri, origin, address, previousNonce),
		generateNonce,
		finish: () => service.finish(nonce, origin, assertion),
		expire: () => {
			now += 300_000;
		},
	};
};

test("rejects a pending assertion when the auth admission has been replaced on the same origin", async () => {
	let revision = "first";
	const f = fixture(() => ({ origin, revision }));
	await f.begin();
	revision = "replacement";
	await expect(f.finish()).rejects.toMatchObject({ code: "attempt" });
	expect(f.webauthn.verifyAuthentication).not.toHaveBeenCalled();
	expect(f.issue).not.toHaveBeenCalled();
});

test.each([0, 7])(
	"commits counter %i and returns the stored destination with the credential owner's session",
	async (counter) => {
		const f = fixture();
		f.webauthn.verifyAuthentication.mockResolvedValue(counter);
		expect(await f.begin()).toEqual({ options, nonce });
		expect(f.webauthn.generateAuthentication).toHaveBeenCalledExactlyOnceWith(rpId);
		const result = await f.service.finish(nonce, origin, { ...assertion, redirectUri: "https://other.test/" });
		expect(f.store.findCredential).toHaveBeenCalledExactlyOnceWith(credential.id);
		expect(f.webauthn.verifyAuthentication).toHaveBeenCalledExactlyOnceWith({
			origin,
			rpId,
			challenge: options.challenge,
			assertion,
			credential,
		});
		expect(f.store.updateCounter).toHaveBeenCalledExactlyOnceWith(credential.id, credential.counter, counter);
		expect(f.store.updateCounter).toHaveBeenCalledBefore(f.issue);
		expect(result.redirectUri).toBe(redirectUri);
		expect(f.tokens.verify(result.session, "session")).toEqual({
			userId: "Alice",
			provider: "passkey",
			sessionId: "session-id",
		});
		expect(f.provider.fetchAccessToken).not.toHaveBeenCalled();
		expect(f.provider.fetchUserDetails).not.toHaveBeenCalled();
	},
);

test("rotates a live cookie on retry and admits only one concurrent replacement", async () => {
	const f = fixture();
	await f.begin();
	f.generateNonce.mockReturnValueOnce("new-nonce").mockReturnValueOnce("concurrent-nonce");
	const results = await Promise.allSettled([f.begin(nonce), f.begin(nonce)]);
	expect(results).toMatchObject([
		{ status: "fulfilled", value: { nonce: "new-nonce" } },
		{ status: "rejected", reason: { code: "attempt" } },
	]);
	await expect(f.finish()).rejects.toMatchObject({ code: "attempt" });
	await expect(f.service.finish("new-nonce", origin, assertion)).resolves.toMatchObject({ redirectUri });
});

test("rate limits requests before generating WebAuthn options without blocking another client", async () => {
	const f = fixture();
	for (let index = 0; index < 12; index++) {
		f.generateNonce.mockReturnValueOnce(String(index));
		await f.begin();
	}
	await expect(f.begin("11")).rejects.toMatchObject({ code: "rateLimit" });
	expect(f.webauthn.generateAuthentication).toHaveBeenCalledTimes(12);
	f.generateNonce.mockReturnValueOnce("other");
	await expect(f.service.begin(redirectUri, origin, "192.0.2.2")).resolves.toMatchObject({ nonce: "other" });
	f.expire();
	f.generateNonce.mockReturnValueOnce("expired");
	await expect(f.begin("11")).resolves.toMatchObject({ nonce: "expired" });
});

test("a stale assertion cannot consume the newer cookie-bound challenge", async () => {
	const f = fixture();
	await f.begin();
	f.generateNonce.mockReturnValueOnce("new-nonce");
	f.webauthn.generateAuthentication.mockResolvedValueOnce({ challenge: "new-challenge" });
	await f.begin(nonce);

	await expect(f.service.finish("new-nonce", origin, assertion)).rejects.toMatchObject({ code: "attempt" });
	expect(f.store.findCredential).not.toHaveBeenCalled();

	f.webauthn.parseAssertion.mockReturnValueOnce({ challenge: "new-challenge", response: assertion });
	await expect(f.service.finish("new-nonce", origin, assertion)).resolves.toMatchObject({ redirectUri });
	expect(f.webauthn.verifyAuthentication).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ challenge: "new-challenge" }),
	);
});

test("requires the configured origin and matching cookie, and consumes before awaiting verification", async () => {
	const f = fixture();
	await expect(f.service.begin(redirectUri, "https://auth.example.test", address)).rejects.toMatchObject({
		code: "origin",
	});
	await f.begin();
	await expect(f.service.finish(nonce, "https://example.test:8443", assertion)).rejects.toMatchObject({
		code: "origin",
	});
	for (const cookie of [undefined, "wrong"]) {
		await expect(f.service.finish(cookie, origin, assertion)).rejects.toMatchObject({ code: "attempt" });
	}
	expect(f.store.findCredential).not.toHaveBeenCalled();
	const first = f.finish();
	await expect(f.finish()).rejects.toMatchObject({ code: "attempt" });
	await first;
	expect(f.issue).toHaveBeenCalledTimes(1);
});

test("rejects an expired attempt", async () => {
	const f = fixture();
	await f.begin();
	f.expire();
	await expect(f.finish()).rejects.toMatchObject({ code: "attempt" });
	expect(f.issue).not.toHaveBeenCalled();
});

test.each(["unknown credential", "mismatched handle", "missing handle"])(
	"rejects %s before verification",
	async (failure) => {
		const f = fixture();
		if (failure === "unknown credential") f.store.findCredential.mockReturnValue(undefined);
		if (failure === "mismatched handle") {
			f.store.findCredential.mockReturnValue({ ...credential, userHandle: new Uint8Array(32) });
		}
		if (failure === "missing handle") f.webauthn.parseAssertion.mockReturnValue(undefined);
		await f.begin();
		const attemptConsumed = failure !== "missing handle";
		await expect(f.finish()).rejects.toMatchObject({ code: "verification" });
		if (attemptConsumed) await expect(f.finish()).rejects.toMatchObject({ code: "attempt" });
		expect(f.webauthn.verifyAuthentication).not.toHaveBeenCalled();
		expect(f.issue).not.toHaveBeenCalled();
	},
);

test("rejects failed verification before updating storage", async () => {
	const f = fixture();
	f.webauthn.verifyAuthentication.mockRejectedValue(new Error("SDK diagnostic"));
	await f.begin();
	await expect(f.finish()).rejects.toThrow("Passkey verification failed.");
	expect(f.store.updateCounter).not.toHaveBeenCalled();
	expect(f.issue).not.toHaveBeenCalled();
});

test("rejects a stale counter update", async () => {
	const f = fixture();
	f.store.updateCounter.mockReturnValue(false);
	await f.begin();
	await expect(f.finish()).rejects.toMatchObject({ code: "verification" });
	expect(f.issue).not.toHaveBeenCalled();
});

test.each(["findCredential", "updateCounter"] as const)(
	"reports storage failure during %s without issuing a session",
	async (operation) => {
		const f = fixture();
		f.store[operation].mockImplementation(() => {
			throw new Error("Storage diagnostic");
		});
		await f.begin();
		await expect(f.finish()).rejects.toThrow("Passkey sign-in is unavailable.");
		expect(f.issue).not.toHaveBeenCalled();
	},
);

test("rejects an owner removed from the current allowlist during verification", async () => {
	const f = fixture();
	f.webauthn.verifyAuthentication.mockImplementation(async () => {
		f.config.getAuthConfig()?.github.allowedUsers.splice(0);
		return 7;
	});
	await f.begin();
	await expect(f.finish()).rejects.toMatchObject({ code: "verification" });
	expect(f.issue).toHaveBeenCalledExactlyOnceWith(credential.githubUsername);
});
