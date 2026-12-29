import { maxPasskeyDestinationLength } from "@homelab-paas/shared-contracts";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";

interface LoginControls {
	github: { href: string };
	passkey: { disabled: boolean };
	status: { textContent: string | null };
}

interface LoginDependencies {
	supported: boolean;
	request: typeof fetch;
	prompt: typeof startAuthentication;
	navigate: (destination: string) => void;
}

const post = async (request: typeof fetch, action: "options" | "verify", body: object): Promise<Response> => {
	const response = await request(`/auth/passkey/${action}`, {
		method: "POST",
		credentials: "same-origin",
		cache: "no-store",
		redirect: "error",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(10000),
	});
	if (!response.ok) throw new Error("Passkey request failed");
	return response;
};

export const connectLoginChooser = (
	{ github, passkey, status }: LoginControls,
	location: { href: string; hash: string },
	{ supported, request, prompt, navigate }: LoginDependencies,
): (() => Promise<void>) => {
	const githubUrl = new URL(github.href, location.href);
	const target = githubUrl.searchParams.get("redirect_uri");
	if (!target) {
		status.textContent = "Open the page you want to sign in to and try again.";
		return async () => {};
	}
	// HTTP requests omit fragments, but the browser inherits them on the redirect here.
	const redirectUri = new URL(target.includes("#") ? target : target + location.hash).href;
	if (redirectUri !== target) {
		githubUrl.searchParams.set("redirect_uri", redirectUri);
		github.href = githubUrl.href;
	}
	if (redirectUri.length > maxPasskeyDestinationLength) {
		status.textContent = "This destination is too long for passkey sign-in. Continue with GitHub.";
		return async () => {};
	}
	if (!supported) {
		status.textContent = "This browser does not support passkeys. Continue with GitHub.";
		return async () => {};
	}
	passkey.disabled = false;

	return async () => {
		if (passkey.disabled) return;
		passkey.disabled = true;
		status.textContent = "Signing in with a passkey…";
		try {
			const response = await post(request, "options", { redirectUri });
			const optionsJSON: PublicKeyCredentialRequestOptionsJSON = await response.json();
			const assertion = await prompt({ optionsJSON });
			const verified = await post(request, "verify", assertion);
			const result: unknown = await verified.json();
			if (
				!result
				|| typeof result !== "object"
				|| !("redirectUri" in result)
				|| typeof result.redirectUri !== "string"
			) {
				throw new Error("Missing sign-in destination");
			}
			const destination = new URL(result.redirectUri);
			if (destination.protocol !== "https:" || destination.username || destination.password) {
				throw new Error("Invalid sign-in destination");
			}
			navigate(destination.href);
		} catch (error) {
			const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
			const cancelled =
				cause instanceof Error && (cause.name === "NotAllowedError" || cause.name === "AbortError");
			status.textContent = cancelled
				? "Passkey sign-in was cancelled. Try again or continue with GitHub."
				: "Could not sign in with a passkey. Try again or continue with GitHub.";
			passkey.disabled = false;
		}
	};
};

if (typeof document !== "undefined") {
	const github = document.querySelector<HTMLAnchorElement>("#github-login");
	const passkey = document.querySelector<HTMLButtonElement>("#passkey-login");
	const status = document.querySelector("#login-status");
	if (github && passkey && status) {
		const signIn = connectLoginChooser({ github, passkey, status }, location, {
			supported: browserSupportsWebAuthn(),
			request: (input, init) => fetch(input, init),
			prompt: startAuthentication,
			navigate: (destination) => location.assign(destination),
		});
		passkey.addEventListener("click", () => void signIn());
	}
}
