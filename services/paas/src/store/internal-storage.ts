import { join } from "node:path/posix";

import { envoyDrainStatsPath } from "../envoy/types.ts";
import type * as files from "../util/file.ts";
import { stringifyYaml } from "../util/yaml.ts";
import {
	configDirectory,
	dataDirectory,
	envoyAdminDirectory,
	envoyDirectory,
	runtimeDirectory,
	staticIngressDirectory,
} from "./platform-paths.ts";
import type { InternalRetention } from "./types.ts";

export const envoyAdminSocketPath = join(envoyAdminDirectory, "admin.sock");
const staticIngressSocket = "static.sock";
export const staticIngressSocketPath = join(staticIngressDirectory, staticIngressSocket);
const ingressAuthSocket = "auth.sock";
export const ingressAuthSocketPath = join(staticIngressDirectory, ingressAuthSocket);
export const authSocket = (network: "internet" | "tailscale"): string =>
	network === "internet" ? ingressAuthSocketPath : join(staticIngressDirectory, "tail-auth.sock");
export const staticSocket = (network: "internet" | "tailscale"): string =>
	network === "internet" ? staticIngressSocketPath : join(staticIngressDirectory, "tail-static.sock");
export const platformSocket = (network: "internet" | "tailscale"): string =>
	join(staticIngressDirectory, network === "internet" ? "platform.sock" : "tail-platform.sock");

export interface IStorageAccess {
	/** Ordinary operations may overlap; maintenance waits for them and excludes new operations. */
	use<T>(operation: () => Promise<T>): Promise<T>;
}

export interface IInternalStorage extends IStorageAccess {
	/** Creates private internal directories and generates the Envoy bootstrap. */
	initialize(): Promise<void>;
	/** Deletes recognized obsolete generated artifacts only. Rejects on unsafe directories or I/O failure. */
	cleanup(retain: () => InternalRetention): Promise<void>;
}

/** Filesystem boundary for platform-owned output, including exclusion of live Git/static/file operations. */
export class InternalStorage implements IInternalStorage {
	private barrier: Promise<void> = Promise.resolve();
	private readonly active = new Set<Promise<unknown>>();
	constructor(
		private readonly fs: typeof files,
		private readonly root = dataDirectory,
		private readonly runtime = runtimeDirectory,
		private readonly configurationDirectory = configDirectory,
	) {}

