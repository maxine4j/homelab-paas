import { request } from "node:http";
import { join } from "node:path";

import type { IStorageAccess } from "../store/internal-storage.ts";
import { atomicWriteFile, createFileIfMissing, mkdir } from "../util/file.ts";
import type { ISleep } from "../util/sleep.ts";
import { type DiscoveryFile, envoyDrainStatsPath } from "./types.ts";

/** Wire/filesystem boundary. Failures are translated by EnvoyClient. */
export interface IEnvoyTransport {
	createDiscoveryFile(name: DiscoveryFile, content: string): Promise<void>;
	writeDiscoveryFile(name: DiscoveryFile, content: string): Promise<void>;
	readDrainStats?(): Promise<{ status: number; body: string }>;
	readConfigDump(): Promise<{ status: number; body: string }>;
}

/** Atomic filesystem xDS updates and bounded access to a private admin API. */
export class NodeEnvoyTransport implements IEnvoyTransport {
	constructor(
		private readonly options: {
			directory: string;
			adminSocketPath: string;
			timeoutMs: number;
			maxResponseBytes: number;
		},
		private readonly sleep: ISleep,
		private readonly storage?: IStorageAccess,
	) {}

	async writeDiscoveryFile(name: DiscoveryFile, content: string): Promise<void> {
		const write = async () => {
			await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
			await atomicWriteFile(join(this.options.directory, name), content, { mode: 0o600 });
		};
		if (this.storage) await this.storage.use(write);
		else await write();
	}

	async createDiscoveryFile(name: DiscoveryFile, content: string): Promise<void> {
		const write = async () => {
			await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
			await createFileIfMissing(join(this.options.directory, name), content, { mode: 0o600 });
		};
		if (this.storage) await this.storage.use(write);
		else await write();
	}

	readConfigDump(): Promise<{ status: number; body: string }> {
		return this.read("/config_dump");
	}

	async isReady(): Promise<boolean> {
		const result = await this.read("/ready").catch(() => undefined);
		return result?.status === 200;
	}

	readDrainStats(): Promise<{ status: number; body: string }> {
		return this.read(envoyDrainStatsPath);
	}

	private read(path: string): Promise<{ status: number; body: string }> {
		return new Promise((resolve, reject) => {
			const req = request({ socketPath: this.options.adminSocketPath, path, agent: false }, (response) => {
				const chunks: Buffer[] = [];
				let bytes = 0;
				response.on("data", (chunk: Buffer) => {
					bytes += chunk.length;
					if (bytes > this.options.maxResponseBytes) {
						const error = new Error("Envoy response exceeds byte limit");
						reject(error);
						req.destroy(error);
						return;
					}
					chunks.push(chunk);
				});
				response.on("error", reject);
				response.on("end", () => {
					if (!response.complete || response.statusCode === undefined) {
						reject(new Error("Envoy response is incomplete"));
						return;
					}
					resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString("utf8") });
				});
			});
			const deadline = new AbortController();
			void this.sleep(this.options.timeoutMs, deadline.signal).then(
				() => {
					if (!deadline.signal.aborted) {
						const error = new Error("Envoy admin request timed out");
						reject(error);
						req.destroy(error);
					}
				},
				(cause: unknown) => {
					if (!deadline.signal.aborted) req.destroy(new Error("Envoy admin deadline failed", { cause }));
				},
			);
			req.on("close", () => deadline.abort());
			req.on("error", reject);
			req.end();
		});
	}
}
