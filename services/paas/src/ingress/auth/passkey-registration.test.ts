import { expect, test, vi } from "vitest";

import type { IPasskeySessionService } from "./auth-service.ts";
import { PasskeyAttempts } from "./passkey-attempts.ts";
import { PasskeyRegistration } from "./passkey-registration.ts";
import type { IPasskeyStore } from "./passkey-store.ts";
import type { IPasskeyWebAuthn } from "./passkey-webauthn.ts";
import type { EnrollmentSession, PasskeyRegistrationResponse } from "./types.ts";

const origin = "https://example.test:8443";
const challenge = "challenge";
const response: PasskeyRegistrationResponse = {
	id: "Y3JlZGVudGlhbA",
	rawId: "Y3JlZGVudGlhbA",
	type: "public-key",
	clientExtensionResults: {},
	response: {
		clientDataJSON: Buffer.from(JSON.stringify({ challenge })).toString("base64url"),
		attestationObject: "YXR0ZXN0YXRpb24",
	},
};
const githubSession = { userId: "Octocat", sessionId: "session" };
const credential = { id: "credential", publicKey: new Uint8Array([1]), counter: 0, transports: ["internal"] };

const fixture = () => {
	let now = 0;
	const verifyEnrollmentSession = vi.fn<IPasskeySessionService["verifyEnrollmentSession"]>((token) => {
		if (token === "github") return githubSession;
		if (token === "swapped") return { ...githubSession, sessionId: "different" };
		return undefined;
	});
	const store = {
		getOrCreateUserHandle: vi.fn<IPasskeyStore["getOrCreateUserHandle"]>(() => new Uint8Array(32)),
		listCredentialIds: vi.fn<IPasskeyStore["listCredentialIds"]>(() => ["existing"]),
		registerCredential: vi.fn<IPasskeyStore["registerCredential"]>(() => true),
	};
	const webauthn = {
		generateRegistration: vi.fn<IPasskeyWebAuthn["generateRegistration"]>().mockResolvedValue({ challenge }),
		verifyRegistration: vi.fn<IPasskeyWebAuthn["verifyRegistration"]>().mockResolvedValue(credential),
	};
	const service = new PasskeyRegistration(
		{ rpId: "example.test", origin },
		{ verifyEnrollmentSession },
		store,
		webauthn,
		new PasskeyAttempts<EnrollmentSession>(() => now),
	);
	return {
		begin: (token = "github", requestOrigin = origin) => service.begin(token, requestOrigin),
		finish: (token = "github", requestOrigin = origin) =>
			service.finish(token, requestOrigin, { challenge, response }),
		store,
		webauthn,
		verifyEnrollmentSession,
		expire: () => {
			now = 300_000;
		},
	};
};

test("uses the stable handle and existing IDs, then inserts only the verified credential", async () => {
	const { begin, finish, webauthn, store } = fixture();
	expect(await begin()).toEqual({ challenge });
	expect(store.getOrCreateUserHandle).toHaveBeenCalledWith("Octocat");
	expect(store.listCredentialIds).toHaveBeenCalledWith("Octocat");
	expect(webauthn.generateRegistration).toHaveBeenCalledWith({
		rpId: "example.test",
		username: "Octocat",
		userHandle: new Uint8Array(32),
		excludedCredentialIds: ["existing"],
	});
	await finish();
	expect(webauthn.verifyRegistration).toHaveBeenCalledWith({ rpId: "example.test", origin, challenge, response });
	expect(store.registerCredential).toHaveBeenCalledExactlyOnceWith({ ...credential, githubUsername: "Octocat" });
});

test("requires an eligible GitHub session and the exact origin for both steps", async () => {
	const { begin, finish, store, webauthn } = fixture();
	for (const token of ["passkey", "legacy", "removed"]) {
		await expect(begin(token)).rejects.toThrow("Sign in with GitHub");
	}
	await expect(begin("github", "https://example.test")).rejects.toThrow("management origin");
	expect(store.getOrCreateUserHandle).not.toHaveBeenCalled();
	await begin();
	for (const token of ["passkey", "legacy", "removed"]) {
		await expect(finish(token)).rejects.toThrow("Sign in with GitHub");
	}
	await expect(finish("github", "https://auth.example.test:8443")).rejects.toThrow("management origin");
	await expect(finish("swapped")).rejects.toThrow("Start passkey enrollment again");
	expect(webauthn.verifyRegistration).not.toHaveBeenCalled();
	await finish();
});

test("rejects expired attempts and consumes before awaiting verification", async () => {
	const expired = fixture();
	await expired.begin();
	expired.expire();
	await expect(expired.finish()).rejects.toThrow("Start passkey enrollment again");
	expect(expired.webauthn.verifyRegistration).not.toHaveBeenCalled();
	const fresh = fixture();
	await fresh.begin();
	const result = await Promise.allSettled([fresh.finish(), fresh.finish()]);
	expect(result.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
	expect(fresh.store.registerCredential).toHaveBeenCalledTimes(1);
});

test("rechecks enrollment eligibility after asynchronous verification", async () => {
	const { begin, finish, store, verifyEnrollmentSession } = fixture();
	await begin();
	const pending = finish();
	verifyEnrollmentSession.mockReturnValue(undefined);
	await expect(pending).rejects.toThrow("Sign in with GitHub");
	expect(store.registerCredential).not.toHaveBeenCalled();
});

test("consumes failures without inserting an unverified credential", async () => {
	const { begin, finish, webauthn, store } = fixture();
	webauthn.verifyRegistration.mockRejectedValueOnce(new Error("sensitive verification details"));
	await begin();
	await expect(finish()).rejects.toThrow("Passkey verification failed.");
	await expect(finish()).rejects.toThrow("Start passkey enrollment again");
	await begin();
	webauthn.verifyRegistration.mockResolvedValueOnce(undefined);
	await expect(finish()).rejects.toThrow("Passkey verification failed.");
	expect(store.registerCredential).not.toHaveBeenCalled();
});

test("reports storage errors and duplicate IDs without claiming success", async () => {
	const { begin, finish, webauthn, store } = fixture();
	store.getOrCreateUserHandle.mockImplementationOnce(() => {
		throw new Error("private database path");
	});
	await expect(begin()).rejects.toThrow("Passkey enrollment is unavailable.");
	expect(webauthn.generateRegistration).not.toHaveBeenCalled();
	await begin();
	store.registerCredential.mockImplementationOnce(() => {
		throw new Error("private database path");
	});
	await expect(finish()).rejects.toThrow("Passkey enrollment is unavailable.");
	await expect(finish()).rejects.toThrow("Start passkey enrollment again");
	await begin();
	store.registerCredential.mockReturnValueOnce(false);
	await expect(finish()).rejects.toThrow("This passkey is already enrolled.");
});
