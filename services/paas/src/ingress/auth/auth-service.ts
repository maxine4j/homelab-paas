import type { IngressNetwork } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../../config/paas-config.ts";
import type { IEndpointsStore } from "../../reconciler/networking/endpoints-store.ts";
import { boundEndpoint } from "../../reconciler/networking/route-binding.ts";
import type { IJwtClient } from "./jwt-client.ts";
import type { Oauth2Provider } from "./oauth-provider/types.ts";
import type {
	AuthedUserDetails,
	AuthorizationDecision,
	EnrollmentSession,
	Login,
	LoginResult,
	ManagementSession,
	SessionClaims,
	SessionProvider,
} from "./types.ts";

export interface IAuthService {
	/** Returns identity only for authenticated private routes; public routes return allowed without identity.
	 * Requires the active route binding and checks it against the desired policy before validating a session.
	 * Store failures propagate and must fail closed.
	 */
	authorize(serviceId: string, token: string | undefined, binding: string): Promise<AuthorizationDecision>;
	beginLogin(redirectUri: string): Login;
	completeLogin(code: string, state: string, nonce: string | undefined): Promise<LoginResult>;
	verifyAuthCookie(token: string | undefined): AuthedUserDetails | undefined;
}
export interface IPasskeySessionService {
	/** Returns the current allowlisted GitHub OAuth identity and its signed session ID. */
	verifyEnrollmentSession(token: string | undefined): EnrollmentSession | undefined;
	/** Issues a session for a verified stored credential owner. Throws AuthenticationError on failure. */
	issuePasskeySession(githubUsername: string): string;
}

export class AuthService implements IAuthService, IPasskeySessionService {
	constructor(
		private readonly provider: Oauth2Provider,
		private readonly tokens: IJwtClient,
		private readonly config: IPaasConfig,
		private readonly generateRandomId: () => string,
		private readonly endpoints: { getAll: IEndpointsStore["getAll"] },
		private readonly authIngress?: () => { origin: string; revision: string } | undefined,
	) {}
	async authorize(serviceId: string, token: string | undefined, binding: string): Promise<AuthorizationDecision> {
		return authorizeWorkload(this.endpoints, "internet", serviceId, binding, () => this.verifyAuthCookie(token));
	}
	beginLogin(redirectUri: string): Login {
		const nonce = this.generateRandomId();
		const ingress = this.authIngress?.();
		if (this.authIngress && !ingress) throw new AuthenticationError();
		const state = this.tokens.issue(
			{ redirectUri, nonce, ...(ingress && { authRevision: ingress.revision }) },
			"state",
		);
		return { url: this.provider.getLoginUrl(state, this.callbackUrl(ingress?.origin)), state, nonce };
	}
	async completeLogin(code: string, state: string, nonce: string | undefined): Promise<LoginResult> {
		try {
			const claims = this.tokens.verify(state, "state");
			if (!code || !nonce || claims?.nonce !== nonce || !claims.redirectUri) throw new Error();
			const ingress = this.authIngress?.();
			if (this.authIngress && (!ingress || claims.authRevision !== ingress.revision)) throw new Error();
			const accessToken = await this.provider.fetchAccessToken(code, this.callbackUrl(ingress?.origin));
			const user = await this.provider.fetchUserDetails(accessToken);
			if (this.authIngress?.()?.revision !== ingress?.revision) throw new Error();
			return { session: this.issueSession(user, "github"), redirectUri: claims.redirectUri };
		} catch (cause) {
			throw new AuthenticationError({ cause });
		}
	}
	verifyAuthCookie(token: string | undefined): AuthedUserDetails | undefined {
		const claims = this.verifyAllowedSession(token);
		if (!claims) return undefined;
		return {
			userId: claims.userId,
			...(claims.email ? { email: claims.email } : {}),
			...(claims.name ? { name: claims.name } : {}),
		};
	}
	verifyEnrollmentSession(token: string | undefined): EnrollmentSession | undefined {
		const claims = this.verifyAllowedSession(token);
		return claims && this.enrollmentSession(claims);
	}
	verifyManagementSession(token: string | undefined): ManagementSession | undefined {
		const claims = this.verifyAllowedSession(token);
		if (!claims) return undefined;
		return {
			userId: claims.userId,
			sessionId: claims.sessionId,
			canEnrollPasskeys: this.enrollmentSession(claims) !== undefined,
		};
	}
	issuePasskeySession(githubUsername: string): string {
		try {
			return this.issueSession({ userId: githubUsername }, "passkey");
		} catch (cause) {
			throw new AuthenticationError({ cause });
		}
	}
	private issueSession(user: AuthedUserDetails, provider: SessionProvider): string {
		if (!this.isAllowed(user.userId)) throw new Error();
		return this.tokens.issue({ ...user, provider, sessionId: this.generateRandomId() }, "session");
	}
	private enrollmentSession(claims: SessionClaims): EnrollmentSession | undefined {
		if (claims.provider !== "github" || !claims.sessionId) return undefined;
		return { userId: claims.userId, sessionId: claims.sessionId };
	}
	private verifyAllowedSession(token: string | undefined): SessionClaims | undefined {
		const claims = this.tokens.verify(token, "session");
		if (!claims?.userId || !this.isAllowed(claims.userId)) return undefined;
		return { ...claims, userId: claims.userId };
	}
	private isAllowed(userId: string): boolean {
		const allowedUsers = this.config.getAuthConfig()?.github.allowedUsers;
		return allowedUsers?.some((allowed) => allowed.toLowerCase() === userId.toLowerCase()) ?? false;
	}
	private callbackUrl(origin?: string): string {
		if (origin) return `${origin}/auth/callback`;
		const { baseDomain, httpsPort } = this.config.getIngressConfig();
		const port = httpsPort === 443 ? "" : `:${httpsPort}`;
		return `https://auth.${baseDomain}${port}/auth/callback`;
	}
}

export class AuthenticationError extends Error {
	constructor(options?: ErrorOptions) {
		super("Authentication failed", options);
		this.name = "AuthenticationError";
	}
}

export const authorizeWorkload = async (
	endpoints: { getAll: IEndpointsStore["getAll"] },
	network: IngressNetwork,
	hostId: string,
	binding: string,
	verifySession: () => AuthedUserDetails | undefined,
): Promise<AuthorizationDecision> => {
	if (!binding) return "missing";
	const endpoint = boundEndpoint(await endpoints.getAll(), hostId, binding, network)?.[1];
	if (!endpoint) return "missing";
	return endpoint.auth ? (verifySession() ?? "login") : "allowed";
};
