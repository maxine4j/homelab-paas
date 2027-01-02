import type { UiAccount, UiAuthStatus } from "@homelab-paas/shared-contracts";
import { startRegistration, type PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";

const accountPath = "/api/ui/account";

interface AuthRequest {
	method?: "GET" | "POST" | "DELETE";
	body?: object;
	signal?: AbortSignal;
}

export const requestAuth = async (
	path: string,
	{ method = "GET", body, signal }: AuthRequest,
	request: typeof fetch,
): Promise<Response> => {
	const timeout = AbortSignal.timeout(10_000);
	const response = await request(path, {
		method,
		cache: "no-store",
		redirect: "error",
		credentials: "same-origin",
		headers: body ? { "content-type": "application/json" } : undefined,
		body: body ? JSON.stringify(body) : undefined,
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	}).catch(() => {
		throw new Error("Could not reach the control plane. Try again.");
	});
	if (response.ok) return response;
	const data: unknown = await response.json().catch(() => undefined);
	const message = data && typeof data === "object" && "message" in data ? data.message : undefined;
	throw new Error(
		typeof message === "string" && message.length <= 256 ? message : "Authentication request failed. Try again.",
	);
};

export const readAuthStatus = async (request: typeof fetch = fetch): Promise<UiAuthStatus> =>
	(await requestAuth("/auth/status", {}, request)).json();

export const readAccount = async (signal: AbortSignal, request: typeof fetch = fetch): Promise<UiAccount> =>
	(await requestAuth(accountPath, { signal }, request)).json();

export const removeAccountPasskey = async (
	id: string,
	signal: AbortSignal,
	request: typeof fetch = fetch,
): Promise<void> => {
	await requestAuth(`${accountPath}/passkeys/${encodeURIComponent(id)}`, { method: "DELETE", signal }, request);
};

export const signOut = async (signal: AbortSignal, request: typeof fetch = fetch): Promise<void> => {
	await requestAuth("/auth/logout", { method: "POST", body: {}, signal }, request);
};

export const passkeyCancelled = (error: unknown): boolean => {
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	return cause instanceof Error && (cause.name === "NotAllowedError" || cause.name === "AbortError");
};

export const createPasskey = async (
	path: "/auth/setup" | "/api/ui/account/passkeys",
	body: object,
	signal?: AbortSignal,
	request: typeof fetch = fetch,
	prompt: typeof startRegistration = startRegistration,
): Promise<void> => {
	const response = await requestAuth(`${path}/options`, { method: "POST", body, signal }, request);
	const optionsJSON: PublicKeyCredentialCreationOptionsJSON = await response.json();
	signal?.throwIfAborted();
	const credential = await prompt({ optionsJSON }).catch((error: unknown) => {
		if (passkeyCancelled(error)) throw new Error("Passkey creation was cancelled. Try again.");
		throw new Error("Could not create a passkey. Try again or use a different authenticator.");
	});
	signal?.throwIfAborted();
	await requestAuth(`${path}/verify`, { method: "POST", body: credential, signal }, request);
};
