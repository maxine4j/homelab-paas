import { maxPasskeyDestinationLength, type UiSetupOptionsRequest } from "@homelab-paas/shared-contracts";
import {
	browserSupportsWebAuthn,
	startAuthentication,
	type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";

import { createPasskey, passkeyCancelled, readAuthStatus, requestAuth } from "./auth-api.ts";

export const signInDestination = (page: URL): string => {
	const target = page.searchParams.get("redirect_uri") ?? "/";
	const destination = new URL(target.includes("#") ? target : target + page.hash, page.origin);
	if (destination.protocol !== "https:" || destination.username || destination.password) {
		throw new Error("Invalid sign-in destination.");
	}
	return destination.href;
};

export const signInWithPasskey = async (
	destination: string,
	origin: string,
	request: typeof fetch = fetch,
	prompt: typeof startAuthentication = startAuthentication,
): Promise<string> => {
	if (destination.length > maxPasskeyDestinationLength) throw new Error("The sign-in destination is too long.");
	const response = await requestAuth(
		"/auth/passkey/options",
		{
			method: "POST",
			body: { redirectUri: destination },
		},
		request,
	);
	const optionsJSON: PublicKeyCredentialRequestOptionsJSON = await response.json();
	const assertion = await prompt({ optionsJSON }).catch((error: unknown) => {
		if (passkeyCancelled(error)) throw new Error("Passkey sign-in was cancelled. Try again.");
		throw new Error("Could not use that passkey. Try again.");
	});
	const verified = await requestAuth("/auth/passkey/verify", { method: "POST", body: assertion }, request);
	const result: unknown = await verified.json();
	if (
		!result
		|| typeof result !== "object"
		|| !("redirectUri" in result)
		|| typeof result.redirectUri !== "string"
		|| new URL(result.redirectUri, origin).href !== destination
	) {
		throw new Error("Invalid sign-in destination.");
	}
	return destination;
};

const mount = () => {
	const heading = document.querySelector<HTMLHeadingElement>("h1");
	const setup = document.querySelector<HTMLFormElement>("#setup");
	const setupButton = document.querySelector<HTMLButtonElement>("#create-passkey");
	const signIn = document.querySelector<HTMLButtonElement>("#passkey-login");
	const retry = document.querySelector<HTMLButtonElement>("#retry");
	const status = document.querySelector<HTMLParagraphElement>("#login-status");
	if (!heading || !setup || !setupButton || !signIn || !retry || !status) return;

	const page = new URL(location.href);
	const supported = browserSupportsWebAuthn();
	const refresh = async () => {
		retry.hidden = true;
		status.textContent = "Checking sign-in status…";
		try {
			const state = await readAuthStatus();
			if (state.state === "authenticated") {
				location.replace(signInDestination(page));
				return;
			}
			const needsSetup = state.state === "setup";
			heading.textContent = needsSetup ? "Set up Homelab PaaS" : "Sign in to Homelab PaaS";
			document.title = `${needsSetup ? "Setup" : "Sign in"} · Homelab PaaS`;
			setup.hidden = !needsSetup;
			signIn.hidden = needsSetup;
			setupButton.disabled = !supported;
			signIn.disabled = !supported;
			status.textContent = supported ? "" : "Use a browser that supports passkeys to continue.";
		} catch {
			status.textContent = "Could not check sign-in status. Try again.";
			retry.hidden = false;
		}
	};
	setup.addEventListener("submit", (event) => {
		event.preventDefault();
		if (setupButton.disabled) return;
		const fields = new FormData(setup);
		const body = {
			code: String(fields.get("code") ?? ""),
			username: String(fields.get("username") ?? ""),
			email: String(fields.get("email") ?? ""),
		} satisfies UiSetupOptionsRequest;
		setupButton.disabled = true;
		status.textContent = "Creating your passkey…";
		void createPasskey("/auth/setup", body).then(
			() => location.replace("/"),
			(error: unknown) => {
				setupButton.disabled = false;
				status.textContent = error instanceof Error ? error.message : "Could not complete setup. Try again.";
			},
		);
	});
	signIn.addEventListener("click", () => {
		if (signIn.disabled) return;
		signIn.disabled = true;
		status.textContent = "Waiting for your passkey…";
		void Promise.resolve()
			.then(() => signInWithPasskey(signInDestination(page), page.origin))
			.then(
				(destination) => location.replace(destination),
				(error: unknown) => {
					signIn.disabled = false;
					status.textContent = error instanceof Error ? error.message : "Could not sign in. Try again.";
				},
			);
	});
	retry.addEventListener("click", () => void refresh());
	void refresh();
};

if (typeof document !== "undefined") mount();
