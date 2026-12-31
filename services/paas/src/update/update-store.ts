import { join } from "node:path";

import { type UiPaasUpdateAttempt, uiPaasUpdateFailureCodes, uiPaasUpdatePhases } from "@homelab-paas/shared-contracts";
import { z } from "zod";

import type * as files from "../util/file.ts";
import { parseYaml, stringifyYaml } from "../util/yaml.ts";
import { type UpdateRecovery, updateImagePattern } from "./types.ts";

const attemptIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
const attemptSchema = z
	.object({
		attemptId: attemptIdSchema,
		image: z.string().regex(updateImagePattern),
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
	/** The caller must hold the updater reservation when writing status or recovery. */
	writeLatest(attempt: UiPaasUpdateAttempt): Promise<void>;
	readRecovery(attemptId: string): Promise<UpdateRecovery | undefined>;
	writeRecovery(attemptId: string, recovery: UpdateRecovery): Promise<void>;
	removeRecovery(attemptId: string): Promise<void>;
}

export class UpdateStore implements IUpdateStore {
	constructor(
		private readonly fs: typeof files,
		private readonly directory = "/var/homelab-paas/_paas/update",
	) {}

	async readLatest(): Promise<UiPaasUpdateAttempt | undefined> {
		try {
			const path = join(this.directory, "latest.yaml");
			const source = await this.read(path);
			return source === undefined ? undefined : attemptSchema.parse(parseYaml(source, path));
		} catch (cause) {
			throw new Error("Cannot read latest update status", { cause });
		}
	}

	async writeLatest(attempt: UiPaasUpdateAttempt): Promise<void> {
		try {
			await this.write(join(this.directory, "latest.yaml"), attemptSchema.parse(attempt));
		} catch (cause) {
			throw new Error("Cannot write latest update status", { cause });
		}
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
