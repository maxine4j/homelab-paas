import { WebAuthnError, type RegistrationResponseJSON, type startRegistration } from "@simplewebauthn/browser";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";

import { AuthSettingsView, enrollPasskey } from "./auth-settings.tsx";

const actions = { create: () => {}, retry: () => {}, load: "ready" } as const;
const account = { githubUsername: "octocat", passkeys: [] };
const ready = { ...account, enrollment: { state: "ready" } } as const;
const passkeys = "/api/ui/auth/passkeys";
const options = { challenge: "test-challenge" };
const credential = {
	id: "test-id",
	rawId: "test-id",
	type: "public-key",
	response: { clientDataJSON: "client-data", attestationObject: "attestation" },
	clientExtensionResults: {},
} satisfies RegistrationResponseJSON;

test("only an eligible user with browser support is offered enrollment", () => {
	const readyHtml = renderToStaticMarkup(<AuthSettingsView settings={ready} supported {...actions} />);
	expect(readyHtml).toContain("Create passkey</button>");
	expect(readyHtml).toContain("GitHub account");
	expect(readyHtml).toContain('href="https://github.com/octocat">@octocat</a>');
	expect(readyHtml).toContain("No passkeys registered.");
	for (const [eligibility, supported, text] of [
		[ready.enrollment, false, "Use a browser that supports passkeys"],
		[{ state: "unavailable" }, true, "Passkey enrollment is unavailable"],
		[
			{ state: "github-required", githubLoginUrl: "https://auth.example.test/login/github" },
			false,
			'href="https://auth.example.test/login/github">Sign in with GitHub</a>',
		],
	] as const) {
		const html = renderToStaticMarkup(
			<AuthSettingsView
				settings={{
					...account,
					enrollment: eligibility,
					passkeys: [{ transports: ["usb"] }, { transports: [] }],
				}}
				supported={supported}
				{...actions}
			/>,
		);
		expect(html).toContain(text);
		expect(html).toContain("@octocat");
		expect(html).toContain("<li>Passkey 1 (USB)</li><li>Passkey 2</li>");
		expect(html).not.toContain("Create passkey</button>");
		if (eligibility.state === "github-required") expect(html).toContain("You’re already signed in.");
		else expect(html).not.toContain("Sign in with GitHub");
	}
});

test("loading and failure announce their state without offering GitHub authorization", () => {
	const loading = renderToStaticMarkup(<AuthSettingsView {...actions} load='pending' supported />);
	expect(loading).toContain('role="status">Loading account and passkey settings');
	expect(loading).not.toContain("Sign in with GitHub");

	const failed = renderToStaticMarkup(<AuthSettingsView {...actions} load='failed' supported />);
	expect(failed).toContain('role="alert">Could not load account and passkey settings.');
	expect(failed).toContain("Retry</button>");
	expect(failed).not.toContain("Sign in with GitHub");
});

test("pending enrollment disables creation and announces progress", () => {
	const html = renderToStaticMarkup(
		<AuthSettingsView settings={ready} supported result={{ state: "pending" }} {...actions} />,
	);
	expect(html).toContain('disabled="">Create passkey</button>');
	expect(html).toContain('role="status">Creating passkey');
});

test("success and failure feedback allow another enrollment", () => {
	const success = renderToStaticMarkup(
		<AuthSettingsView settings={ready} supported result={{ state: "success" }} {...actions} />,
	);
	expect(success).toContain('role="status">Passkey created.');
	expect(success).not.toContain("disabled");
	const error = renderToStaticMarkup(
		<AuthSettingsView
			settings={ready}
			supported
			result={{ state: "error", message: "Passkey creation was cancelled. Try again." }}
			{...actions}
		/>,
	);
	expect(error).toContain('role="alert">Passkey creation was cancelled. Try again.');
	expect(error).not.toContain("disabled");
});

test("enrollment posts options, opens the explicit prompt, then waits for the committed response", async () => {
	let respondToVerification!: (response: Response) => void;
	const verify = new Promise<Response>((resolve) => {
		respondToVerification = resolve;
	});
	const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(options)).mockReturnValueOnce(verify);
	const prompt = vi.fn<typeof startRegistration>().mockResolvedValue(credential);
	const completed = vi.fn();
	const enrollment = enrollPasskey(new AbortController().signal, request, prompt).then(completed);
	await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
	expect(prompt).toHaveBeenCalledExactlyOnceWith({ optionsJSON: options });
	expect(request).toHaveBeenNthCalledWith(
		1,
		passkeys + "/options",
		expect.objectContaining({
			method: "POST",
			cache: "no-store",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: "{}",
		}),
	);
	expect(request).toHaveBeenNthCalledWith(
		2,
		passkeys + "/verify",
		expect.objectContaining({
			method: "POST",
			body: JSON.stringify(credential),
		}),
	);
	expect(completed).not.toHaveBeenCalled();
	respondToVerification(new Response(null, { status: 204 }));
	await enrollment;
	expect(completed).toHaveBeenCalledOnce();
});

test("browser cancellation skips verification and the next attempt starts with fresh options", async () => {
	const nextOptions = { challenge: "next-challenge" };
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json(options))
		.mockResolvedValueOnce(Response.json(nextOptions))
		.mockResolvedValueOnce(new Response(null, { status: 204 }));
	const prompt = vi
		.fn<typeof startRegistration>()
		.mockRejectedValueOnce(
			new WebAuthnError({
				code: "ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY",
				message: "private browser details",
				cause: new DOMException("cancelled", "NotAllowedError"),
			}),
		)
		.mockResolvedValueOnce(credential);
	const { signal } = new AbortController();
	await expect(enrollPasskey(signal, request, prompt)).rejects.toThrow("Passkey creation was cancelled. Try again.");
	expect(request).toHaveBeenCalledTimes(1);
	await expect(enrollPasskey(signal, request, prompt)).resolves.toBeUndefined();
	expect(prompt).toHaveBeenNthCalledWith(2, { optionsJSON: nextOptions });
});

test.each([
	[400, "Passkey enrollment expired or could not be verified. Try again."],
	[503, "Passkey enrollment is unavailable. Try again."],
	[200, "Could not confirm that the passkey was saved. Try again."],
])("verification status %s produces a safe retry message", async (status, message) => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json(options))
		.mockResolvedValueOnce(Response.json({ message: "private server details" }, { status }));
	const prompt = vi.fn<typeof startRegistration>().mockResolvedValue(credential);
	await expect(enrollPasskey(new AbortController().signal, request, prompt)).rejects.toThrow(message);
});
