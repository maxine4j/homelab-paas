import type { UiSetupOptionsRequest } from "@homelab-paas/shared-contracts";

import type { IAuthStore } from "./auth-store.ts";
import type { IPasskeyAttempts } from "./passkey-attempts.ts";
import type { IPasskeyWebAuthn } from "./passkey-webauthn.ts";
import type {
	AccountPasskeyAttempt,
	AuthSession,
	IssuedAuthSession,
	PasskeyRegistrationOptions,
	PasskeyRegistrationResponse,
	PasskeyResponse,
	SetupAttempt,
	SetupRegistrationOptions,
	VerifiedPasskeyRegistration,
} from "./types.ts";

const messages = {
	session: "Sign in to add a passkey.",
	attempt: "Start passkey registration again.",
	capacity: "Too many pending passkey registrations. Try again in a few minutes.",
	verification: "Passkey verification failed.",
	duplicate: "This passkey is already registered.",
	code: "The setup code is incorrect or expired.",
	rateLimit: "Too many setup code attempts. Try again in a few minutes.",
	closed: "Setup is complete. Sign in with your passkey.",
} as const;

export class PasskeyRegistrationError extends Error {
	constructor(readonly code: keyof typeof messages) {
		super(messages[code]);
		this.name = "PasskeyRegistrationError";
	}
}

export interface IPasskeyRegistration {
	beginSetup(origin: string, input: UiSetupOptionsRequest, previousNonce?: string): Promise<SetupRegistrationOptions>;
	/** Consumes a verified, same-browser attempt and completes setup only if it is still current. */
	finishSetup(
		origin: string,
		nonce: string | undefined,
		response: PasskeyResponse<PasskeyRegistrationResponse>,
		allowed: () => boolean,
	): Promise<IssuedAuthSession>;
	beginAccount(origin: string, session: AuthSession): Promise<PasskeyRegistrationOptions>;
	/** A caller must check the management session again after WebAuthn verification. */
	finishAccount(
		origin: string,
		session: AuthSession,
		response: PasskeyResponse<PasskeyRegistrationResponse>,
		allowed: () => boolean,
	): Promise<void>;
}

interface RegistrationStore {
	checkSetupCode: IAuthStore["checkSetupCode"];
	completeSetup: IAuthStore["completeSetup"];
	listPasskeys: IAuthStore["listPasskeys"];
	addPasskey: IAuthStore["addPasskey"];
}

export class PasskeyRegistration implements IPasskeyRegistration {
	constructor(
		private readonly rpId: string,
		private readonly store: RegistrationStore,
		private readonly webauthn: IPasskeyWebAuthn,
		private readonly setupAttempts: IPasskeyAttempts<SetupAttempt>,
		private readonly accountAttempts: IPasskeyAttempts<AccountPasskeyAttempt>,
		private readonly generateNonce: () => string,
		private readonly generateUserHandle: () => Uint8Array<ArrayBuffer>,
	) {}

	async beginSetup(
		origin: string,
		{ code, username, email }: UiSetupOptionsRequest,
		previousNonce?: string,
	): Promise<SetupRegistrationOptions> {
		const check = this.store.checkSetupCode(code);
		if (check.state === "closed") throw new PasskeyRegistrationError("closed");
		if (check.state === "rate-limited") throw new PasskeyRegistrationError("rateLimit");
		if (check.state !== "authorized") throw new PasskeyRegistrationError("code");

		const userHandle = this.generateUserHandle();
		const replaceNonce = previousNonce && this.setupAttempts.has(previousNonce) ? previousNonce : undefined;
		const options = await this.webauthn.generateRegistration({
			rpId: this.rpId,
			username,
			userHandle,
			excludedCredentialIds: [],
		});
		const nonce = this.generateNonce();
		if (
			!this.setupAttempts.add(
				nonce,
				{ origin, username, email, userHandle, challenge: options.challenge, generation: check.generation },
				replaceNonce,
			)
		) {
			throw new PasskeyRegistrationError(replaceNonce ? "attempt" : "capacity");
		}
		return { options, nonce };
	}

	async finishSetup(
		origin: string,
		nonce: string | undefined,
		registration: PasskeyResponse<PasskeyRegistrationResponse>,
		allowed: () => boolean,
	): Promise<IssuedAuthSession> {
		const attempt =
			nonce
			&& this.setupAttempts.consume(
				nonce,
				(pending) => pending.origin === origin && pending.challenge === registration.challenge,
			);
		if (!attempt) throw new PasskeyRegistrationError("attempt");
		const credential = await this.verify(origin, registration);
		if (!allowed()) throw new PasskeyRegistrationError("attempt");
		const { generation, username, email, userHandle } = attempt;
		const session = this.store.completeSetup({ generation, username, email, userHandle, credential });
		if (!session) throw new PasskeyRegistrationError("attempt");
		return session;
	}

	async beginAccount(origin: string, session: AuthSession): Promise<PasskeyRegistrationOptions> {
		const options = await this.webauthn.generateRegistration({
			rpId: this.rpId,
			username: session.user.username,
			userHandle: new Uint8Array(Buffer.from(session.user.id, "base64url")),
			excludedCredentialIds: this.store.listPasskeys(session.user.id).map((credential) => credential.id),
		});
		if (!this.accountAttempts.add(options.challenge, { origin, sessionId: session.id })) {
			throw new PasskeyRegistrationError("capacity");
		}
		return options;
	}

	async finishAccount(
		origin: string,
		session: AuthSession,
		registration: PasskeyResponse<PasskeyRegistrationResponse>,
		allowed: () => boolean,
	): Promise<void> {
		const attempt = this.accountAttempts.consume(
			registration.challenge,
			(pending) => pending.origin === origin && pending.sessionId === session.id,
		);
		if (!attempt) throw new PasskeyRegistrationError("attempt");
		const credential = await this.verify(origin, registration);
		if (!allowed()) throw new PasskeyRegistrationError("session");
		if (!this.store.addPasskey(session.user.id, credential)) throw new PasskeyRegistrationError("duplicate");
	}

	private async verify(
		origin: string,
		registration: PasskeyResponse<PasskeyRegistrationResponse>,
	): Promise<VerifiedPasskeyRegistration> {
		let credential: VerifiedPasskeyRegistration | undefined;
		try {
			credential = await this.webauthn.verifyRegistration({ ...registration, rpId: this.rpId, origin });
		} catch {
			throw new PasskeyRegistrationError("verification");
		}
		if (!credential) throw new PasskeyRegistrationError("verification");
		return credential;
	}
}
