import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import { chmod, createFileIfMissing, mkdir } from "../../util/file.ts";
import type { NewPasskeyCredential, PasskeyCredential, PasskeyDisplayMetadata } from "./types.ts";

const userHandleSchema = z.instanceof(Uint8Array).refine((handle) => handle.length === 32);
const counterSchema = z.number().int().min(0).max(0xffffffff);
const credentialRowSchema = z.object({
	id: z.string(),
	github_username: z.string(),
	public_key: z.instanceof(Uint8Array),
	counter: counterSchema,
	transports: z.string().nullable(),
	user_handle: userHandleSchema,
});
const transportsSchema = z.array(z.string());

/** Operations require successful initialization. Storage failures throw PasskeyStoreError. */
export interface IPasskeyStore {
	initialize(): Promise<void>;
	/** Close after initialization completes. Repeated calls are safe. */
	close(): void;
	getOrCreateUserHandle(githubUsername: string): Uint8Array<ArrayBuffer>;
	findCredential(id: string): PasskeyCredential | undefined;
	listCredentialIds(githubUsername: string): string[];
	listDisplayMetadata(githubUsername: string): PasskeyDisplayMetadata[];
	/** The owner must already have a handle. Returns false on a duplicate ID. */
	registerCredential(credential: NewPasskeyCredential): boolean;
	/** Returns false for a missing credential, stale expected counter, or invalid transition. */
	updateCounter(id: string, expected: number, next: number): boolean;
}

export class PasskeyStoreError extends Error {
	constructor(options?: ErrorOptions) {
		super("Passkey storage is unavailable.", options);
		this.name = "PasskeyStoreError";
	}
}

export class PasskeyStore implements IPasskeyStore {
	private database: DatabaseSync | undefined;

	/** The database path must be inside a dedicated private directory. */
	constructor(
		private readonly databasePath: string,
		private readonly generateUserHandle: () => Uint8Array<ArrayBuffer> = () => randomBytes(32),
	) {}

	async initialize(): Promise<void> {
		if (this.database) return;

		let database: DatabaseSync | undefined;
		try {
			const directory = dirname(this.databasePath);
			await mkdir(directory, { recursive: true, mode: 0o700 });
			await chmod(directory, 0o700);
			await createFileIfMissing(this.databasePath, "", { mode: 0o600 });
			await chmod(this.databasePath, 0o600);
			if (this.database) return;

			database = new DatabaseSync(this.databasePath, { enableForeignKeyConstraints: true });
			database.exec(`
				CREATE TABLE IF NOT EXISTS passkey_users (
					normalized_username TEXT PRIMARY KEY,
					user_handle BLOB NOT NULL UNIQUE CHECK (length(user_handle) = 32)
				) STRICT;
				CREATE TABLE IF NOT EXISTS passkey_credentials (
					id TEXT PRIMARY KEY,
					normalized_username TEXT NOT NULL REFERENCES passkey_users(normalized_username),
					github_username TEXT NOT NULL,
					public_key BLOB NOT NULL,
					counter INTEGER NOT NULL CHECK (counter BETWEEN 0 AND 4294967295),
					transports TEXT
				) STRICT;
				CREATE INDEX IF NOT EXISTS passkey_credentials_owner
					ON passkey_credentials (normalized_username, id);
			`);
			this.database = database;
		} catch (cause) {
			database?.close();
			throw new PasskeyStoreError({ cause });
		}
	}

	close(): void {
		if (!this.database) return;
		this.withDatabase((database) => database.close());
		this.database = undefined;
	}

	getOrCreateUserHandle(githubUsername: string): Uint8Array<ArrayBuffer> {
		return this.withDatabase((database) => {
			const username = githubUsername.toLowerCase();
			const select = database.prepare("SELECT user_handle FROM passkey_users WHERE normalized_username = ?");
			const existing = select.get(username);
			if (existing) return new Uint8Array(userHandleSchema.parse(existing["user_handle"]));

			database
				.prepare(
					"INSERT INTO passkey_users (normalized_username, user_handle) VALUES (?, ?) ON CONFLICT(normalized_username) DO NOTHING",
				)
				.run(username, this.generateUserHandle());
			return new Uint8Array(userHandleSchema.parse(select.get(username)?.["user_handle"]));
		});
	}

	findCredential(id: string): PasskeyCredential | undefined {
		return this.withDatabase((database) => {
			const result = database
				.prepare(`
					SELECT c.id, c.github_username, c.public_key, c.counter, c.transports, u.user_handle
					FROM passkey_credentials AS c
					JOIN passkey_users AS u USING (normalized_username)
					WHERE c.id = ?
				`)
				.get(id);
			if (!result) return undefined;

			const row = credentialRowSchema.parse(result);
			return {
				id: row.id,
				githubUsername: row.github_username,
				publicKey: new Uint8Array(row.public_key),
				counter: row.counter,
				transports: row.transports === null ? undefined : transportsSchema.parse(JSON.parse(row.transports)),
				userHandle: new Uint8Array(row.user_handle),
			};
		});
	}

	listCredentialIds(githubUsername: string): string[] {
		return this.withDatabase((database) =>
			database
				.prepare("SELECT id FROM passkey_credentials WHERE normalized_username = ? ORDER BY id")
				.all(githubUsername.toLowerCase())
				.map((row) => z.string().parse(row["id"])),
		);
	}

	listDisplayMetadata(githubUsername: string): PasskeyDisplayMetadata[] {
		return this.withDatabase((database) =>
			database
				.prepare("SELECT transports FROM passkey_credentials WHERE normalized_username = ? ORDER BY rowid")
				.all(githubUsername.toLowerCase())
				.map((row) => ({
					transports:
						row["transports"] === null
							? []
							: transportsSchema.parse(JSON.parse(z.string().parse(row["transports"]))),
				})),
		);
	}

	registerCredential(credential: NewPasskeyCredential): boolean {
		return this.withDatabase((database) => {
			const result = database
				.prepare(`
					INSERT INTO passkey_credentials (id, normalized_username, github_username, public_key, counter, transports)
					VALUES (?, ?, ?, ?, ?, ?)
					ON CONFLICT(id) DO NOTHING
				`)
				.run(
					credential.id,
					credential.githubUsername.toLowerCase(),
					credential.githubUsername,
					credential.publicKey,
					credential.counter,
					credential.transports === undefined ? null : JSON.stringify(credential.transports),
				);
			return result.changes === 1;
		});
	}

	updateCounter(id: string, expected: number, next: number): boolean {
		return this.withDatabase((database) => {
			if (!counterSchema.safeParse(expected).success || !counterSchema.safeParse(next).success) {
				return false;
			}
			const result = database
				.prepare(`
					UPDATE passkey_credentials SET counter = ?1
					WHERE id = ?2 AND counter = ?3 AND (?1 > counter OR (?1 = 0 AND counter = 0))
				`)
				.run(next, id, expected);
			return result.changes === 1;
		});
	}

	private withDatabase<T>(operation: (database: DatabaseSync) => T): T {
		if (!this.database) throw new PasskeyStoreError();
		try {
			return operation(this.database);
		} catch (cause) {
			throw new PasskeyStoreError({ cause });
		}
	}
}
