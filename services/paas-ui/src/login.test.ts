import type { startAuthentication } from "@simplewebauthn/browser";
import { describe, expect, it, vi } from "vitest";

import { signInWithPasskey, signInDestination } from "./login.ts";

const management = "https://paas.internal.example.test";
const workload = "https://service.public.example.test";
const publicAuth = "https://auth.public.example.test";
const requestOptions = { challenge: "challenge", rpId: "example.test" };
const assertion = { id: "id", rawId: "id", type: "public-key", response: {}, clientExtensionResults: {} } as const;

describe("sign-in destinations", () => {
	it("preserves a hash inherited on the sign-in redirect when a destination has no fragment", () => {
		expect(signInDestination(new URL(`${management}/auth/login?redirect_uri=%2F%3Fq%3D1#/account`))).toBe(
			`${management}/?q=1#/account`,
		);
		expect(
			signInDestination(
				new URL(`${publicAuth}/auth/login?redirect_uri=${encodeURIComponent(workload + "/#view")}#other`),
			),
		).toBe(`${workload}/#view`);
		expect(signInDestination(new URL(`${management}/auth/login`))).toBe(`${management}/`);
	});
});

describe("passkey sign-in", () => {
	it("posts the intended destination and assertion and requires the returned destination to match", async () => {
		const destination = `${management}/#/account`;
		const request = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json(requestOptions))
			.mockResolvedValueOnce(Response.json({ redirectUri: "/#/account" }));
		const prompt = vi
			.fn<typeof startAuthentication>()
			.mockResolvedValue(assertion as Awaited<ReturnType<typeof startAuthentication>>);
		expect(await signInWithPasskey(destination, management, request, prompt)).toBe(destination);
		expect(prompt).toHaveBeenCalledWith({ optionsJSON: requestOptions });
		expect(request.mock.calls.map(([path, init]) => [path, init?.body])).toEqual([
			["/auth/passkey/options", JSON.stringify({ redirectUri: destination })],
			["/auth/passkey/verify", JSON.stringify(assertion)],
		]);
		request
			.mockResolvedValueOnce(Response.json(requestOptions))
			.mockResolvedValueOnce(Response.json({ redirectUri: "https://attacker.example.test/" }));
		await expect(signInWithPasskey(destination, management, request, prompt)).rejects.toThrow(
			"Invalid sign-in destination.",
		);
	});

	it("returns browser cancellation and server failures without trying another sign-in method", async () => {
		const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(requestOptions));
		const prompt = vi
			.fn<typeof startAuthentication>()
			.mockRejectedValue(new DOMException("Cancelled", "NotAllowedError"));
		await expect(signInWithPasskey(`${workload}/`, publicAuth, request, prompt)).rejects.toThrow(
			"Passkey sign-in was cancelled.",
		);
		expect(request).toHaveBeenCalledTimes(1);
		request.mockResolvedValueOnce(
			Response.json({ message: "Too many requests. Try again shortly." }, { status: 429 }),
		);
		await expect(signInWithPasskey(`${workload}/`, publicAuth, request, prompt)).rejects.toThrow(
			"Too many requests.",
		);
		expect(prompt).toHaveBeenCalledTimes(1);
	});
});
