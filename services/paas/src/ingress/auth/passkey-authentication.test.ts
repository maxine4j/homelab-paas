import { expect, test, vi } from "vitest";

import type { IAuthStore } from "./auth-store.ts";
import { PasskeyAttempts } from "./passkey-attempts.ts";
import { PasskeyAuthentication } from "./passkey-authentication.ts";
import { PasskeyLoginRateLimit } from "./passkey-login-rate-limit.ts";
import type { IPasskeyAuthenticationWebAuthn } from "./passkey-webauthn.ts";
import type { AuthScope, IssuedAuthSession, PasskeyAssertion, StoredPasskeyCredential } from "./types.ts";

const rpId = "example.test";
const scope = { origin: "https://auth.public.example.test", audience: "public" } satisfies AuthScope;
const redirectUri = "https://demo.public.example.test/path?key=value";
const nonce = "cookie-nonce";
const address = "192.0.2.1";
const options = { challenge: "challenge" };
const credential = {
	id: "Y3JlZGVudGlhbA",
	user: { id: "user-id", username: "alice", email: "alice@example.test", role: "admin" },
	userHandle: new Uint8Array(32).fill(42),
	publicKey: Uint8Array.of(1),
	counter: 0,
} satisfies StoredPasskeyCredential;
const assertion = {
	id: credential.id,
	rawId: credential.id,
	type: "public-key",
	response: {
		clientDataJSON: "Y2xpZW50",
		authenticatorData: "YXV0aA",
		signature: "c2ln",
		userHandle: Buffer.from(credential.userHandle).toString("base64url"),
	},
} satisfies PasskeyAssertion;
const session = {
	id: "session-id",
	token: "session-token",
	user: credential.user,
	audience: scope.audience,
	expiresAt: 1,
} satisfies IssuedAuthSession;

const fixture = () => {
	let now = 0;
	const generateNonce = vi.fn(() => nonce);
	const store = {
		findCredential: vi.fn<IAuthStore["findCredential"]>(() => credential),
		authenticateCredential: vi.fn<IAuthStore["authenticateCredential"]>(() => session),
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
		rpId,
		store,
		webauthn,
		new PasskeyAttempts(() => now),
		new PasskeyLoginRateLimit(() => now),
		generateNonce,
	);
	return {
		service,
		store,
		webauthn,
		generateNonce,
		begin: (previousNonce?: string) => service.begin(scope, redirectUri, address, previousNonce),
		finish: () => service.finish(scope, nonce, assertion, () => true),
		expire: () => {
			now += 300_000;
		},
	};
};

test.each([0, 7])("issues the correct audience session and verified counter %i", async (counter) => {
	const f = fixture();
	f.webauthn.verifyAuthentication.mockResolvedValue(counter);
	expect(await f.begin()).toEqual({ options, nonce });
	expect(await f.finish()).toEqual({ session, redirectUri });
	expect(f.store.authenticateCredential).toHaveBeenCalledExactlyOnceWith(credential.id, 0, counter, "public");
	expect(f.webauthn.verifyAuthentication).toHaveBeenCalledExactlyOnceWith({
		rpId,
		origin: scope.origin,
		challenge: options.challenge,
		assertion,
		credential,
	});
});

test("binds to the initiating scope and consumes the attempt before awaiting verification", async () => {
	const f = fixture();
	await f.begin();
	await expect(
		f.service.finish({ ...scope, audience: "management" }, nonce, assertion, () => true),
	).rejects.toMatchObject({ code: "attempt" });
	await expect(
		f.service.finish({ ...scope, origin: "https://another.example.test" }, nonce, assertion, () => true),
	).rejects.toMatchObject({ code: "attempt" });
	expect(f.store.findCredential).not.toHaveBeenCalled();
	const first = f.finish();
	await expect(f.finish()).rejects.toMatchObject({ code: "attempt" });
	await expect(first).resolves.toEqual({ session, redirectUri });
	expect(f.store.authenticateCredential).toHaveBeenCalledTimes(1);
});

test("rejects an invalidated destination and mismatched credential user handle", async () => {
	const f = fixture();
	await f.begin();
	await expect(f.service.finish(scope, nonce, assertion, () => false)).rejects.toMatchObject({
		code: "verification",
	});
	await f.begin();
	f.store.findCredential.mockReturnValue({ ...credential, userHandle: new Uint8Array(32) });
	await expect(f.finish()).rejects.toMatchObject({ code: "verification" });
	expect(f.store.authenticateCredential).not.toHaveBeenCalled();
});

test("rotates a live attempt and ignores its old assertion without consuming the new challenge", async () => {
	const f = fixture();
	await f.begin();
	f.generateNonce.mockReturnValueOnce("new-nonce");
	f.webauthn.generateAuthentication.mockResolvedValueOnce({ challenge: "new-challenge" });
	await f.begin(nonce);
	await expect(f.finish()).rejects.toMatchObject({ code: "attempt" });
	await expect(f.service.finish(scope, "new-nonce", assertion, () => true)).rejects.toMatchObject({
		code: "attempt",
	});
	f.webauthn.parseAssertion.mockReturnValueOnce({ challenge: "new-challenge", response: assertion });
	await expect(f.service.finish(scope, "new-nonce", assertion, () => true)).resolves.toMatchObject({ redirectUri });
});

test("rate limits one peer and expires unused attempts", async () => {
	const f = fixture();
	for (let index = 0; index < 12; index++) {
		f.generateNonce.mockReturnValueOnce(String(index));
		await f.begin();
	}
	await expect(f.begin()).rejects.toMatchObject({ code: "rateLimit" });
	await expect(f.service.begin(scope, redirectUri, "192.0.2.2")).resolves.toMatchObject({ nonce });
	f.expire();
	await expect(f.finish()).rejects.toMatchObject({ code: "attempt" });
	await expect(f.begin()).resolves.toMatchObject({ nonce });
});
