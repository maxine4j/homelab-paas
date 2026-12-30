import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mkdtemp, rm, stat } from "../../util/file.ts";
import { PasskeyStore } from "./passkey-store.ts";
import type { NewPasskeyCredential } from "./types.ts";

const credential = {
	id: "credential-1",
	githubUsername: "OctoCat",
	publicKey: Uint8Array.of(0, 127, 255),
	counter: 0,
	transports: ["internal", "hybrid"],
} satisfies NewPasskeyCredential;

describe("PasskeyStore", () => {
	let directory: string;
	let databasePath: string;
	let store: PasskeyStore;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "paas-passkeys-"));
		databasePath = join(directory, "auth", "passkeys.sqlite");
		store = new PasskeyStore(databasePath);
		await store.initialize();
	});

	afterEach(async () => {
		store.close();
		await rm(directory, { recursive: true, force: true });
	});

	it("reopens credentials and stable user handles with private permissions", async () => {
		const userHandle = store.getOrCreateUserHandle("octocat");
		expect(userHandle).toHaveLength(32);
		expect(store.registerCredential(credential)).toBe(true);
		store.close();
		store = new PasskeyStore(databasePath);
		await store.initialize();

		expect(store.getOrCreateUserHandle("OCTOCAT")).toEqual(userHandle);
		expect(store.getOrCreateUserHandle("someone-else")).not.toEqual(userHandle);
		expect(store.findCredential(credential.id)).toEqual({ ...credential, userHandle });
		expect((await stat(join(directory, "auth"))).mode & 0o777).toBe(0o700);
		expect((await stat(databasePath)).mode & 0o777).toBe(0o600);
	});

	it("groups multiple credentials by case-insensitive owner and preserves GitHub spelling", () => {
		const userHandle = store.getOrCreateUserHandle(credential.githubUsername);
		store.getOrCreateUserHandle("someone-else");
		expect(store.registerCredential(credential)).toBe(true);
		expect(
			store.registerCredential({
				...credential,
				id: "credential-2",
				githubUsername: "octocat",
				transports: undefined,
			}),
		).toBe(true);
		expect(store.registerCredential({ ...credential, id: "credential-3", githubUsername: "someone-else" })).toBe(
			true,
		);

		expect(store.listCredentialIds("OCTOCAT")).toEqual(["credential-1", "credential-2"]);
		expect(store.listCredentialIds("someone-else")).toEqual(["credential-3"]);
		expect(store.listCredentialIds("unknown")).toEqual([]);
		expect(store.listDisplayMetadata("OCTOCAT")).toEqual([
			{ transports: ["internal", "hybrid"] },
			{ transports: [] },
		]);
		expect(store.listDisplayMetadata("someone-else")).toEqual([{ transports: ["internal", "hybrid"] }]);
		expect(store.listDisplayMetadata("unknown")).toEqual([]);
		expect(store.findCredential("unknown")).toBeUndefined();
		expect(store.findCredential("credential-2")).toMatchObject({ githubUsername: "octocat", userHandle });
		expect(store.findCredential("credential-2")?.transports).toBeUndefined();
	});

	it("rejects duplicate credential IDs without replacing key material or ownership", () => {
		const userHandle = store.getOrCreateUserHandle(credential.githubUsername);
		store.getOrCreateUserHandle("someone-else");
		expect(store.registerCredential(credential)).toBe(true);
		expect(
			store.registerCredential({
				...credential,
				githubUsername: "someone-else",
				publicKey: Uint8Array.of(9),
				counter: 10,
			}),
		).toBe(false);

		expect(store.listCredentialIds("someone-else")).toEqual([]);
		expect(store.findCredential(credential.id)).toEqual({ ...credential, userHandle });
	});

	it("updates the counter only from the expected value and accepts zero-to-zero", async () => {
		store.getOrCreateUserHandle(credential.githubUsername);
		expect(store.registerCredential(credential)).toBe(true);
		const other = new PasskeyStore(databasePath);
		await other.initialize();
		try {
			expect(store.updateCounter(credential.id, 0, 0)).toBe(true);
			expect(other.updateCounter(credential.id, 0, 1)).toBe(true);
			expect(store.updateCounter(credential.id, 0, 2)).toBe(false);
			expect(store.updateCounter(credential.id, 1, 1)).toBe(false);
			expect(store.updateCounter(credential.id, 1, 0)).toBe(false);
			expect(store.updateCounter("unknown", 0, 1)).toBe(false);
			expect(store.updateCounter(credential.id, 1, 2)).toBe(true);
			expect(other.findCredential(credential.id)?.counter).toBe(2);
		} finally {
			other.close();
		}
	});
});
