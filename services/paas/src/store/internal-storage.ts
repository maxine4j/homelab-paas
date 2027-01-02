import { join } from "node:path/posix";

import { envoyDrainStatsPath } from "../envoy/types.ts";
import type * as files from "../util/file.ts";
import { stringifyYaml } from "../util/yaml.ts";
import type { InternalRetention } from "./types.ts";

const envoyAdminDirectory = "_paas/envoy-admin";
export const envoyAdminSocketPath = join("/var/homelab-paas", envoyAdminDirectory, "admin.sock");
const staticIngressDirectory = "_paas/static-ingress";
const staticIngressSocket = "static.sock";
export const staticIngressSocketPath = join("/var/homelab-paas", staticIngressDirectory, staticIngressSocket);
const ingressAuthSocket = "auth.sock";
export const ingressAuthSocketPath = join("/var/homelab-paas", staticIngressDirectory, ingressAuthSocket);
export const authSocket = (network: "internet" | "tailscale"): string =>
	network === "internet"
		? ingressAuthSocketPath
		: join("/var/homelab-paas", staticIngressDirectory, "tail-auth.sock");
export const staticSocket = (network: "internet" | "tailscale"): string =>
	network === "internet"
		? staticIngressSocketPath
		: join("/var/homelab-paas", staticIngressDirectory, "tail-static.sock");
export const platformSocket = (network: "internet" | "tailscale"): string =>
	join("/var/homelab-paas", staticIngressDirectory, network === "internet" ? "platform.sock" : "tail-platform.sock");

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
		private readonly root: string,
		private readonly fs: typeof files,
		private readonly configurationDirectory = "/etc/homelab-paas",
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
			await this.directory(this.root, true);
			await this.directory(this.path(), true);
			await this.directory(this.path("envoy"), true);
			await this.directory(join(this.root, envoyAdminDirectory), true);
			const staticDirectory = join(this.root, staticIngressDirectory);
			await this.directory(staticDirectory, true);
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
						allow_paths: [{ exact: "/config_dump" }, { exact: envoyDrainStatsPath }],
					},
					dynamic_resources: {
						cds_config: {
							resource_api_version: "V3",
							path_config_source: { path: "/var/homelab-paas/_paas/envoy/cds.yaml" },
						},
						lds_config: {
							resource_api_version: "V3",
							path_config_source: { path: "/var/homelab-paas/_paas/envoy/lds.yaml" },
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
				await this.directory(this.path("envoy"));
				for (const name of await this.entries(this.path())) {
					const checkpoint = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\.(?:state|events|health)\.yaml$/.exec(name);
					if (checkpoint && !retain().services.has(checkpoint[1]!)) await this.remove(this.path(name));
					else if (["cds.yaml", "lds.yaml", "sds.yaml", "ingress.pem"].includes(name)) {
						await this.remove(this.path(name));
					}
				}
				await this.cleanGit(retain);
				await this.cleanStatic(retain);
				for (const directory of [this.path(), this.path("envoy")]) await this.cleanTemporaryFiles(directory);
				await this.remove(this.path("ui-git"));
				if (await this.directory(join(this.root, "__paas"))) {
					await this.remove(join(this.root, "__paas/static"));
					if (!(await this.entries(join(this.root, "__paas"))).length)
						await this.remove(join(this.root, "__paas"));
				}
				await this.remove(join(this.configurationDirectory, "envoy.yaml"));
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
				const legacy = [
					"HEAD",
					"config",
					"description",
					"objects",
					"refs",
					"hooks",
					"info",
					"shallow",
					"FETCH_HEAD",
					"packed-refs",
					"known_hosts",
					"branches",
					"logs",
				].includes(name);
				if (!current && (/^[a-f0-9]{64}$/.test(name) || legacy)) await this.remove(join(directory, name));
			}
		}
	}

	private async cleanStatic(retain: () => InternalRetention): Promise<void> {
		const root = this.root;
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
		return join(this.root, "_paas", name);
	}
	private identity(name: string): boolean {
		return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name);
	}
	private async directory(path: string, create = false): Promise<boolean> {
		try {
			if (create) await this.fs.mkdir(path, { recursive: true, mode: 0o700 });
			if (!(await this.fs.lstat(path)).isDirectory()) throw new Error("Expected a real internal directory");
			if (create) await this.fs.chmod(path, 0o700);
			return true;
		} catch (error) {
			if (this.fs.isFileError(error, "ENOENT")) return false;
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
