import type { IngressNetwork } from "@homelab-paas/shared-contracts";

import type { IEndpointsStore } from "../../reconciler/networking/endpoints-store.ts";
import { boundEndpoint } from "../../reconciler/networking/route-binding.ts";
import type { IAuthStore } from "./auth-store.ts";
import type { AuthAudience, AuthorizationDecision, AuthSession } from "./types.ts";

export interface IAuthService {
	verifySession(token: string | undefined, audience: AuthAudience): AuthSession | undefined;
	verifyManagementSession(token: string | undefined): AuthSession | undefined;
	logout(token: string | undefined, audience: AuthAudience): void;
}

interface SessionStore {
	findSession: IAuthStore["findSession"];
	revokeSession: IAuthStore["revokeSession"];
}

export class AuthService implements IAuthService {
	constructor(private readonly sessions: SessionStore) {}

	verifySession(token: string | undefined, audience: AuthAudience): AuthSession | undefined {
		const session = token ? this.sessions.findSession(token, audience) : undefined;
		if (!session || session.audience !== audience) return undefined;
		return audience !== "management" || session.user.role === "admin" ? session : undefined;
	}

	verifyManagementSession(token: string | undefined): AuthSession | undefined {
		return this.verifySession(token, "management");
	}

	logout(token: string | undefined, audience: AuthAudience): void {
		if (token) this.sessions.revokeSession(token, audience);
	}
}

/** Looks up the effective published route before checking any session. */
export const authorizeWorkload = async (
	endpoints: { getAll: IEndpointsStore["getAll"] },
	network: IngressNetwork,
	hostId: string,
	binding: string,
	verifySession: () => AuthSession | undefined,
): Promise<AuthorizationDecision> => {
	if (!binding) return "missing";
	const endpoint = boundEndpoint(await endpoints.getAll(), hostId, binding, network)?.[1];
	if (!endpoint) return "missing";
	return endpoint.auth ? (verifySession()?.user ?? "login") : "allowed";
};
