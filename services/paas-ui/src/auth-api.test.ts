import type { RegistrationResponseJSON, startRegistration } from "@simplewebauthn/browser";
import { expect, test, vi } from "vitest";

import { createPasskey, removeAccountPasskey, signOut } from "./auth-api.ts";

const profile = { code: "single-use-code", username: "owner", email: "owner@example.test" };
const credential = {
	id: "credential",
	rawId: "credential",
	type: "public-key",
	clientExtensionResults: {},
	response: { clientDataJSON: "client", attestationObject: "attestation" },
} satisfies RegistrationResponseJSON;

test("uses the code only in setup options and submits only the verified credential payload", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ challenge: "challenge" }))
		.mockResolvedValueOnce(new Response(null, { status: 204 }));
	const prompt = vi.fn<typeof startRegistration>().mockResolvedValue(credential);
	await createPasskey("/auth/setup", profile, undefined, request, prompt);
	expect(request.mock.calls.map(([path, init]) => [path, init?.method, init?.body])).toEqual([
		["/auth/setup/options", "POST", JSON.stringify(profile)],
		["/auth/setup/verify", "POST", JSON.stringify(credential)],
	]);
});

test("shows last-passkey protection and uses the same-origin logout path", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(
			Response.json({ message: "Keep at least one passkey on your account." }, { status: 409 }),
		)
		.mockResolvedValueOnce(new Response(null, { status: 204 }));
	const signal = new AbortController().signal;
	await expect(removeAccountPasskey("credential", signal, request)).rejects.toThrow("Keep at least one passkey");
	await signOut(signal, request);
	expect(request.mock.calls.map(([path, init]) => [path, init?.method, init?.credentials])).toEqual([
		["/api/ui/account/passkeys/credential", "DELETE", "same-origin"],
		["/auth/logout", "POST", "same-origin"],
	]);
});
