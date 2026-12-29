const attemptLifetimeMs = 5 * 60_000;
const attemptLimit = 1024;

export interface IPasskeyAttempts<T> {
	has(key: string): boolean;
	/** Adds an attempt, optionally replacing a required live attempt atomically. */
	add(key: string, value: T, previousKey?: string): boolean;
	/** Removes and returns a live, matching attempt synchronously. A mismatch leaves it available. */
	consume(key: string, matches?: (value: T) => boolean): T | undefined;
}

interface ExpiringAttempt<T> {
	expiresAt: number;
	value: T;
}

/** Use a separate instance for each ceremony. */
export class PasskeyAttempts<T> implements IPasskeyAttempts<T> {
	private readonly attempts = new Map<string, ExpiringAttempt<T>>();

	constructor(private readonly now: () => number) {}

	has(key: string): boolean {
		const attempt = this.attempts.get(key);
		return attempt !== undefined && attempt.expiresAt > this.now();
	}

	add(key: string, value: T, previousKey?: string): boolean {
		const now = this.now();
		for (const [attemptKey, attempt] of this.attempts) {
			if (attempt.expiresAt <= now) this.attempts.delete(attemptKey);
		}
		if (this.attempts.has(key)) return false;
		if (previousKey !== undefined) {
			if (!this.attempts.delete(previousKey)) return false;
		} else if (this.attempts.size >= attemptLimit) return false;
		this.attempts.set(key, { expiresAt: now + attemptLifetimeMs, value });
		return true;
	}

	consume(key: string, matches?: (value: T) => boolean): T | undefined {
		const attempt = this.attempts.get(key);
		if (!attempt) return undefined;
		if (attempt.expiresAt <= this.now()) {
			this.attempts.delete(key);
			return undefined;
		}
		if (matches && !matches(attempt.value)) return undefined;
		this.attempts.delete(key);
		return attempt.value;
	}
}
