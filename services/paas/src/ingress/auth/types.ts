export interface AuthedUserDetails {
	userId: string;
	email?: string;
	name?: string;
}
export type AuthorizationDecision = "allowed" | "login" | "missing" | AuthedUserDetails;
export interface SessionConfig {
	issuer: string;
	audience: string;
	signingKey: string;
	ttlSeconds: number;
}
export type SessionProvider = "github" | "passkey";
export interface SessionClaims extends AuthedUserDetails {
	provider?: SessionProvider;
	sessionId?: string;
}
export interface TokenClaims extends Partial<SessionClaims> {
	nonce?: string;
	redirectUri?: string;
	authRevision?: string;
}
export interface EnrollmentSession {
	userId: string;
	sessionId: string;
}
export interface ManagementSession {
	userId: string;
	sessionId?: string;
	canEnrollPasskeys: boolean;
}
export interface Login {
	url: string;
	state: string;
	nonce: string;
}
export interface LoginResult {
	session: string;
	redirectUri: string;
}

export interface VerifiedPasskeyRegistration {
	id: string;
	publicKey: Uint8Array<ArrayBuffer>;
	counter: number;
	transports?: readonly string[];
}

export interface NewPasskeyCredential extends VerifiedPasskeyRegistration {
	githubUsername: string;
}

export interface PasskeyCredential extends NewPasskeyCredential {
	userHandle: Uint8Array<ArrayBuffer>;
}

export interface PasskeyDisplayMetadata {
	transports: string[];
}

export interface PasskeyRegistrationSettings {
	rpId: string;
	/** Configured management HTTPS origin, including a nondefault port. */
	origin: string;
}

export interface PasskeyRegistrationOptionsInput {
	rpId: string;
	username: string;
	userHandle: Uint8Array<ArrayBuffer>;
	excludedCredentialIds: readonly string[];
}

/** Browser-ready creation options. The registration service only reads the challenge. */
export interface PasskeyRegistrationOptions {
	challenge: string;
}

export interface PasskeyResponse<T> {
	challenge: string;
	response: T;
}

export interface PasskeyRegistrationResponse {
	id: string;
	rawId: string;
	type: "public-key";
	clientExtensionResults: Record<string, never>;
	response: {
		clientDataJSON: string;
		attestationObject: string;
		transports?: ("ble" | "cable" | "hybrid" | "internal" | "nfc" | "smart-card" | "usb")[];
	};
}

export interface PasskeyRegistrationVerification
	extends PasskeyRegistrationSettings, PasskeyResponse<PasskeyRegistrationResponse> {}

export interface PasskeyAuthenticationSettings {
	rpId: string;
	/** Configured auth HTTPS origin, including a nondefault port. */
	origin: string;
}

export const passkeyClientAddressHeader = "x-paas-passkey-client-address";

export interface PasskeyAuthenticationOptions {
	challenge: string;
}

export interface PasskeyAuthenticationAttempt {
	challenge: string;
	redirectUri: string;
	authRevision?: string;
}

export interface PasskeyAuthenticationLogin {
	options: PasskeyAuthenticationOptions;
	nonce: string;
}

export interface PasskeyAssertion {
	id: string;
	rawId: string;
	type: "public-key";
	response: {
		clientDataJSON: string;
		authenticatorData: string;
		signature: string;
		userHandle: string;
	};
}

export interface PasskeyAuthenticationVerification extends PasskeyAuthenticationSettings {
	challenge: string;
	assertion: PasskeyAssertion;
	credential: PasskeyCredential;
}
import type { UiAuthUser } from "@homelab-paas/shared-contracts";

export type AuthAudience = "management" | "internal" | "public";

export interface AuthSession {
	id: string;
	user: UiAuthUser;
	audience: AuthAudience;
	expiresAt: number;
}

export interface IssuedAuthSession extends AuthSession {
	token: string;
}

export interface SetupCode {
	code: string;
	expiresAt: number;
}

export type SetupCodeCheck =
	| { state: "authorized"; generation: string }
	| { state: "closed" | "invalid" | "rate-limited" };

export interface SetupCompletion {
	/** Server-side generation from code verification, bound to the registration attempt. */
	generation: string;
	username: string;
	email: string;
	userHandle: Uint8Array<ArrayBuffer>;
	credential: VerifiedPasskeyRegistration;
}

export interface StoredPasskeyCredential extends VerifiedPasskeyRegistration {
	user: UiAuthUser;
	userHandle: Uint8Array<ArrayBuffer>;
}
