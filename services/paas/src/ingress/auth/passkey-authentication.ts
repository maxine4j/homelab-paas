import type { IPasskeySessionService } from "./auth-service.ts";
import type { IPasskeyAttempts } from "./passkey-attempts.ts";
import type { IPasskeyLoginRateLimit } from "./passkey-login-rate-limit.ts";
import type { IPasskeyStore } from "./passkey-store.ts";
import type { IPasskeyAuthenticationWebAuthn } from "./passkey-webauthn.ts";
import type {
	LoginResult,
	PasskeyAuthenticationAttempt,
	PasskeyAuthenticationLogin,
	PasskeyAuthenticationOptions,
	PasskeyAuthenticationSettings,
	PasskeyCredential,
} from "./types.ts";

const messages = {
	origin: "Passkey sign-in requires the auth origin.",
	attempt: "Start passkey sign-in again.",
	capacity: "Too many pending passkey sign-ins. Try again in a few minutes.",
	rateLimit: "Too many passkey sign-in requests. Try again in a few minutes.",
	verification: "Passkey verification failed.",
	unavailable: "Passkey sign-in is unavailable.",
} as const;

export class PasskeyAuthenticationError extends Error {
	constructor(
		readonly code: keyof typeof messages,
		options?: ErrorOptions,
	) {
		super(messages[code], options);
		this.name = "PasskeyAuthenticationError";
	}
}

export interface IPasskeyAuthentication {
	/** Takes a router-validated destination and returns a nonce for the host-only login cookie. */
	begin(
		redirectUri: string,
		origin: string | undefined,
		address: string,
		previousNonce?: string,
	): Promise<PasskeyAuthenticationLogin>;
	/** Consumes the attempt only when the cookie and assertion challenge match. */
	finish(nonce: string | undefined, origin: string | undefined, response: unknown): Promise<LoginResult>;
}

interface IAuthenticationSessions {
	issuePasskeySession: IPasskeySessionService["issuePasskeySession"];
}

interface IAuthenticationStore {
	findCredential: IPasskeyStore["findCredential"];
	updateCounter: IPasskeyStore["updateCounter"];
}

export class PasskeyAuthentication implements IPasskeyAuthentication {
	constructor(
		private readonly settings: PasskeyAuthenticationSettings,
		private readonly sessions: IAuthenticationSessions,
		private readonly store: IAuthenticationStore,
		private readonly webauthn: IPasskeyAuthenticationWebAuthn,
		private readonly attempts: IPasskeyAttempts<PasskeyAuthenticationAttempt>,
		private readonly rateLimit: IPasskeyLoginRateLimit,
		/** Generates a fresh, cryptographically random cookie nonce. */
		private readonly generateNonce: () => string,
		private readonly authIngress?: () => { origin: string; revision: string } | undefined,
	) {}

	async begin(
		redirectUri: string,
		origin: string | undefined,
		address: string,
		previousNonce?: string,
	): Promise<PasskeyAuthenticationLogin> {
		const revision = this.requireOrigin(origin);
		if (!this.rateLimit.allow(address)) throw new PasskeyAuthenticationError("rateLimit");
		const replaceNonce = previousNonce && this.attempts.has(previousNonce) ? previousNonce : undefined;
		let options: PasskeyAuthenticationOptions;
		let nonce: string;
		try {
			options = await this.webauthn.generateAuthentication(this.settings.rpId);
			nonce = this.generateNonce();
		} catch (cause) {
			throw new PasskeyAuthenticationError("unavailable", { cause });
		}
		if (this.requireOrigin(origin) !== revision) throw new PasskeyAuthenticationError("attempt");
		if (
			!this.attempts.add(
				nonce,
				{ challenge: options.challenge, redirectUri, authRevision: revision },
				replaceNonce,
			)
		) {
			throw new PasskeyAuthenticationError(replaceNonce ? "attempt" : "capacity");
		}
		return { options, nonce };
	}

	async finish(nonce: string | undefined, origin: string | undefined, response: unknown): Promise<LoginResult> {
		const revision = this.requireOrigin(origin);
		const parsed = this.webauthn.parseAssertion(response);
		if (!parsed) throw new PasskeyAuthenticationError("verification");
		const { challenge, response: assertion } = parsed;
		const attempt = nonce ? this.attempts.consume(nonce, (pending) => pending.challenge === challenge) : undefined;
		if (!attempt || attempt.authRevision !== revision) throw new PasskeyAuthenticationError("attempt");

		let credential: PasskeyCredential | undefined;
		try {
			credential = this.store.findCredential(assertion.id);
		} catch (cause) {
			throw new PasskeyAuthenticationError("unavailable", { cause });
		}
		if (!credential || assertion.response.userHandle !== Buffer.from(credential.userHandle).toString("base64url")) {
			throw new PasskeyAuthenticationError("verification");
		}

		let counter: number | undefined;
		try {
			counter = await this.webauthn.verifyAuthentication({
				rpId: this.settings.rpId,
				origin: origin!,
				challenge: attempt.challenge,
				assertion,
				credential,
			});
		} catch {
			throw new PasskeyAuthenticationError("verification");
		}
		if (counter === undefined) throw new PasskeyAuthenticationError("verification");
		if (this.requireOrigin(origin) !== revision) throw new PasskeyAuthenticationError("attempt");

		let committed: boolean;
		try {
			committed = this.store.updateCounter(credential.id, credential.counter, counter);
		} catch (cause) {
			throw new PasskeyAuthenticationError("unavailable", { cause });
		}
		if (!committed) throw new PasskeyAuthenticationError("verification");

		try {
			return {
				session: this.sessions.issuePasskeySession(credential.githubUsername),
				redirectUri: attempt.redirectUri,
			};
		} catch {
			throw new PasskeyAuthenticationError("verification");
		}
	}

	private requireOrigin(origin: string | undefined): string | undefined {
		const ingress = this.authIngress?.();
		const expected = this.authIngress ? ingress?.origin : this.settings.origin;
		if (!expected || origin !== expected) throw new PasskeyAuthenticationError("origin");
		return ingress?.revision;
	}
}