	use<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.barrier.then(operation);
		this.active.add(result);
		void result.finally(() => this.active.delete(result)).catch(() => {});
		return result;
	}

	maintain<T>(operation: () => Promise<T>): Promise<T> {
		const pending = [this.barrier, ...this.active];
		const result = Promise.allSettled(pending).then(operation);
		this.barrier = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	async initialize(): Promise<void> {
		try {
			const staticDirectory = join(this.runtime, "static-ingress");
			for (const path of [
				this.root,
				join(this.root, "services"),
				this.path(),
				this.path("auth"),
				this.path("envoy"),
				this.path("grafana"),
				this.path("git"),
				this.path("tailscale"),
				this.path("telemetry"),
				this.path("tls"),
				this.path("tls/ingress"),
				this.path("update"),
				this.configurationDirectory,
				join(this.configurationDirectory, "env"),
				this.runtime,
				join(this.runtime, "envoy-admin"),
				staticDirectory,
			])
				await this.directory(path, 0o700);
			await this.directory(this.path("grafana/dashboards"), 0o755);
			// Node removes its socket on close. An abrupt process exit can leave it behind.
			for (const name of [
				staticIngressSocket,
				ingressAuthSocket,
				"tail-auth.sock",
				"tail-static.sock",
				"platform.sock",
				"tail-platform.sock",
				...(await this.fs.readdir(staticDirectory)).filter((name) => /^web-[a-f0-9]{32}\.sock$/.test(name)),
			]) {
				const socket = join(staticDirectory, name);
				const existing = await this.fs.lstat(socket).catch((error: unknown) => {
					if (this.fs.isFileError(error, "ENOENT")) return undefined;
					throw error;
				});
				if (existing) {
					if (!existing.isSocket()) throw new Error("Expected a Unix socket at the ingress listener path");
					await this.fs.rm(socket);
				}
			}
			await this.fs.atomicWriteFile(
				this.path("envoy/envoy.yaml"),
				stringifyYaml({
					node: { id: "homelab-paas-envoy", cluster: "homelab-paas" },
					admin: {
						address: { pipe: { path: envoyAdminSocketPath, mode: 0o600 } },
						allow_paths: [{ exact: "/ready" }, { exact: "/config_dump" }, { exact: envoyDrainStatsPath }],
					},
					dynamic_resources: {
						cds_config: {
							resource_api_version: "V3",
							path_config_source: { path: join(envoyDirectory, "cds.yaml") },
						},
						lds_config: {
							resource_api_version: "V3",
							path_config_source: { path: join(envoyDirectory, "lds.yaml") },
						},
					},
				}),
				{ mode: 0o600 },
			);
		} catch (cause) {
			throw new Error("Cannot initialize internal platform storage; check paths and permissions", { cause });
		}
	}

	cleanup(retain: () => InternalRetention): Promise<void> {
		return this.maintain(async () => {
			try {
				await this.directory(this.path());
				await this.cleanGit(retain);
				await this.cleanStatic(retain);
				for (const directory of [this.path(), this.path("envoy"), this.path("tls"), this.path("tls/ingress")])
					await this.cleanTemporaryFiles(directory);
			} catch (cause) {
				throw new Error("Cannot clean internal platform output; will retry on the next cleanup", { cause });
			}
		});
	}

	private async cleanGit(retain: () => InternalRetention): Promise<void> {
		const root = this.path("git");
		for (const service of await this.entries(root)) {
			if (/^[a-f0-9]{64}$/.test(service)) {
				if (!retain().git.has(service)) await this.remove(join(root, service));
				continue;
			}
			if (!this.identity(service)) continue;
			const directory = join(root, service);
			if (!retain().services.has(service)) {
				await this.remove(directory);
				continue;
			}
			for (const name of await this.entries(directory)) {
				const current = retain().git.has(`${service}/${name}`);
				if (!current && /^[a-f0-9]{64}$/.test(name)) await this.remove(join(directory, name));
			}
		}
	}

	private async cleanStatic(retain: () => InternalRetention): Promise<void> {
		const root = join(this.root, "services");
		for (const service of await this.entries(root)) {
			if (!this.identity(service)) continue;
			const serviceDirectory = join(root, service);
			const info = await this.fs.lstat(serviceDirectory);
			if (info.isSymbolicLink()) throw new Error("Expected a real service directory");
			if (!info.isDirectory()) continue;
			await this.cleanTemporaryFiles(serviceDirectory);
			const directory = join(serviceDirectory, "static");
			if (!retain().services.has(service)) {
				await this.remove(directory);
				for (const name of ["state.yaml", "events.yaml", "health.yaml", "routes.yaml"])
					await this.remove(join(serviceDirectory, name));
				continue;
			}
			const entries = await this.entries(directory);
			for (const name of entries) {
				const required = retain().static?.get(service);
				const resource =
					/^\.([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\.json$/.exec(name)?.[1]
					?? (this.identity(name) ? name : undefined);
				if (resource && required && !required.has(resource)) {
					const info = await this.fs.lstat(join(directory, name));
					if (!name.startsWith(".") && !info.isDirectory()) continue;
					const current = retain();
					const retainedResources = current.static?.get(service);
					if (info.mtimeMs < (current.before ?? 0) && retainedResources && !retainedResources.has(resource))
						await this.remove(join(directory, name));
				} else if (/^\.staging-[a-zA-Z0-9]+$/.test(name)) await this.remove(join(directory, name));
				else if (/^\.staging-[a-zA-Z0-9]+\.previous$/.test(name)) {
					// A failed promotion can leave the only working copy here. Keep it until all manifests have targets.
					const manifests = entries.filter((entry) => /^\.[a-z][a-z0-9-]*\.json$/.test(entry));
					if (
						manifests.length
						&& (
							await Promise.all(
								manifests.map((entry) => this.directory(join(directory, entry.slice(1, -5)))),
							)
						).every(Boolean)
					)
						await this.remove(join(directory, name));
				}
			}
			await this.cleanTemporaryFiles(directory);
		}
	}

	private async cleanTemporaryFiles(directory: string): Promise<void> {
		for (const name of await this.entries(directory))
			if (
				/^(?:[a-z][a-z0-9.-]*|\.[a-z][a-z0-9-]*\.json)\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.tmp$/.test(
					name,
				)
			)
				await this.remove(join(directory, name));
	}

	private path(name = ""): string {
		return join(this.root, "platform", name);
	}
	private identity(name: string): boolean {
		return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name);
	}
	private async directory(path: string, mode?: number): Promise<boolean> {
		try {
			if (mode !== undefined) await this.fs.mkdir(path, { recursive: true, mode });
			if (!(await this.fs.lstat(path)).isDirectory()) throw new Error("Expected a real internal directory");
			if (mode !== undefined) await this.fs.chmod(path, mode);
			return true;
		} catch (error) {
			if (mode === undefined && this.fs.isFileError(error, "ENOENT")) return false;
			throw error;
		}
	}
	private async entries(directory: string): Promise<string[]> {
		return (await this.directory(directory)) ? this.fs.readdir(directory) : [];
	}
	private async remove(path: string): Promise<void> {
		await this.fs.rm(path, { recursive: true, force: true });
	}
}
