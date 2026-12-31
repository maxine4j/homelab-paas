import { tmpdir } from "node:os";
import { join } from "node:path";

import type { UiPaasUpdateAttempt } from "@homelab-paas/shared-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as files from "../util/file.ts";
import { stringifyYaml } from "../util/yaml.ts";
import { UpdateStore } from "./update-store.ts";

const attempt: UiPaasUpdateAttempt = {
	attemptId: "4275ae47-4bd2-41ee-b81d-17ccf0b4ff54",
	image: `ghcr.io/example/paas@sha256:${"a".repeat(64)}`,
	phase: "preparing",
	startedAt: "2025-01-01T00:00:00.000Z",
	updatedAt: "2025-01-01T00:00:00.000Z",
};
const recovery = {
	priorContainerId: "b".repeat(64),
	priorImageId: `sha256:${"c".repeat(64)}`,
	priorContainerName: "homelab-paas-paas-1",
	bootstrapBytes: Buffer.from([0xef, 0xbb, 0xbf, 0x0d, 0x0a]),
};
let directory: string;
let store: UpdateStore;

beforeEach(async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-update-test-"));
	directory = join(root, "update");
	store = new UpdateStore(files, directory);
});

afterEach(async () => {
	await files.rm(join(directory, ".."), { recursive: true, force: true });
});

it("persists status and private recovery separately for fresh store instances", async () => {
	expect(await store.readLatest()).toBeUndefined();
	expect(await store.readRecovery(attempt.attemptId)).toBeUndefined();
	await store.writeLatest(attempt);
	await store.writeRecovery(attempt.attemptId, recovery);
	const failed = { ...attempt, phase: "rolled-back", failureCode: "health-timeout" } as const;
	await store.writeLatest(failed);
	const fresh = new UpdateStore(files, directory);
	expect(await fresh.readLatest()).toEqual(failed);
	expect(await fresh.readRecovery(attempt.attemptId)).toEqual(recovery);
	expect((await files.stat(directory)).mode & 0o777).toBe(0o700);
	for (const name of await files.readdir(directory)) {
		expect((await files.stat(join(directory, name))).mode & 0o777).toBe(0o600);
	}
	await fresh.removeRecovery(attempt.attemptId);
	expect(await store.readRecovery(attempt.attemptId)).toBeUndefined();
	expect(await store.readLatest()).toEqual(failed);
});

it("projects only sanctioned public fields when reading and writing", async () => {
	const additional = { ...attempt, ...recovery, diagnostics: "private-text" };
	await store.writeLatest(additional);
	const path = join(directory, "latest.yaml");
	expect(await files.readFile(path)).toBe(stringifyYaml({ ...attempt, recent: [] }));
	await files.atomicWriteFile(path, stringifyYaml({ ...attempt, diagnostics: "private-text" }));
	expect(await store.readLatest()).toEqual(attempt);
	expect((await store.readHistory()).recent).toEqual([]);
});

it("archives only terminal attempts, newest first, with bounded history and atomic upserts", async () => {
	for (let index = 0; index < 22; index++) {
		const next = { ...attempt, attemptId: `attempt-${index}` };
		await store.writeLatest(next);
		await store.writeLatest({ ...next, phase: "succeeded" });
	}
	const reopened = new UpdateStore(files, directory);
	const history = await reopened.readHistory();
	expect(history.latest).toMatchObject({ attemptId: "attempt-21", phase: "succeeded" });
	expect(history.recent.map(({ attemptId }) => attemptId)).toEqual(
		Array.from({ length: 20 }, (_, index) => `attempt-${20 - index}`),
	);
	const failing = new UpdateStore(
		{ ...files, atomicWriteFile: vi.fn().mockRejectedValue(new Error("disk full")) },
		directory,
	);
	await expect(failing.writeLatest(attempt)).rejects.toThrow("Cannot write latest update status");
	expect(await reopened.readHistory()).toEqual(history);
});

it("ignores a late release for a previous attempt", async () => {
	await store.writeLatest(attempt);
	await store.release(attempt.attemptId);
	expect(await new UpdateStore(files, directory).isReleased(attempt.attemptId)).toBe(true);
	await store.removeRelease(attempt.attemptId);
	await store.writeLatest({ ...attempt, phase: "failed", failureCode: "launch-failed" });
	await store.writeLatest({ ...attempt, attemptId: "next-attempt" });
	await store.release(attempt.attemptId);
	expect(await store.isReleased("next-attempt")).toBe(false);
	expect(await store.isReleased(attempt.attemptId)).toBe(false);
});

it.each([
	{ phase: "unknown" },
	{ image: "ghcr.io/example/paas:v1" },
	{ attemptId: "../credentials" },
	{ updatedAt: "yesterday" },
	{ updatedAt: "2024-01-01T00:00:00.000Z" },
	{ phase: "failed" },
	{ phase: "failed", failureCode: "private-text" },
	{ phase: "succeeded", failureCode: "pull-failed" },
])("rejects invalid persisted state and preserves it for diagnosis (%j)", async (invalid) => {
	await store.writeLatest(attempt);
	const path = join(directory, "latest.yaml");
	const content = stringifyYaml({ ...attempt, ...invalid });
	await files.atomicWriteFile(path, content);
	await expect(store.readLatest()).rejects.toThrow("Cannot read latest update status");
	expect(await files.readFile(path)).toBe(content);
});

it("validates recovery records and rejects unsafe attempt paths", async () => {
	await expect(store.writeRecovery("../credentials", recovery)).rejects.toThrow(/recovery/);
	await expect(store.writeRecovery(attempt.attemptId, { ...recovery, priorImageId: "latest" })).rejects.toThrow(
		/recovery/,
	);
	await store.writeRecovery(attempt.attemptId, recovery);
	const path = join(directory, `recovery-${attempt.attemptId}.yaml`);
	await files.atomicWriteFile(path, stringifyYaml({ ...recovery, bootstrapBytes: "noncanonical " }));
	await expect(store.readRecovery(attempt.attemptId)).rejects.toThrow(/recovery/);
});
