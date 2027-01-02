import { describe, expect, it, vi } from "vitest";

import type { IAuthStore } from "./auth-store.ts";
import { PasskeyAttempts } from "./passkey-attempts.ts";
import { PasskeyRegistration } from "./passkey-registration.ts";
import type { IPasskeyWebAuthn } from "./passkey-webauthn.ts";
import type { AuthSession, IssuedAuthSession, PasskeyRegistrationResponse } from "./types.ts";

const origin = "https://paas.internal.example.test";
const challenge = "test-challenge";
const creation = {
	challenge,
	response: {
		id: "credential",
		rawId: "credential",
		type: "public-key",
		clientExtensionResults: {},
		response: { clientDataJSON: "client-data", attestationObject: "attestation" },
	} satisfies PasskeyRegistrationResponse,
};
const handle = new Uint8Array(32).fill(1);
const session = {
	id: "session-id",
	audience: "management",
	expiresAt: 1000,
	user: {
		id: Buffer.from(handle).toString("base64url"),
		username: "admin",
		email: "ops@example.test",
		role: "admin",
	},
} satisfies AuthSession;
const verified = { id: "credential", counter: 0, publicKey: Uint8Array.of(1) };
const request = { code: "test-code", username: session.user.username, email: session.user.email };

const fixture = () => {
	const store = {
		checkSetupCode: vi.fn<IAuthStore["checkSetupCode"]>(() => ({ state: "authorized", generation: "generation" })),
		completeSetup: vi.fn<IAuthStore["completeSetup"]>(
			() => ({ ...session, token: "token" }) satisfies IssuedAuthSession,
		),
		listPasskeys: vi.fn<IAuthStore["listPasskeys"]>(() => [{ id: "existing", createdAt: 1, transports: [] }]),
		addPasskey: vi.fn<IAuthStore["addPasskey"]>(() => true),
	};
	const webauthn = {
		generateRegistration: vi.fn<IPasskeyWebAuthn["generateRegistration"]>(async () => ({ challenge })),
		verifyRegistration: vi.fn<IPasskeyWebAuthn["verifyRegistration"]>(async () => verified),
	};
	const registration = new PasskeyRegistration(
		"example.test",
		store,
		webauthn,
		new PasskeyAttempts(() => 0),
		new PasskeyAttempts(() => 0),
		() => "setup-nonce",
		() => handle,
	);
	return { registration, store, webauthn };
};

describe("PasskeyRegistration", () => {
	it("binds setup to the checked generation, initiating browser and exact origin", async () => {
		const { registration, store, webauthn } = fixture();
		expect(await registration.beginSetup(origin, request)).toEqual({
			options: { challenge },
			nonce: "setup-nonce",
		});
		await expect(registration.finishSetup(origin, "other-nonce", creation, () => true)).rejects.toMatchObject({
			code: "attempt",
		});
		await expect(
			registration.finishSetup("https://auth.internal.example.test", "setup-nonce", creation, () => true),
		).rejects.toMatchObject({ code: "attempt" });
		expect(store.completeSetup).not.toHaveBeenCalled();
		expect(await registration.finishSetup(origin, "setup-nonce", creation, () => true)).toMatchObject(session);
		expect(store.completeSetup).toHaveBeenCalledWith({
			generation: "generation",
			username: request.username,
			email: request.email,
			userHandle: handle,
			credential: verified,
		});
		expect(webauthn.verifyRegistration).toHaveBeenCalledWith({ ...creation, origin, rpId: "example.test" });
		await expect(registration.finishSetup(origin, "setup-nonce", creation, () => true)).rejects.toMatchObject({
			code: "attempt",
		});
	});

	it("requires a valid setup code before generating options", async () => {
		const { registration, store, webauthn } = fixture();
		store.checkSetupCode.mockReturnValueOnce({ state: "invalid" }).mockReturnValueOnce({ state: "rate-limited" });
		await expect(registration.beginSetup(origin, request)).rejects.toMatchObject({ code: "code" });
		await expect(registration.beginSetup(origin, request)).rejects.toMatchObject({ code: "rateLimit" });
		expect(webauthn.generateRegistration).not.toHaveBeenCalled();
	});

	it("checks current setup authority again after WebAuthn verification", async () => {
		const { registration, store } = fixture();
		await registration.beginSetup(origin, request);
		await expect(registration.finishSetup(origin, "setup-nonce", creation, () => false)).rejects.toMatchObject({
			code: "attempt",
		});
		expect(store.completeSetup).not.toHaveBeenCalled();
	});

	it("binds account enrollment to a live management session", async () => {
		const { registration, store, webauthn } = fixture();
		await registration.beginAccount(origin, session);
		expect(webauthn.generateRegistration).toHaveBeenCalledWith({
			rpId: "example.test",
			username: session.user.username,
			userHandle: handle,
			excludedCredentialIds: ["existing"],
		});
		await expect(
			registration.finishAccount(origin, { ...session, id: "other-session" }, creation, () => true),
		).rejects.toMatchObject({ code: "attempt" });
		await expect(registration.finishAccount(origin, session, creation, () => false)).rejects.toMatchObject({
			code: "session",
		});
		expect(store.addPasskey).not.toHaveBeenCalled();
		await registration.beginAccount(origin, session);
		await registration.finishAccount(origin, session, creation, () => true);
		expect(store.addPasskey).toHaveBeenCalledWith(session.user.id, verified);
	});
});
