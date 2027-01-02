import { dirname, join } from "node:path";

import { z } from "zod";

import { platformDirectory, runtimeDirectory } from "../store/platform-paths.ts";
import type * as file from "../util/file.ts";
import type { EnrollmentRecord } from "./types.ts";

export const gatewayDirectory = join(platformDirectory, "tailscale");
export const enrollmentKeyPath = join(runtimeDirectory, "enrollment.key");
export const forwardingConfig = {
	TCP: {
		"80": { TCPForward: "envoy-target:18080" },
		"443": { TCPForward: "envoy-target:18443" },
	},
};
const recordSchema = z.strictObject({
	version: z.literal(1),
	clusterId: z.string(),
	phase: z.enum(["submitted", "approval", "registered", "lost", "failed"]),
	settleAfter: z.number().finite().optional(),
	nodeId: z.string().optional(),
});
const daemonStateSchema = z.record(z.string(), z.base64().nullable());

type Files = Pick<typeof file, "lstat" | "mkdir" | "readFile" | "atomicWriteFile" | "rm" | "readdir" | "isFileError">;

export interface ITailscaleStorage {
	readRecord(): Promise<EnrollmentRecord | undefined>;
	writeRecord(record: EnrollmentRecord): Promise<void>;
	hasState(): Promise<boolean>;
	prepare(): Promise<void>;
	hasEnrollmentKey(): Promise<boolean>;
	/** Removes the transient input before returning the key to the single enrollment worker. */
	takeEnrollmentKey(): Promise<string | undefined>;
}

export class TailscaleStorage implements ITailscaleStorage {
	constructor(
		private readonly fs: Files,
		private readonly directory: string,
		private readonly uid: number,
		private readonly clusterId: string,
		private readonly keyPath = enrollmentKeyPath,
	) {}

	async readRecord(): Promise<EnrollmentRecord | undefined> {
		await this.prepareRoot();
		const path = join(this.directory, "enrollment.json");
		if (!(await this.check(path, false))) return undefined;
		const record = recordSchema.parse(JSON.parse((await this.fs.readFile(path)) ?? ""));
		if (record.clusterId !== this.clusterId) throw new Error("Tailscale record belongs to another cluster");
		return record;
	}

	async writeRecord(record: EnrollmentRecord): Promise<void> {
		await this.prepareRoot();
		const path = join(this.directory, "enrollment.json");
		await this.check(path, false);
		await this.fs.atomicWriteFile(path, JSON.stringify(record), { mode: 0o600 });
	}

	async hasState(): Promise<boolean> {
		const node = join(this.directory, "node");
		await this.prepareRoot();
		if (!(await this.check(node, true))) return false;
		await this.checkDaemonTree(node);
		const path = join(node, "tailscaled.state");
		if (!(await this.check(path, false))) return false;
		const content = await this.fs.readFile(path);
		try {
			const state = daemonStateSchema.safeParse(JSON.parse(content ?? ""));
			return state.success && Object.keys(state.data).length > 0;
		} catch {
			return false;
		}
	}

	async prepare(): Promise<void> {
		await this.prepareRoot();
		await this.hasState();
		await this.ensureDirectory(join(this.directory, "node"));
		const forward = join(this.directory, "forward");
		await this.ensureDirectory(forward);
		const config = join(forward, "serve.json");
		const contents = JSON.stringify(forwardingConfig);
		if (!(await this.check(config, false)) || (await this.fs.readFile(config)) !== contents)
			await this.fs.atomicWriteFile(config, contents, { mode: 0o600 });
	}

	hasEnrollmentKey(): Promise<boolean> {
		return this.check(this.keyPath, false);
	}

	async takeEnrollmentKey(): Promise<string | undefined> {
		if (!(await this.hasEnrollmentKey())) return undefined;
		const info = await this.fs.lstat(this.keyPath);
		const content = info.size <= 513 ? await this.fs.readFile(this.keyPath) : undefined;
		await this.fs.rm(this.keyPath);
		const key = content?.replace(/\n$/, "");
		if (!key || key.length > 512 || /[^a-zA-Z0-9_-]/.test(key)) throw new Error("Invalid Tailscale enrollment key");
		return key;
	}

	private async prepareRoot(): Promise<void> {
		// The shared storage parent is initialized by the control plane.
		for (let parent = dirname(this.directory); parent !== "/"; parent = dirname(parent)) {
			const entry = await this.fs.lstat(parent);
			if (!entry.isDirectory() || (entry.uid !== this.uid && entry.uid !== 0))
				throw new Error("Unsafe Tailscale storage parent");
		}
		await this.ensureDirectory(this.directory);
	}

	private async ensureDirectory(path: string): Promise<void> {
		if (!(await this.check(path, true))) await this.fs.mkdir(path, { mode: 0o700 });
		if (!(await this.check(path, true))) throw new Error("Missing Tailscale storage");
	}

	private async check(path: string, directory: boolean): Promise<boolean> {
		const kind = await this.inspectEntry(path);
		if (kind === undefined) return false;
		if ((kind === "directory") !== directory) throw new Error("Unsafe Tailscale storage entry");
		return true;
	}

	private async checkDaemonTree(directory: string): Promise<void> {
		for (const entry of await this.fs.readdir(directory)) {
			const path = join(directory, entry);
			if ((await this.inspectEntry(path)) === "directory") await this.checkDaemonTree(path);
		}
	}

	private async inspectEntry(path: string): Promise<"directory" | "file" | undefined> {
		try {
			const info = await this.fs.lstat(path);
			const directory = info.isDirectory();
			if (
				info.uid !== this.uid
				|| (!directory && (!info.isFile() || info.nlink !== 1))
				|| (info.mode & 0o7777) !== (directory ? 0o700 : 0o600)
			)
				throw new Error("Unsafe Tailscale storage entry");
			return directory ? "directory" : "file";
		} catch (error) {
			if (this.fs.isFileError(error, "ENOENT")) return undefined;
			throw error;
		}
	}
}
