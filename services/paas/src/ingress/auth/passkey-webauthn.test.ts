import { createHash, generateKeyPairSync, sign } from "node:crypto";

import type {
	generateRegistrationOptions,
	verifyRegistrationResponse,
	WebAuthnCredential,
} from "@simplewebauthn/server";
import { expect, test, vi } from "vitest";

import { parsePasskeyRegistration, PasskeyWebAuthn } from "./passkey-webauthn.ts";
import type { PasskeyAuthenticationVerification, PasskeyRegistrationResponse } from "./types.ts";

const challenge = "server-generated-challenge";
const response: PasskeyRegistrationResponse = {
	id: "Y3JlZGVudGlhbA",
	rawId: "Y3JlZGVudGlhbA",
	type: "public-key",
	clientExtensionResults: {},
	response: {
		clientDataJSON: Buffer.from(JSON.stringify({ challenge })).toString("base64url"),
		attestationObject: "YXR0ZXN0YXRpb24",
		transports: ["internal"],
	},
};
const verification = {
	rpId: "example.test",
	origin: "https://example.test:8443",
	challenge,
	response,
};

test("generates browser options for a discoverable and user-verified credential", async () => {
	const sdk = new PasskeyWebAuthn();
	const userHandle = new Uint8Array(32);
	const options = await sdk.generateRegistration({
		rpId: "example.test",
		username: "Octocat",
		userHandle,
		excludedCredentialIds: ["Y3JlZGVudGlhbA"],
	});
	expect(options.challenge).toBeTruthy();
	expect(options).toMatchObject({
		rp: { id: "example.test" },
		user: { id: Buffer.from(userHandle).toString("base64url"), name: "Octocat" },
		excludeCredentials: [{ id: "Y3JlZGVudGlhbA", type: "public-key" }],
		attestation: "none",
		authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
	});
});

test("requires verification against the exact server challenge, origin and RP ID", async () => {
	const credential = {
		id: response.id,
		publicKey: new Uint8Array([42]),
		counter: 0,
		transports: ["internal"],
	} satisfies WebAuthnCredential;
	const verify = vi.fn<typeof verifyRegistrationResponse>().mockResolvedValue({
		verified: true,
		registrationInfo: {
			credential,
			fmt: "none",
			aaguid: "00000000-0000-0000-0000-000000000000",
			credentialType: "public-key",
			attestationObject: new Uint8Array(),
			userVerified: true,
			credentialDeviceType: "multiDevice",
			credentialBackedUp: false,
			origin: verification.origin,
			rpID: verification.rpId,
		},
	});
	const sdk = new PasskeyWebAuthn({
		generateRegistrationOptions: vi.fn<typeof generateRegistrationOptions>(),
		verifyRegistrationResponse: verify,
	});
	expect(await sdk.verifyRegistration(verification)).toEqual(credential);
	expect(verify).toHaveBeenCalledExactlyOnceWith({
		response,
		expectedChallenge: verification.challenge,
		expectedOrigin: verification.origin,
		expectedRPID: verification.rpId,
		requireUserVerification: true,
	});
	verify.mockResolvedValueOnce({ verified: false });
	expect(await sdk.verifyRegistration(verification)).toBeUndefined();
});

test("parses the registration challenge with its validated response", () => {
	expect(parsePasskeyRegistration({ ...response, extra: true })).toEqual({ challenge, response });
	expect(parsePasskeyRegistration({ ...response, response: {} })).toBeUndefined();
	expect(parsePasskeyRegistration({ ...response, rawId: "b3RoZXI" })).toBeUndefined();
});

const authOrigin = "https://auth.example.test:8443";
const rpId = "example.test";

const signedAssertion = (
	actualOrigin = authOrigin,
	actualRpId = rpId,
	flags = 0x05,
	counter = 0,
): PasskeyAuthenticationVerification => {
	const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const { x, y } = publicKey.export({ format: "jwk" });
	if (!x || !y) throw new Error("Missing test key coordinates");
	// COSE ES256 key map with P-256 coordinates.
	const coseKey = Buffer.concat([
		Buffer.from("a5010203262001215820", "hex"),
		Buffer.from(x, "base64url"),
		Buffer.from("225820", "hex"),
		Buffer.from(y, "base64url"),
	]);
	const userHandle = new Uint8Array(32);
	const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", origin: actualOrigin, challenge }));
	const authenticatorData = Buffer.alloc(37);
	createHash("sha256").update(actualRpId).digest().copy(authenticatorData);
	authenticatorData.writeUInt8(flags, 32);
	authenticatorData.writeUInt32BE(counter, 33);
	const signatureBase = Buffer.concat([authenticatorData, createHash("sha256").update(clientData).digest()]);
	return {
		rpId,
		origin: authOrigin,
		challenge,
		credential: { id: response.id, publicKey: coseKey, counter: 0, githubUsername: "Alice", userHandle },
		assertion: {
			id: response.id,
			rawId: response.id,
			type: "public-key",
			response: {
				clientDataJSON: clientData.toString("base64url"),
				authenticatorData: authenticatorData.toString("base64url"),
				signature: sign("sha256", signatureBase, privateKey).toString("base64url"),
				userHandle: Buffer.from(userHandle).toString("base64url"),
			},
		},
	};
};

test("generates authentication options without a credential allowlist and with required user verification", async () => {
	const options = await new PasskeyWebAuthn().generateAuthentication(rpId);
	expect(options.challenge).toBeTruthy();
	expect(options).toMatchObject({ rpId, userVerification: "required" });
	expect(options).toHaveProperty("allowCredentials", undefined);
});

test("requires a user handle and matching credential IDs in the browser assertion", () => {
	const sdk = new PasskeyWebAuthn();
	const { assertion } = signedAssertion();
	expect(sdk.parseAssertion(assertion)).toEqual({ challenge, response: assertion });
	expect(
		sdk.parseAssertion({ ...assertion, response: { ...assertion.response, userHandle: undefined } }),
	).toBeUndefined();
	expect(sdk.parseAssertion({ ...assertion, rawId: "b3RoZXI" })).toBeUndefined();
});

test.each([0, 9])("verifies a signed assertion with counter %i", async (counter) => {
	await expect(
		new PasskeyWebAuthn().verifyAuthentication(signedAssertion(authOrigin, rpId, 0x05, counter)),
	).resolves.toBe(counter);
});

test("rejects a signed assertion with a different origin port, RP ID, or challenge", async () => {
	const sdk = new PasskeyWebAuthn();
	await expect(sdk.verifyAuthentication(signedAssertion("https://auth.example.test"))).rejects.toThrow(/origin/i);
	await expect(sdk.verifyAuthentication(signedAssertion(authOrigin, "other.example.test"))).rejects.toThrow(/RP ID/i);
	await expect(sdk.verifyAuthentication({ ...signedAssertion(), challenge: "different" })).rejects.toThrow(
		/challenge/i,
	);
});

test("rejects a signed assertion without user verification", async () => {
	await expect(new PasskeyWebAuthn().verifyAuthentication(signedAssertion(authOrigin, rpId, 0x01))).rejects.toThrow(
		/user verification/i,
	);
});

test("rejects an assertion signed by a different key", async () => {
	const input = signedAssertion();
	await expect(
		new PasskeyWebAuthn().verifyAuthentication({
			...input,
			credential: signedAssertion().credential,
		}),
	).resolves.toBeUndefined();
});
