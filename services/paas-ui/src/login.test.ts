import type { AuthenticationResponseJSON } from "@simplewebauthn/browser";
import { describe, expect, it, vi } from "vitest";

import { connectLoginChooser } from "./login.ts";

const destination = "https://private.example.test:8443/version?q=one%20two";
const login = new URL("https://auth.example.test:8443/auth/login");
login.searchParams.set("redirect_uri", destination);
const options = { challenge: "challenge", rpId: "example.test", userVerification: "required" };
const assertion: AuthenticationResponseJSON = {
	id: "credential",
	rawId: "credential",
	type: "public-key",
	clientExtensionResults: {},
	response: { clientDataJSON: "data", authenticatorData: "authenticator", signature: "signature" },
};

const chooser = (supported = true, location = login) => {
	const controls = {
		github: { href: `/oauth/github/login${location.search}` },
		passkey: { disabled: true },
		status: { textContent: "" },
	};
	const request = vi.fn<typeof fetch>();
	const prompt = vi.fn().mockResolvedValue(assertion);
	const navigate = vi.fn<(url: string) => void>();
	const signIn = connectLoginChooser(controls, location, { supported, request, prompt, navigate });
	return { controls, request, prompt, navigate, signIn };
};

describe("login chooser", () => {
	it.each(["", "#/cluster/config", "#"])(
		"preserves the correct fragment for both providers (%s)",
		async (explicit) => {
			const location = new URL(login);
			location.searchParams.set("redirect_uri", destination + explicit);
			location.hash = "#/cluster/auth";
			const { controls, request, signIn } = chooser(true, location);
			const expected = destination + (explicit || location.hash);
			expect(new URL(controls.github.href, login).searchParams.get("redirect_uri")).toBe(expected);
			request.mockResolvedValueOnce(new Response(null, { status: 400 }));
			await signIn();
			const [, init] = request.mock.calls.at(0) ?? [];
			expect(JSON.parse(String(init?.body))).toEqual({ redirectUri: expected });
		},
	);

	it("links to same-origin GitHub OAuth and enables a supported passkey button", () => {
		const { controls, request, prompt } = chooser();
		const github = new URL(controls.github.href, login);
		expect(github.origin).toBe(login.origin);
		expect(github.pathname).toBe("/oauth/github/login");
		expect(github.searchParams.get("redirect_uri")).toBe(destination);
		expect(controls.passkey.disabled).toBe(false);
		expect(request).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
	});

	it("keeps GitHub available in unsupported browsers", async () => {
		const { controls, request, signIn } = chooser(false);
		expect(controls.passkey.disabled).toBe(true);
		expect(controls.status.textContent).toContain("browser");
		expect(controls.github.href).toContain("/oauth/github/login");
		await signIn();
		expect(request).not.toHaveBeenCalled();
	});

	it("shows the passkey length restriction when an inherited fragment exceeds the limit", async () => {
		const location = new URL(login);
		const target = destination.padEnd(4095, "a");
		location.searchParams.set("redirect_uri", target);
		expect(chooser(true, location).controls.passkey.disabled).toBe(false);
		location.hash = "#é";
		const { controls, request, signIn } = chooser(true, location);
		expect(controls.passkey.disabled).toBe(true);
		expect(controls.status.textContent).toContain("too long");
		expect(new URL(controls.github.href, login).searchParams.get("redirect_uri")).toBe(target + "#%C3%A9");
		await signIn();
		expect(request).not.toHaveBeenCalled();
	});

	it("requests a passkey once while pending and navigates to the server-returned destination", async () => {
		const { controls, request, prompt, navigate, signIn } = chooser();
		const returned = "https://example.test:8443/#/cluster/auth";
		request
			.mockResolvedValueOnce(Response.json(options))
			.mockResolvedValueOnce(Response.json({ redirectUri: returned }));
		const pending = signIn();
		expect(controls.passkey.disabled).toBe(true);
		expect(controls.status.textContent).toContain("Signing in");
		expect(controls.github.href).toContain("/oauth/github/login");
		await signIn();
		await pending;

		expect(request.mock.calls.map(([path, init]) => [path, init?.method, JSON.parse(String(init?.body))])).toEqual([
			["/auth/passkey/options", "POST", { redirectUri: destination }],
			["/auth/passkey/verify", "POST", assertion],
		]);
		expect(prompt).toHaveBeenCalledExactlyOnceWith({ optionsJSON: options });
		expect(navigate).toHaveBeenCalledExactlyOnceWith(returned);
	});

	it("allows retry after cancellation without submitting an assertion", async () => {
		const { controls, request, prompt, navigate, signIn } = chooser();
		request.mockResolvedValueOnce(Response.json(options));
		prompt.mockRejectedValueOnce(new Error("wrapped", { cause: new DOMException("closed", "NotAllowedError") }));
		await signIn();
		expect(controls.status.textContent).toContain("cancelled");
		expect(controls.passkey.disabled).toBe(false);
		expect(controls.github.href).toContain("/oauth/github/login");
		expect(request).toHaveBeenCalledTimes(1);
		expect(navigate).not.toHaveBeenCalled();
	});

	it.each([
		{ action: "options", failure: () => new Response("internal details", { status: 503 }) },
		{ action: "verify", failure: () => new Response("internal details", { status: 400 }) },
		{ action: "verify", failure: () => Response.json({ redirectUri: "javascript:alert(1)" }) },
	])("allows retry after failed $action", async ({ action, failure }) => {
		const { controls, request, navigate, signIn } = chooser();
		if (action === "verify") request.mockResolvedValueOnce(Response.json(options));
		request.mockResolvedValueOnce(failure());
		await signIn();
		expect(controls.status.textContent).toContain("Try again");
		expect(controls.status.textContent).not.toContain("internal details");
		expect(controls.passkey.disabled).toBe(false);
		expect(controls.github.href).toContain("/oauth/github/login");
		expect(navigate).not.toHaveBeenCalled();
	});
});
