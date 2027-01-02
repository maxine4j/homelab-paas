import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mkdtemp, rm, stat, writeFile } from "../../util/file.ts";
import { AuthStore, AuthStoreError } from "./auth-store.ts";
import type { VerifiedPasskeyRegistration } from "./types.ts";

const baseDomain = "example.test";
const minute = 60_000;
const day = 24 * 60 * minute;
const handle = new Uint8Array(32).fill(7);
const credential = {
	id: "credential-1",
	publicKey: Uint8Array.of(0, 127, 255),
	counter: 0,
	transports: ["internal", "hybrid"],
} satisfies VerifiedPasskeyRegistration;

describe("AuthStore", () => {
	let directory: string;
	let databasePath: string;
	let now: number;
	let store: AuthStore;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "paas-auth-"));
		databasePath = join(directory, "auth", "auth.sqlite");
		now = 100_000_000;
		store = new AuthStore(databasePath, baseDomain, () => now);
	});

	afterEach(async () => {
		store.close();
		await rm(directory, { recursive: true, force: true });
	});

	const completeSetup = (generation: string) =>
		store.completeSetup({
			generation,
			username: "Operator",
			email: "ops@example.test",
			userHandle: handle,
			credential,
		});

	const authorizeSetup = (code: string) => {
		const checked = store.checkSetupCode(code);
		if (checked.state !== "authorized") throw new Error("Expected an authorized setup code");
		return checked.generation;
	};

	const onboard = async () => {
		await store.initializeFresh();
		const issued = store.issueSetupCode();
		if (!issued) throw new Error("Expected a new setup code");
		const session = completeSetup(authorizeSetup(issued.code));
		if (!session) throw new Error("Expected a management session");
		return session;
	};

	it("opens only an initialized database with the immutable domain and private permissions", async () => {
		await expect(store.open()).rejects.toBeInstanceOf(AuthStoreError);
		await expect(stat(databasePath)).rejects.toBeDefined();
		await store.initializeFresh();
		store.close();
		await store.open();
		expect(store.getSetupStatus()).toBe("incomplete");
		expect((await stat(join(directory, "auth"))).mode & 0o777).toBe(0o700);
		expect((await stat(databasePath)).mode & 0o777).toBe(0o600);
		await expect(new AuthStore(databasePath, "different.test").open()).rejects.toBeInstanceOf(AuthStoreError);
	});

	it("fails closed if a completed database disappears or is replaced with corrupt data", async () => {
		await onboard();
		store.close();
		await rm(databasePath);
		await expect(store.open()).rejects.toBeInstanceOf(AuthStoreError);
		await expect(stat(databasePath)).rejects.toBeDefined();
		await writeFile(databasePath, "corrupt");
		await expect(store.open()).rejects.toBeInstanceOf(AuthStoreError);
		await expect(store.initializeFresh()).rejects.toBeInstanceOf(AuthStoreError);
	});

	it("persists setup completion, one credential, and the first session atomically", async () => {
		const session = await onboard();
		const other = new AuthStore(databasePath, baseDomain, () => now);
		try {
			await other.initializeFresh();
			expect(other.getSetupStatus()).toBe("complete");
			expect(other.issueSetupCode()).toBeUndefined();
			expect(other.checkSetupCode("ignored")).toEqual({ state: "closed" });
			expect(other.findSession(session.token, "management")).toEqual({
				id: session.id,
				user: { id: session.user.id, username: "Operator", email: "ops@example.test", role: "admin" },
				audience: "management",
				expiresAt: now + 7 * day,
			});
			expect(other.findCredential(credential.id)).toMatchObject({ ...credential, userHandle: handle });
			expect(other.listPasskeys(session.user.id)).toEqual([
				{ id: credential.id, createdAt: now, transports: credential.transports },
			]);
		} finally {
			other.close();
		}
	});

	it("expires codes and invalidates old registration attempts when reissuing", async () => {
		await store.initializeFresh();
		const first = store.issueSetupCode()!;
		const firstGeneration = authorizeSetup(first.code);
		const second = store.issueSetupCode()!;
		expect(second.code).not.toEqual(first.code);
		expect(completeSetup(firstGeneration)).toBeUndefined();
		expect(store.checkSetupCode(first.code)).toEqual({ state: "invalid" });
		const secondGeneration = authorizeSetup(second.code);
		now += 30 * minute;
		expect(completeSetup(secondGeneration)).toBeUndefined();
		expect(store.checkSetupCode(second.code)).toEqual({ state: "invalid" });
		const third = store.issueSetupCode()!;
		const thirdGeneration = authorizeSetup(third.code);
		expect(completeSetup(thirdGeneration)).toBeDefined();
		expect(completeSetup(thirdGeneration)).toBeUndefined();
	});

	it("retains failed-attempt limits across handles and clears the window after five minutes", async () => {
		await store.initializeFresh();
		const issued = store.issueSetupCode()!;
		for (let index = 0; index < 10; index++) {
			expect(store.checkSetupCode("wrong")).toEqual({ state: "invalid" });
		}
		store.close();
		await store.open();
		expect(store.checkSetupCode(issued.code)).toEqual({ state: "rate-limited" });
		now += 5 * minute;
		expect(store.checkSetupCode(issued.code)).toMatchObject({ state: "authorized" });
	});

	it("rolls back setup when its session cannot be written", async () => {
		await store.initializeFresh();
		const issued = store.issueSetupCode()!;
		const generation = authorizeSetup(issued.code);
		const disk = new DatabaseSync(databasePath);
		try {
			disk.exec(
				"CREATE TRIGGER test_break_session BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'fail'); END",
			);
			expect(() => completeSetup(generation)).toThrow(AuthStoreError);
			expect(store.getSetupStatus()).toBe("incomplete");
			expect(store.findCredential(credential.id)).toBeUndefined();
			expect(disk.prepare("SELECT count(*) AS total FROM users").get()?.["total"]).toBe(0);
			disk.exec("DROP TRIGGER test_break_session");
			expect(completeSetup(generation)).toBeDefined();
		} finally {
			disk.close();
		}
	});

	it("rolls back counter changes if session issuance fails", async () => {
		const constantBytes = (size: number) => Buffer.alloc(size, 3);
		store = new AuthStore(databasePath, baseDomain, () => now, constantBytes);
		const first = await onboard();
		expect(() => store.authenticateCredential(credential.id, 0, 1, "management")).toThrow(AuthStoreError);
		expect(store.findCredential(credential.id)?.counter).toBe(0);
		expect(store.findSession(first.token, "management")?.user.id).toBe(first.user.id);
	});

	it("stores only hashes, isolates audiences, expires without sliding, and revokes independently", async () => {
		await store.initializeFresh();
		const issued = store.issueSetupCode()!;
		const disk = new DatabaseSync(databasePath, { readOnly: true });
		try {
			const hash = (input: string) => createHash("sha256").update(input).digest("hex");
			expect(disk.prepare("SELECT lower(hex(code_hash)) AS hash FROM setup").get()?.["hash"]).toBe(
				hash(issued.code),
			);
			const management = completeSetup(authorizeSetup(issued.code))!;
			const internal = store.authenticateCredential(credential.id, 0, 0, "internal")!;
			const publicSession = store.authenticateCredential(credential.id, 0, 0, "public")!;
			expect(management.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(
				disk.prepare("SELECT lower(hex(token_hash)) AS hash FROM sessions WHERE id = ?").get(management.id)?.[
					"hash"
				],
			).toBe(hash(management.token));
			expect(disk.prepare("SELECT code_hash FROM setup").get()?.["code_hash"]).toBeNull();
			expect(store.findSession(management.token, "internal")).toBeUndefined();
			expect(store.findSession(internal.token, "public")).toBeUndefined();
			expect(store.findSession(publicSession.token, "management")).toBeUndefined();
			store.revokeSession(management.token, "internal");
			expect(store.findSession(management.token, "management")).toBeDefined();
			store.revokeSession(management.token, "management");
			expect(store.findSession(management.token, "management")).toBeUndefined();
			now += 6 * day;
			expect(store.findSession(publicSession.token, "public")).toBeDefined();
			now += day;
			expect(store.findSession(publicSession.token, "public")).toBeUndefined();
			expect(store.findSession(internal.token, "internal")).toBeDefined();
			now += 23 * day;
			expect(store.findSession(internal.token, "internal")).toBeUndefined();
		} finally {
			disk.close();
		}
	});

	it("prevents removing the last credential and rejects stale or removed credentials at sign-in", async () => {
		const first = await onboard();
		const owner = first.user.id;
		const second = { ...credential, id: "credential-2" };
		expect(store.removePasskey(owner, credential.id)).toBe("last");
		expect(store.addPasskey(owner, credential)).toBe(false);
		expect(store.addPasskey(owner, second)).toBe(true);
		expect(store.removePasskey("another-user", second.id)).toBe("missing");
		expect(store.authenticateCredential(second.id, 0, 1, "management")).toBeDefined();
		expect(store.authenticateCredential(second.id, 0, 2, "management")).toBeUndefined();
		expect(store.authenticateCredential(second.id, 1, 1, "management")).toBeUndefined();
		expect(store.removePasskey(owner, second.id)).toBe("removed");
		expect(store.authenticateCredential(second.id, 1, 2, "management")).toBeUndefined();
		expect(store.removePasskey(owner, credential.id)).toBe("last");
	});
});
