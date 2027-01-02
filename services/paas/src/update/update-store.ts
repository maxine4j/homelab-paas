import { join } from "node:path";

import {
	isTerminalPaasUpdate,
	type UiPaasUpdateAttempt,
	uiPaasUpdateFailureCodes,
	uiPaasUpdatePhases,
} from "@homelab-paas/shared-contracts";
import { z } from "zod";

import { buildRevisionPattern, stableVersionPattern } from "../releases/types.ts";
import { updateDirectory } from "../store/platform-paths.ts";
import type * as files from "../util/file.ts";
import { parseYaml, stringifyYaml } from "../util/yaml.ts";
import { type UpdateRecovery, updateAttemptIdPattern, updateImagePattern } from "./types.ts";

const attemptIdSchema = z.string().regex(updateAttemptIdPattern);
const attemptSchema = z
	.object({
		attemptId: attemptIdSchema,
		image: z.string().regex(updateImagePattern),
		targetVersion: z
			.string()
			.max(128)
			.refine((version) => stableVersionPattern.test(version) || buildRevisionPattern.test(version))
			.optional(),
		phase: z.enum(uiPaasUpdatePhases),
		startedAt: z.iso.datetime(),
		updatedAt: z.iso.datetime(),
		failureCode: z.enum(uiPaasUpdateFailureCodes).optional(),
	})
	.refine(({ startedAt, updatedAt }) => Date.parse(updatedAt) >= Date.parse(startedAt))
	.refine(({ phase, failureCode }) => {
		if (phase === "rolling-back") return true;
		const failed = phase === "failed" || phase === "rolled-back" || phase === "rollback-failed";
		return failed === (failureCode !== undefined);
	});

const historyLimit = 20;
const recordSchema = z
	.intersection(
		attemptSchema,
		z.object({
			recent: z
				.array(attemptSchema.refine(({ phase }) => isTerminalPaasUpdate(phase)))
				.max(historyLimit)
				.default([]),
		}),
	)
	.refine(
		({ attemptId, recent }) =>
			new Set([attemptId, ...recent.map((item) => item.attemptId)]).size === recent.length + 1,
	);

const recoverySchema = z.object({
	priorContainerId: z.string().regex(/^[a-f0-9]{64}$/),
	priorImageId: z.string().regex(/^sha256:[a-f0-9]{64}$/),
	priorContainerName: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
	bootstrapBytes: z
		.base64()
		.min(4)
		.refine((value) => Buffer.from(value, "base64").toString("base64") === value),
});

export interface IUpdateStore {
	/** Returns validated public fields only. Absence means no attempt has been recorded. */
	readLatest(): Promise<UiPaasUpdateAttempt | undefined>;
	readHistory(): Promise<{ latest: UiPaasUpdateAttempt | null; recent: UiPaasUpdateAttempt[] }>;
	/** The caller must hold the updater reservation when writing status or recovery. */
	writeLatest(attempt: UiPaasUpdateAttempt): Promise<void>;
	readRecovery(attemptId: string): Promise<UpdateRecovery | undefined>;
	writeRecovery(attemptId: string, recovery: UpdateRecovery): Promise<void>;
	removeRecovery(attemptId: string): Promise<void>;
	release(attemptId: string): Promise<void>;
	isReleased(attemptId: string): Promise<boolean>;
	removeRelease(attemptId: string): Promise<void>;
}

export class UpdateStore implements IUpdateStore {
	constructor(
		private readonly fs: typeof files,
		private readonly directory = updateDirectory,
	) {}

	async readLatest(): Promise<UiPaasUpdateAttempt | undefined> {
		return (await this.readHistory()).latest ?? undefined;
	}

	async readHistory(): Promise<{ latest: UiPaasUpdateAttempt | null; recent: UiPaasUpdateAttempt[] }> {
		try {
			const path = join(this.directory, "latest.yaml");
			const source = await this.read(path);
			if (source === undefined) return { latest: null, recent: [] };
			const { recent, ...latest } = recordSchema.parse(parseYaml(source, path));
			return { latest, recent };
		} catch (cause) {
			throw new Error("Cannot read latest update status", { cause });
		}
	}

