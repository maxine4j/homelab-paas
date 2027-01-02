import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

import type { UiAccountPasskey, UiAuthUser } from "@homelab-paas/shared-contracts";
import { z } from "zod";

import { chmod, isFileError, link, lstat, mkdir, mkdtemp, rm, writeFile } from "../../util/file.ts";
import type {
	AuthAudience,
	AuthSession,
	IssuedAuthSession,
	SetupCode,
	SetupCodeCheck,
	SetupCompletion,
	StoredPasskeyCredential,
	VerifiedPasskeyRegistration,
} from "./types.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const setupCodeLifetime = 30 * minute;
const setupFailureWindow = 5 * minute;
const maxSetupFailures = 10;
const sessionLifetimes: Record<AuthAudience, number> = {
	management: 7 * day,
	internal: 30 * day,
	public: 7 * day,
};

const counterSchema = z.number().int().min(0).max(0xffffffff);
const bytesSchema = z.instanceof(Uint8Array);
const userHandleSchema = bytesSchema.refine((value) => value.length === 32);
const transportsSchema = z.array(z.string());
const audienceSchema = z.enum(["management", "internal", "public"]);
const userRowSchema = z.object({
	user_id: z.string(),
	username: z.string(),
	email: z.string(),
	role: z.literal("admin"),
});
const setupRowSchema = z.object({
	base_domain: z.string(),
	completed_by: z.string().nullable(),
	code_hash: bytesSchema.refine((value) => value.length === 32).nullable(),
	code_generation: z.string().nullable(),
	code_expires_at: z.number().int().nullable(),
	failure_window_end: z.number().int().nullable(),
	failures: z.number().int().min(0).max(maxSetupFailures),
});

const schema = `
	PRAGMA application_id = 1346453843;
	PRAGMA user_version = 1;
	CREATE TABLE users (
		user_id TEXT PRIMARY KEY,
		username TEXT NOT NULL COLLATE NOCASE UNIQUE,
		email TEXT NOT NULL,
		role TEXT NOT NULL CHECK (role = 'admin'),
		user_handle BLOB NOT NULL UNIQUE CHECK (length(user_handle) = 32)
	) STRICT;
	CREATE TABLE passkeys (
		id TEXT PRIMARY KEY,
		user_id TEXT NOT NULL REFERENCES users(user_id),
		public_key BLOB NOT NULL,
		counter INTEGER NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
		transports TEXT,
		created_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX passkeys_owner ON passkeys (user_id, created_at, id);
	CREATE TABLE sessions (
		id TEXT PRIMARY KEY,
		token_hash BLOB NOT NULL UNIQUE CHECK (length(token_hash) = 32),
		user_id TEXT NOT NULL REFERENCES users(user_id),
		audience TEXT NOT NULL CHECK (audience IN ('management', 'internal', 'public')),
		expires_at INTEGER NOT NULL
	) STRICT;
	CREATE INDEX sessions_expiry ON sessions (expires_at);
	CREATE TABLE setup (
		singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
		base_domain TEXT NOT NULL,
		completed_by TEXT REFERENCES users(user_id),
		code_hash BLOB CHECK (length(code_hash) = 32),
		code_generation TEXT,
		code_expires_at INTEGER,
		failure_window_end INTEGER,
		failures INTEGER NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 10),
		CHECK ((code_hash IS NULL) = (code_generation IS NULL)),
		CHECK ((code_hash IS NULL) = (code_expires_at IS NULL)),
		CHECK (completed_by IS NULL OR code_hash IS NULL)
	) STRICT;
`;

/** Store failures throw AuthStoreError. No operation implicitly initializes the database. */
export interface IAuthStore {
	/** Installer only, before publishing installation configuration. Preserves an existing database. */
	initializeFresh(): Promise<void>;
	/** Requires an existing, intact database created for the configured base domain. */
	open(): Promise<void>;
	close(): void;
	getSetupStatus(): "incomplete" | "complete";
	/** Replaces any existing code and invalidates its pending registrations. */
	issueSetupCode(): SetupCode | undefined;
	checkSetupCode(code: string): SetupCodeCheck;
	/** Consumes the code generation and creates the initial admin, passkey and session in one transaction. */
	completeSetup(completion: SetupCompletion): IssuedAuthSession | undefined;
	findCredential(id: string): StoredPasskeyCredential | undefined;
	/** Issues a session only if the verified signature counter is still current. */
	authenticateCredential(
		id: string,
		expectedCounter: number,
		nextCounter: number,
		audience: AuthAudience,
	): IssuedAuthSession | undefined;
	findSession(token: string, audience: AuthAudience): AuthSession | undefined;
	revokeSession(token: string, audience: AuthAudience): void;
	listPasskeys(userId: string): UiAccountPasskey[];
	addPasskey(userId: string, credential: VerifiedPasskeyRegistration): boolean;
	removePasskey(userId: string, credentialId: string): "removed" | "last" | "missing";
}

