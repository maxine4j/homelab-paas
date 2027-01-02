import type {
	IngressNetwork,
	UiManagementCutover,
	UiTailscaleStatus,
	UiConfigUpdate,
	UiEditableConfig,
	UiGitRefresh,
	UiAuthSettings,
	UiPaasReleaseTrack,
	UiPaasUpdateConflict,
	UiPaasUpdateHistory,
	UiSecrets,
	UiSecretsUpdate,
} from "@homelab-paas/shared-contracts";
import type { PublicKeyCredentialCreationOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/browser";

const passkeyPath = "/auth/passkeys";
const updatePath = "/api/ui/cluster/update";
const gatewayPath = "/api/ui/cluster/tailscale";
const cutoverPath = "/api/ui/cluster/management-cutover";

export async function readGatewayStatus(signal: AbortSignal): Promise<UiTailscaleStatus> {
	const response = await fetch(gatewayPath, {
		cache: "no-store",
		redirect: "error",
		credentials: "same-origin",
		signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
	});
	if (!response.ok)
		throw new Error("Gateway status is unavailable. Check management access and sign in again if needed.");
	return response.json();
}

async function postGatewayJson(path: string, body: object, request: typeof fetch = fetch): Promise<Response> {
	return request(path, {
		method: "POST",
		cache: "no-store",
		redirect: "error",
		credentials: "same-origin",
		headers: { "content-type": "application/json", "x-paas-config": "1" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(15_000),
	});
}

export async function submitGatewayAction(
	action: "enable" | "enroll" | "re-enroll",
	revision: string,
	authKey?: string,
): Promise<void> {
	const response = await postGatewayJson(`${gatewayPath}/${action}`, { revision, authKey });
	if (response.status !== 202) throw new Error("Gateway request declined. Refresh status before trying again.");
}

export async function prepareManagementCutover(
	revision: string,
	network: IngressNetwork,
): Promise<UiManagementCutover> {
	const response = await postGatewayJson(`${cutoverPath}/prepare`, { revision, network });
	if (!response.ok) throw new Error("Cutover is unavailable. Refresh gateway status and check the target listener.");
	return response.json();
}

export async function probeManagementCutover(attempt: UiManagementCutover): Promise<void> {
	const response = await fetch(attempt.probeUrl, {
		method: "POST",
		cache: "no-store",
		redirect: "error",
		credentials: "include",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ attemptId: attempt.attemptId }),
		signal: AbortSignal.timeout(8_000),
	});
	if (response.status !== 204) throw new Error("Probe rejected");
}

export async function applyManagementCutover(attemptId: string, request: typeof fetch = fetch): Promise<boolean> {
	const { status } = await postGatewayJson(`${cutoverPath}/apply`, { attemptId }, request);
	if (status === 202) return true;
	if ([400, 401, 403, 409, 413, 415].includes(status)) return false;
	throw new Error("Management cutover outcome is unknown.");
}

export const readPaasUpdateHistory = async (signal: AbortSignal): Promise<UiPaasUpdateHistory | undefined> => {
	const response = await fetch(`${updatePath}/history`, {
		cache: "no-store",
		credentials: "same-origin",
		signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
	});
	if (response.status === 401 || response.status === 404) return undefined;
	if (!response.ok) throw new Error("Update status is unavailable.");
	return response.json();
};

export const submitPaasUpdate = async (
	image: string,
	signal: AbortSignal,
	track: UiPaasReleaseTrack,
): Promise<{ attemptId: string } | UiPaasUpdateConflict> => {
	const response = await fetch(updatePath, {
		method: "POST",
		cache: "no-store",
		credentials: "same-origin",
		redirect: "error",
		headers: { "content-type": "application/json", "x-paas-update": "1" },
		body: JSON.stringify({ image, track }),
		signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
	});
	if (response.status === 409 || response.status === 202) return response.json();
	throw new Error("Could not confirm the update request.");
};

export const fetchAuthSettings = (signal: AbortSignal): Promise<UiAuthSettings> =>
	fetchUi<UiAuthSettings>(passkeyPath, signal, (url, options) => fetch(url, { ...options, redirect: "error" }));

const postPasskeyEnrollment = async (
	action: "options" | "verify",
	body: Record<string, never> | RegistrationResponseJSON,
	signal: AbortSignal,
	request: typeof fetch,
): Promise<Response> => {
	const response = await request(`/api/ui${passkeyPath}/${action}`, {
		method: "POST",
		cache: "no-store",
		credentials: "same-origin",
		redirect: "error",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
	}).catch(() => {
		throw new Error("Could not reach passkey enrollment. Check your connection and try again.");
	});
	if (response.ok) return response;
	switch (response.status) {
		case 400:
			if (action === "verify") throw new Error("Passkey enrollment expired or could not be verified. Try again.");
			break;
		case 401:
		case 403:
			throw new Error("Sign in with GitHub again to create a passkey.");
		case 409:
			throw new Error("This passkey is already enrolled. Choose a different authenticator.");
		case 429:
			throw new Error("Too many pending passkey enrollments. Try again in a few minutes.");
		case 503:
			throw new Error("Passkey enrollment is unavailable. Try again.");
	}
	throw new Error("Could not complete passkey enrollment. Try again.");
};