	async writeLatest(attempt: UiPaasUpdateAttempt): Promise<void> {
		try {
			const { latest, recent } = await this.readHistory();
			const history =
				latest && latest.attemptId !== attempt.attemptId && isTerminalPaasUpdate(latest.phase)
					? [latest, ...recent].slice(0, historyLimit)
					: recent;
			await this.write(
				join(this.directory, "latest.yaml"),
				recordSchema.parse({
					...attemptSchema.parse(attempt),
					recent: history,
				}),
			);
		} catch (cause) {
			throw new Error("Cannot write latest update status", { cause });
		}
	}

	async release(attemptId: string): Promise<void> {
		const latest = await this.readLatest();
		if (latest?.attemptId !== attemptId || latest.phase !== "preparing") return;
		await this.write(this.releasePath(attemptId), attemptId);
		const current = await this.readLatest();
		if (current?.attemptId !== attemptId || current.phase !== "preparing") await this.removeRelease(attemptId);
	}

	async isReleased(attemptId: string): Promise<boolean> {
		const path = this.releasePath(attemptId);
		const source = await this.read(path);
		return source !== undefined && parseYaml(source, path) === attemptId;
	}

	async removeRelease(attemptId: string): Promise<void> {
		if (await this.directoryExists()) await this.fs.rm(this.releasePath(attemptId), { force: true });
	}

	async readRecovery(attemptId: string): Promise<UpdateRecovery | undefined> {
		try {
			const path = this.recoveryPath(attemptId);
			const source = await this.read(path);
			if (source === undefined) return undefined;
			const recovery = recoverySchema.parse(parseYaml(source, path));
			return { ...recovery, bootstrapBytes: Buffer.from(recovery.bootstrapBytes, "base64") };
		} catch (cause) {
			throw new Error("Cannot read update recovery record", { cause });
		}
	}

	async writeRecovery(attemptId: string, recovery: UpdateRecovery): Promise<void> {
		try {
			const path = this.recoveryPath(attemptId);
			const encoded = recoverySchema.parse({
				...recovery,
				bootstrapBytes: Buffer.from(recovery.bootstrapBytes).toString("base64"),
			});
			await this.write(path, encoded);
		} catch (cause) {
			throw new Error("Cannot write update recovery record", { cause });
		}
	}

	async removeRecovery(attemptId: string): Promise<void> {
		try {
			const path = this.recoveryPath(attemptId);
			if (await this.directoryExists()) await this.fs.rm(path, { force: true });
		} catch (cause) {
			throw new Error("Cannot remove update recovery record", { cause });
		}
	}

	private releasePath(attemptId: string): string {
		return join(this.directory, `release-${attemptIdSchema.parse(attemptId)}.yaml`);
	}

	private recoveryPath(attemptId: string): string {
		return join(this.directory, `recovery-${attemptIdSchema.parse(attemptId)}.yaml`);
	}

	private async directoryExists(): Promise<boolean> {
		try {
			if (!(await this.fs.lstat(this.directory)).isDirectory())
				throw new Error("Expected a real update directory");
			return true;
		} catch (error) {
			if (this.fs.isFileError(error, "ENOENT")) return false;
			throw error;
		}
	}

	private async read(path: string): Promise<string | undefined> {
		if (!(await this.directoryExists())) return undefined;
		try {
			if (!(await this.fs.lstat(path)).isFile()) throw new Error("Expected a regular update file");
		} catch (error) {
			if (this.fs.isFileError(error, "ENOENT")) return undefined;
			throw error;
		}
		return this.fs.readFile(path);
	}

	private async write(path: string, value: unknown): Promise<void> {
		await this.fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
		if (!(await this.directoryExists())) throw new Error("Missing update directory");
		await this.fs.chmod(this.directory, 0o700);
		await this.fs.atomicWriteFile(path, stringifyYaml(value), { mode: 0o600 });
	}
}