export class AuthStoreError extends Error {
	constructor(options?: ErrorOptions) {
		super("Authentication storage is unavailable.", options);
		this.name = "AuthStoreError";
	}
}

export class AuthStore implements IAuthStore {
	private database: DatabaseSync | undefined;

	constructor(
		private readonly databasePath: string,
		private readonly baseDomain: string,
		private readonly now: () => number = Date.now,
		private readonly random: (length: number) => Uint8Array<ArrayBuffer> = randomBytes,
	) {}

	async initializeFresh(): Promise<void> {
		if (this.database) return;
		try {
			const directory = dirname(this.databasePath);
			await mkdir(directory, { recursive: true, mode: 0o700 });
			if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid authentication storage directory.");
			await chmod(directory, 0o700);
			await this.publishDatabase(directory);
		} catch (cause) {
			throw new AuthStoreError({ cause });
		}
		await this.open();
	}

	async open(): Promise<void> {
		if (this.database) return;
		let database: DatabaseSync | undefined;
		try {
			if (!(await lstat(this.databasePath)).isFile()) throw new Error("Invalid authentication database file.");
			await chmod(dirname(this.databasePath), 0o700);
			await chmod(this.databasePath, 0o600);
			if (this.database) return;
			database = new DatabaseSync(this.databasePath, {
				enableForeignKeyConstraints: true,
				timeout: 5000,
			});
			this.validateDatabase(database);
			this.database = database;
		} catch (cause) {
			database?.close();
			throw new AuthStoreError({ cause });
		}
	}

	close(): void {
		if (!this.database) return;
		this.withDatabase((database) => database.close());
		this.database = undefined;
	}

	getSetupStatus(): "incomplete" | "complete" {
		return this.withDatabase((database) =>
			this.readSetup(database).completed_by === null ? "incomplete" : "complete",
		);
	}

	issueSetupCode(): SetupCode | undefined {
		return this.withDatabase((database) => {
			const code = this.secret(12);
			const expiresAt = this.now() + setupCodeLifetime;
			const result = database
				.prepare(`
					UPDATE setup
					SET code_hash = ?, code_generation = ?, code_expires_at = ?, failure_window_end = NULL, failures = 0
					WHERE singleton = 1 AND completed_by IS NULL
				`)
				.run(this.hash(code), this.secret(32), expiresAt);
			return result.changes === 1 ? { code, expiresAt } : undefined;
		});
	}

	checkSetupCode(code: string): SetupCodeCheck {
		return this.transaction((database) => {
			const setup = this.readSetup(database);
			const now = this.now();
			if (setup.completed_by !== null) return { state: "closed" };
			const activeWindow = setup.failure_window_end !== null && setup.failure_window_end > now;
			const failures = activeWindow ? setup.failures : 0;
			if (failures >= maxSetupFailures) return { state: "rate-limited" };

			if (
				setup.code_hash !== null
				&& setup.code_expires_at !== null
				&& setup.code_expires_at > now
				&& setup.code_generation !== null
				&& /^[A-Za-z0-9_-]{16}$/.test(code)
				&& timingSafeEqual(this.hash(code), setup.code_hash)
			) {
				return { state: "authorized", generation: setup.code_generation };
			}

			database
				.prepare("UPDATE setup SET failures = ?, failure_window_end = ? WHERE singleton = 1")
				.run(failures + 1, activeWindow ? setup.failure_window_end : now + setupFailureWindow);
			return { state: "invalid" };
		});
	}

	completeSetup(completion: SetupCompletion): IssuedAuthSession | undefined {
		return this.transaction((database) => {
			const now = this.now();
			const setup = this.readSetup(database);
			if (
				setup.completed_by !== null
				|| setup.code_generation !== completion.generation
				|| setup.code_expires_at === null
				|| setup.code_expires_at <= now
			) {
				return undefined;
			}

			const userHandle = userHandleSchema.parse(completion.userHandle);
			const user: UiAuthUser = {
				id: Buffer.from(userHandle).toString("base64url"),
				username: completion.username,
				email: completion.email,
				role: "admin",
			};
			database
				.prepare("INSERT INTO users (user_id, username, email, role, user_handle) VALUES (?, ?, ?, ?, ?)")
				.run(user.id, user.username, user.email, user.role, userHandle);
			if (!this.insertPasskey(database, user.id, completion.credential, now)) {
				throw new Error("Initial credential already exists.");
			}
			database
				.prepare(`
					UPDATE setup SET completed_by = ?, code_hash = NULL, code_generation = NULL, code_expires_at = NULL,
						failure_window_end = NULL, failures = 0
					WHERE singleton = 1
				`)
				.run(user.id);
			return this.insertSession(database, user, "management", now);
		});
	}