export const beginPasskeyEnrollment = async (
	signal: AbortSignal,
	request: typeof fetch = fetch,
): Promise<PublicKeyCredentialCreationOptionsJSON> => {
	const response = await postPasskeyEnrollment("options", {}, signal, request);
	return response.json().catch(() => {
		throw new Error("Could not load passkey options. Try again.");
	});
};

export const finishPasskeyEnrollment = async (
	credential: RegistrationResponseJSON,
	signal: AbortSignal,
	request: typeof fetch = fetch,
): Promise<void> => {
	const response = await postPasskeyEnrollment("verify", credential, signal, request);
	if (response.status !== 204) throw new Error("Could not confirm that the passkey was saved. Try again.");
};

/** Cancellation stops waiting; persisted manual intent may already have changed. */
export const changeServiceLifecycle = async (
	serviceId: string,
	action: "pause" | "resume",
	signal: AbortSignal,
	request: typeof fetch = fetch,
): Promise<void> => {
	const response = await request(`/api/ui/services/${encodeURIComponent(serviceId)}/${action}`, {
		method: "POST",
		cache: "no-store",
		credentials: "same-origin",
		headers: { "x-paas-lifecycle": "1" },
		signal,
	});
	if (!response.ok)
		throw new Error(
			response.status === 401
				? "A platform session is required. Sign in again."
				: response.status === 404
					? "Service is not configured. Reload the service list."
					: `Cannot ${action} service. The request may have completed; reload the page to check.`,
		);
};

export async function saveSecrets(
	serviceId: string,
	update: UiSecretsUpdate,
	signal: AbortSignal,
	request: typeof fetch = fetch,
): Promise<UiSecrets> {
	const response = await request(`/api/ui/services/${encodeURIComponent(serviceId)}/secrets`, {
		method: "PUT",
		cache: "no-store",
		credentials: "same-origin",
		headers: { "content-type": "application/json", "x-paas-secrets": "1" },
		body: JSON.stringify(update),
		signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
	});
	if (!response.ok)
		throw new Error(
			response.status === 401
				? "A platform session is required. Sign in again."
				: response.status === 409
					? "Secrets changed. Try again."
					: response.status === 400 || response.status === 413
						? "Invalid secret name or single-line value."
						: "Cannot save secrets. Try again.",
		);
	return response.json();
}

/** Cancellation stops waiting; an accepted rollout may still finish on the server. */
export const redeployService = async (
	serviceId: string,
	signal: AbortSignal,
	request: typeof fetch = fetch,
): Promise<void> => {
	const response = await request(`/api/ui/services/${encodeURIComponent(serviceId)}/redeploy`, {
		method: "POST",
		cache: "no-store",
		credentials: "same-origin",
		headers: { "x-paas-redeploy": "1" },
		signal,
	});
	if (!response.ok)
		throw new Error(
			response.status === 401
				? "A platform session is required. Sign in again."
				: response.status === 404
					? "Service is not configured. Reload the service list."
					: "Cannot redeploy service. Inspect service status and events. The request may have completed; reload the page to check.",
		);
};

/** Explicit Git refresh; cancellation stops waiting, but server work may finish. */
export async function refreshGit(
	serviceId: string | undefined,
	signal: AbortSignal,
	request: typeof fetch = fetch,
): Promise<UiGitRefresh> {
	const response = await request(`/api/ui/services/${serviceId ? `${encodeURIComponent(serviceId)}/` : ""}refresh`, {
		method: "POST",
		cache: "no-store",
		credentials: "same-origin",
		headers: { "x-paas-refresh": "1" },
		signal,
	});
	if (!response.ok)
		throw new Error(
			response.status === 401
				? "A platform session is required. Sign in again."
				: response.status === 404
					? "Service is not configured. Reload the service list."
					: "Cannot refresh Git. Check repository access and retry. The request may have completed; reload the page to check.",
		);
	return response.json();
}

export async function saveConfig(
	update: UiConfigUpdate,
	signal: AbortSignal,
	request: typeof fetch = fetch,
): Promise<UiEditableConfig> {
	const response = await request("/api/ui/cluster/config", {
		method: "PUT",
		cache: "no-store",
		credentials: "same-origin",
		headers: { "content-type": "application/json", "x-paas-config": "1" },
		body: JSON.stringify(update),
		signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
	});
	if (!response.ok)
		throw new Error(
			response.status === 401
				? "A platform session is required. Sign in again."
				: response.status === 409
					? "Configuration changed. Reload configuration and reapply your edits."
					: response.status === 400
						? "Invalid configuration. Check values and read-only fields."
						: "Cannot save configuration. Check host file access and retry.",
		);
	return response.json();
}

export async function fetchUi<T>(path: string, signal: AbortSignal, request: typeof fetch = fetch): Promise<T> {
	const response = await request(`/api/ui${path}`, {
		cache: "no-store",
		credentials: "same-origin",
		signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
	});
	if (!response.ok)
		throw new Error(
			response.status === 401
				? "A platform session is required. Sign in through your cluster's authentication host."
				: response.status === 404
					? "Requested item was not found"
					: "Cluster data is unavailable. Check the control plane and retry.",
		);
	return response.json();
}
