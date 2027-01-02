import type { IAuthStore } from "./auth-store.ts";
import type { IPasskeyAttempts } from "./passkey-attempts.ts";
import type { IPasskeyLoginRateLimit } from "./passkey-login-rate-limit.ts";
import type { IPasskeyAuthenticationWebAuthn } from "./passkey-webauthn.ts";
import type { AuthScope, PasskeyAuthenticationLogin, PasskeyLoginAttempt, VerifiedPasskeyLogin } from "./types.ts";

const messages = {
	attempt: "Start passkey sign-in again.",
	capacity: "Too many pending passkey sign-ins. Try again in a few minutes.",
	rateLimit: "Too many passkey sign-in requests. Try again in a few minutes.",
	verification: "Passkey verification failed.",
} as const;

export class PasskeyAuthenticationError extends Error {
	constructor(readonly code: keyof typeof messages) {
		super(messages[code]);
		this.name = "PasskeyAuthenticationError";
	}
}

export interface IPasskeyAuthentication {
	/** Accepts a destination validated for the requesting authority. */
	begin(
		scope: AuthScope,
		redirectUri: string,
		address: string,
		previousNonce?: string,
	): Promise<PasskeyAuthenticationLogin>;
	/** Consumes a matching attempt before verification, then rechecks admission before issuing a session. */
	finish(
		scope: AuthScope,
		nonce: string | undefined,
		response: unknown,
		validTarget: (redirectUri: string) => boolean,
	): Promise<VerifiedPasskeyLogin>;
}

interface AuthenticationStore {
	findCredential: IAuthStore["findCredential"];
	authenticateCredential: IAuthStore["authenticateCredential"];
}

export class PasskeyAuthentication implements IPasskeyAuthentication {
	constructor(
		private readonly rpId: string,
		private readonly store: AuthenticationStore,
		private readonly webauthn: IPasskeyAuthenticationWebAuthn,
		private readonly attempts: IPasskeyAttempts<PasskeyLoginAttempt>,
		private readonly rateLimit: IPasskeyLoginRateLimit,
		private readonly generateNonce: () => string,
	) {}

	async begin(
		scope: AuthScope,
		redirectUri: string,
		address: string,
		previousNonce?: string,
	): Promise<PasskeyAuthenticationLogin> {
		if (!this.rateLimit.allow(address)) throw new PasskeyAuthenticationError("rateLimit");
		const replaceNonce = previousNonce && this.attempts.has(previousNonce) ? previousNonce : undefined;
		const options = await this.webauthn.generateAuthentication(this.rpId);
		const nonce = this.generateNonce();
		if (!this.attempts.add(nonce, { ...scope, challenge: options.challenge, redirectUri }, replaceNonce)) {
			throw new PasskeyAuthenticationError(replaceNonce ? "attempt" : "capacity");
		}
		return { options, nonce };
	}

	async finish(
		scope: AuthScope,
		nonce: string | undefined,
		response: unknown,
		validTarget: (redirectUri: string) => boolean,
	): Promise<VerifiedPasskeyLogin> {
		const parsed = this.webauthn.parseAssertion(response);
		if (!parsed) throw new PasskeyAuthenticationError("verification");
		const { challenge, response: assertion } = parsed;
		const attempt =
			nonce
			&& this.attempts.consume(
				nonce,
				(pending) =>
					pending.challenge === challenge
					&& pending.origin === scope.origin
					&& pending.audience === scope.audience,
			);
		if (!attempt) throw new PasskeyAuthenticationError("attempt");

		const credential = this.store.findCredential(assertion.id);
		if (!credential || assertion.response.userHandle !== Buffer.from(credential.userHandle).toString("base64url")) {
			throw new PasskeyAuthenticationError("verification");
		}

		let counter: number | undefined;
		try {
			counter = await this.webauthn.verifyAuthentication({
				rpId: this.rpId,
				origin: attempt.origin,
				challenge: attempt.challenge,
				assertion,
				credential,
			});
		} catch {
			throw new PasskeyAuthenticationError("verification");
		}
		if (counter === undefined || !validTarget(attempt.redirectUri))
			throw new PasskeyAuthenticationError("verification");
		const session = this.store.authenticateCredential(credential.id, credential.counter, counter, attempt.audience);
		if (!session) throw new PasskeyAuthenticationError("verification");
		return { session, redirectUri: attempt.redirectUri };
	}
}