	findCredential(id: string): StoredPasskeyCredential | undefined {
		return this.withDatabase((database) => {
			const row = database
				.prepare(`
					SELECT p.id, p.public_key, p.counter, p.transports, u.user_id, u.username, u.email, u.role, u.user_handle
					FROM passkeys AS p JOIN users AS u USING (user_id)
					WHERE p.id = ? AND EXISTS (SELECT 1 FROM setup WHERE completed_by IS NOT NULL)
				`)
				.get(id);
			if (!row) return undefined;
			return {
				id: z.string().parse(row["id"]),
				user: this.readUser(row),
				userHandle: new Uint8Array(userHandleSchema.parse(row["user_handle"])),
				publicKey: new Uint8Array(bytesSchema.parse(row["public_key"])),
				counter: counterSchema.parse(row["counter"]),
				transports: this.readTransports(row["transports"]),
			};
		});
	}

	authenticateCredential(
		id: string,
		expectedCounter: number,
		nextCounter: number,
		audience: AuthAudience,
	): IssuedAuthSession | undefined {
		if (!counterSchema.safeParse(expectedCounter).success || !counterSchema.safeParse(nextCounter).success) {
			return undefined;
		}
		return this.transaction((database) => {
			const user = database
				.prepare(`
					SELECT u.user_id, u.username, u.email, u.role FROM passkeys AS p JOIN users AS u USING (user_id)
					WHERE p.id = ? AND EXISTS (SELECT 1 FROM setup WHERE completed_by IS NOT NULL)
				`)
				.get(id);
			if (!user) return undefined;
			const result = database
				.prepare(`
					UPDATE passkeys SET counter = ?1
					WHERE id = ?2 AND counter = ?3 AND (?1 > counter OR (?1 = 0 AND counter = 0))
				`)
				.run(nextCounter, id, expectedCounter);
			return result.changes === 1
				? this.insertSession(database, this.readUser(user), audience, this.now())
				: undefined;
		});
	}

	findSession(token: string, audience: AuthAudience): AuthSession | undefined {
		if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return undefined;
		return this.withDatabase((database) => {
			const session = database
				.prepare(`
					SELECT s.id, s.audience, s.expires_at, u.user_id, u.username, u.email, u.role
					FROM sessions AS s JOIN users AS u USING (user_id)
					WHERE s.token_hash = ? AND s.audience = ? AND s.expires_at > ?
						AND EXISTS (SELECT 1 FROM setup WHERE completed_by IS NOT NULL)
				`)
				.get(this.hash(token), audience, this.now());
			if (!session) return undefined;
			return {
				id: z.string().parse(session["id"]),
				user: this.readUser(session),
				audience: audienceSchema.parse(session["audience"]),
				expiresAt: z.number().int().parse(session["expires_at"]),
			};
		});
	}

	revokeSession(token: string, audience: AuthAudience): void {
		if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return;
		this.withDatabase((database) => {
			database
				.prepare("DELETE FROM sessions WHERE token_hash = ? AND audience = ?")
				.run(this.hash(token), audience);
		});
	}

	listPasskeys(userId: string): UiAccountPasskey[] {
		return this.withDatabase((database) =>
			database
				.prepare("SELECT id, transports, created_at FROM passkeys WHERE user_id = ? ORDER BY created_at, id")
				.all(userId)
				.map((row) => ({
					id: z.string().parse(row["id"]),
					transports: this.readTransports(row["transports"]) ?? [],
					createdAt: z.number().int().parse(row["created_at"]),
				})),
		);
	}

	addPasskey(userId: string, credential: VerifiedPasskeyRegistration): boolean {
		return this.withDatabase((database) => this.insertPasskey(database, userId, credential, this.now()));
	}

	removePasskey(userId: string, credentialId: string): "removed" | "last" | "missing" {
		return this.transaction((database) => {
			const present = database
				.prepare("SELECT 1 FROM passkeys WHERE user_id = ? AND id = ?")
				.get(userId, credentialId);
			if (!present) return "missing";
			const result = database
				.prepare(`
					DELETE FROM passkeys WHERE user_id = ?1 AND id = ?2
						AND EXISTS (SELECT 1 FROM passkeys WHERE user_id = ?1 AND id != ?2)
				`)
				.run(userId, credentialId);
			return result.changes === 1 ? "removed" : "last";
		});
	}

