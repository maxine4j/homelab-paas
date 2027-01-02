import type { IPasskeySessionService } from "./auth-service.ts";
import type { IPasskeyAttempts } from "./passkey-attempts.ts";
import type { IPasskeyStore } from "./passkey-store.ts";
import type { IPasskeyWebAuthn } from "./passkey-webauthn.ts";
import type {
	EnrollmentSession,
	PasskeyRegistrationOptions,
	PasskeyRegistrationResponse,
	PasskeyRegistrationSettings,
	PasskeyResponse,
	VerifiedPasskeyRegistration,
} from "./types.ts";

const messages = {
	session: "Sign in with GitHub to enroll a passkey.",
	origin: "Passkey enrollment requires the management origin.",
	attempt: "Start passkey enrollment again.",
	capacity: "Too many pending passkey enrollments. Try again in a few minutes.",
	verification: "Passkey verification failed.",
	unavailable: "Passkey enrollment is unavailable.",
	duplicate: "This passkey is already enrolled.",
} as const;

export class PasskeyRegistrationError extends Error {
	constructor(
		readonly code: keyof typeof messages,
		options?: ErrorOptions,
	) {
		super(messages[code], options);
		this.name = "PasskeyRegistrationError";
	}
}

export interface IPasskeyRegistration {
	/** Returns creation options bound to the current GitHub session. */
	begin(token: string | undefined, origin: string | undefined): Promise<PasskeyRegistrationOptions>;
	/** Accepts a parsed registration response. Resolves after verification and storage commit. */
	finish(
		token: string | undefined,
		origin: string | undefined,
		registration: PasskeyResponse<PasskeyRegistrationResponse>,
	): Promise<void>;
}

interface IEnrollmentSessions {
	verifyEnrollmentSession: IPasskeySessionService["verifyEnrollmentSession"];
}

interface IEnrollmentStore {
	getOrCreateUserHandle: IPasskeyStore["getOrCreateUserHandle"];
	listCredentialIds: IPasskeyStore["listCredentialIds"];
	registerCredential: IPasskeyStore["registerCredential"];
}

export class PasskeyRegistration implements IPasskeyRegistration {
	constructor(
		private readonly settings: PasskeyRegistrationSettings,
		private readonly sessions: IEnrollmentSessions,
		private readonly store: IEnrollmentStore,
		private readonly webauthn: IPasskeyWebAuthn,
		private readonly attempts: IPasskeyAttempts<EnrollmentSession>,
		private readonly currentOrigin: () => string = () => settings.origin,
	) {}

	async begin(token: string | undefined, origin: string | undefined): Promise<PasskeyRegistrationOptions> {
		const session = this.requireSession(token, origin);
		let options: PasskeyRegistrationOptions;
		try {
			options = await this.webauthn.generateRegistration({
				rpId: this.settings.rpId,
				username: session.userId,
				userHandle: this.store.getOrCreateUserHandle(session.userId),
				excludedCredentialIds: this.store.listCredentialIds(session.userId),
			});
		} catch (cause) {
			throw new PasskeyRegistrationError("unavailable", { cause });
		}
		if (!this.attempts.add(options.challenge, session)) throw new PasskeyRegistrationError("capacity");
		return options;
	}

	async finish(
		token: string | undefined,
		origin: string | undefined,
		{ challenge, response }: PasskeyResponse<PasskeyRegistrationResponse>,
	): Promise<void> {
		const session = this.requireSession(token, origin);
		const attempt = this.attempts.consume(
			challenge,
			(pending) => pending.sessionId === session.sessionId && pending.userId === session.userId,
		);
		if (!attempt) throw new PasskeyRegistrationError("attempt");

		let credential: VerifiedPasskeyRegistration | undefined;
		try {
			credential = await this.webauthn.verifyRegistration({
				...this.settings,
				origin: this.currentOrigin(),
				challenge,
				response,
			});
		} catch {
			throw new PasskeyRegistrationError("verification");
		}
		if (!credential) throw new PasskeyRegistrationError("verification");
		this.requireSession(token, origin);

		let inserted: boolean;
		try {
			inserted = this.store.registerCredential({ ...credential, githubUsername: attempt.userId });
		} catch (cause) {
			throw new PasskeyRegistrationError("unavailable", { cause });
		}
		if (!inserted) throw new PasskeyRegistrationError("duplicate");
	}

	private requireSession(token: string | undefined, origin: string | undefined): EnrollmentSession {
		if (!origin || origin !== this.currentOrigin()) throw new PasskeyRegistrationError("origin");
		const session = this.sessions.verifyEnrollmentSession(token);
		if (!session) throw new PasskeyRegistrationError("session");
		return session;
	}
}