	private async publishDatabase(directory: string): Promise<void> {
		const staging = await mkdtemp(join(directory, ".initialize-"));
		const initial = new DatabaseSync(":memory:");
		try {
			initial.exec(schema);
			initial.prepare("INSERT INTO setup (singleton, base_domain) VALUES (1, ?)").run(this.baseDomain);
			const stagedFile = join(staging, "auth.sqlite");
			await writeFile(stagedFile, initial.serialize(), { mode: 0o600 });
			try {
				await link(stagedFile, this.databasePath);
			} catch (cause) {
				if (!isFileError(cause, "EEXIST")) throw cause;
			}
		} finally {
			initial.close();
			await rm(staging, { recursive: true, force: true });
		}
	}

	private validateDatabase(database: DatabaseSync): void {
		if (
			database.prepare("PRAGMA application_id").get()?.["application_id"] !== 1346453843
			|| database.prepare("PRAGMA user_version").get()?.["user_version"] !== 1
			|| database.prepare("PRAGMA quick_check(1)").get()?.["quick_check"] !== "ok"
			|| database.prepare("PRAGMA foreign_key_check").get() !== undefined
		) {
			throw new Error("Invalid authentication database.");
		}
		const setup = this.readSetup(database);
		if (setup.base_domain !== this.baseDomain) throw new Error("The installed base domain cannot be changed.");
		const hasUsers = database.prepare("SELECT 1 FROM users LIMIT 1").get() !== undefined;
		const hasCompletedAdmin = database
			.prepare(`
				SELECT 1 FROM users AS u JOIN passkeys AS p USING (user_id)
				WHERE u.user_id = ? AND u.role = 'admin' LIMIT 1
			`)
			.get(setup.completed_by);
		database.prepare("SELECT 1 FROM sessions LIMIT 1");
		if (setup.completed_by === null ? hasUsers : !hasCompletedAdmin) {
			throw new Error("Inconsistent authentication setup state.");
		}
	}

	private readSetup(database: DatabaseSync): z.infer<typeof setupRowSchema> {
		return setupRowSchema.parse(database.prepare("SELECT * FROM setup WHERE singleton = 1").get());
	}

	private readUser(row: Record<string, SQLOutputValue>): UiAuthUser {
		const user = userRowSchema.parse(row);
		return { id: user.user_id, username: user.username, email: user.email, role: user.role };
	}

	private readTransports(value: SQLOutputValue | undefined): string[] | undefined {
		return value === null ? undefined : transportsSchema.parse(JSON.parse(z.string().parse(value)));
	}

	private insertPasskey(
		database: DatabaseSync,
		userId: string,
		credential: VerifiedPasskeyRegistration,
		now: number,
	): boolean {
		const result = database
			.prepare(`
				INSERT INTO passkeys (id, user_id, public_key, counter, transports, created_at)
				VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
			`)
			.run(
				credential.id,
				userId,
				credential.publicKey,
				credential.counter,
				credential.transports ? JSON.stringify(credential.transports) : null,
				now,
			);
		return result.changes === 1;
	}

	private insertSession(
		database: DatabaseSync,
		user: UiAuthUser,
		audience: AuthAudience,
		now: number,
	): IssuedAuthSession {
		const token = this.secret(32);
		const id = this.secret(16);
		const expiresAt = now + sessionLifetimes[audience];
		database.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(now);
		database
			.prepare("INSERT INTO sessions (id, token_hash, user_id, audience, expires_at) VALUES (?, ?, ?, ?, ?)")
			.run(id, this.hash(token), user.id, audience, expiresAt);
		return { id, token, user, audience, expiresAt };
	}

	private secret(length: number): string {
		return Buffer.from(this.random(length)).toString("base64url");
	}

	private hash(value: string): Buffer<ArrayBuffer> {
		return createHash("sha256").update(value).digest();
	}

	private transaction<T>(operation: (database: DatabaseSync) => T): T {
		return this.withDatabase((database) => {
			database.exec("BEGIN IMMEDIATE");
			try {
				const result = operation(database);
				database.exec("COMMIT");
				return result;
			} catch (error) {
				if (database.isTransaction) database.exec("ROLLBACK");
				throw error;
			}
		});
	}

	private withDatabase<T>(operation: (database: DatabaseSync) => T): T {
		if (!this.database) throw new AuthStoreError();
		try {
			return operation(this.database);
		} catch (cause) {
			throw new AuthStoreError({ cause });
		}
	}
}
