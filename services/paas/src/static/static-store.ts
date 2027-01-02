import { dirname, join } from "node:path";

import { z } from "zod";

import type { GitDirectory } from "../git/types.ts";
import type { IStorageAccess } from "../store/internal-storage.ts";
import type * as files from "../util/file.ts";
import type { StaticIdentity, StaticPublicationOptions, StaticSnapshot } from "./types.ts";

export interface IStaticStore {
	/** Reuses bundles with the same committed content identity unless forced; otherwise stages a complete replacement.
	 * Throws StaticStoreError. Failed publication restores the previous bundle or retains its backup for recovery.
	 */
	publish(identity: StaticIdentity, bundle: GitDirectory, options?: StaticPublicationOptions): Promise<void>;
	/** Checks the manifest's published revision and path. Throws StaticStoreError on I/O failures. */
	inspect(identity: StaticIdentity): Promise<StaticSnapshot>;
	/** Reads regular files only; unsafe paths and missing files return undefined. Throws StaticStoreError on I/O failures. */
	read(serviceId: string, resourceId: string, path: string): Promise<Uint8Array | undefined>;
}

export class StaticStoreError extends Error {
	constructor(options?: ErrorOptions) {
		super("Static content storage is unavailable; check bundle paths and platform storage", options);
		this.name = "StaticStoreError";
	}
}

export class StaticStore implements IStaticStore {
	private readonly pending = new Map<string, Promise<unknown>>();
	constructor(
		private readonly root: string,
		private readonly fs: typeof files,
		private readonly storage?: IStorageAccess,
	) {}
	publish(identity: StaticIdentity, bundle: GitDirectory, options?: StaticPublicationOptions): Promise<void> {
		return this.serialize(identity.serviceId, identity.resourceId, async () => {
			if (
				bundle.files.some((file) => !this.safePath(file.path))
				|| new Set(bundle.files.map((file) => file.path)).size !== bundle.files.length
			)
				throw new Error("Invalid static bundle paths");
			const service = join(this.root, identity.serviceId);
			await this.fs.mkdir(service, { recursive: true, mode: 0o700 });
			if (!(await this.fs.lstat(service)).isDirectory()) throw new Error("Invalid static service directory");
			const parent = join(service, "static");
			await this.fs.mkdir(parent, { recursive: true, mode: 0o700 });
			if (!(await this.fs.lstat(parent)).isDirectory()) throw new Error("Invalid static service directory");
			const target = join(parent, identity.resourceId);
			const manifest = manifestSchema.parse({
				revision: identity.revision,
				path: identity.path,
				contentId: bundle.contentId,
			});
			if (!options?.force) {
				const current = await this.readIdentity(parent, identity.resourceId);
				if (typeof current !== "string" && current.contentId === manifest.contentId) {
					await this.writeIdentity(parent, identity.resourceId, manifest);
					return;
				}
			}
			const temporary = await this.fs.mkdtemp(join(parent, ".staging-"));
			const backup = `${temporary}.previous`;
			let previous = false;
			let promoted = false;
			try {
				for (const file of bundle.files) {
					const destination = join(temporary, file.path);
					await this.fs.mkdir(dirname(destination), { recursive: true, mode: 0o700 });
					await this.fs.writeFile(destination, file.content, { mode: 0o600, flag: "wx" });
				}
				try {
					await this.fs.rename(target, backup);
					previous = true;
				} catch (error) {
					if (!this.fs.isFileError(error, "ENOENT")) throw error;
				}
				try {
					await this.fs.rename(temporary, target);
					promoted = true;
					await this.writeIdentity(parent, identity.resourceId, manifest);
				} catch (error) {
					if (promoted) await this.fs.rename(target, temporary);
					if (previous) await this.fs.rename(backup, target);
					throw error;
				}
				if (previous) await this.fs.rm(backup, { recursive: true, force: true });
			} finally {
				await this.fs.rm(temporary, { recursive: true, force: true });
			}
		});
	}

	inspect(identity: StaticIdentity): Promise<StaticSnapshot> {
		return this.serialize(identity.serviceId, identity.resourceId, async () => {
			const service = join(this.root, identity.serviceId);
			const parent = join(service, "static");
			try {
				if (!(await this.fs.lstat(service)).isDirectory()) return "different";
				if (!(await this.fs.lstat(parent)).isDirectory()) return "different";
				const current = await this.readIdentity(parent, identity.resourceId);
				if (typeof current === "string") return current;
				return current.revision === identity.revision && current.path === identity.path
					? "current"
					: "different";
			} catch (error) {
				if (this.fs.isFileError(error, "ENOENT")) return "missing";
				throw error;
			}
		});
	}

	read(serviceId: string, resourceId: string, path: string): Promise<Uint8Array | undefined> {
		return this.serialize(serviceId, resourceId, async () => {
			if (!this.safePath(path)) return undefined;
			let current = this.root;
			try {
				const components = [serviceId, "static", resourceId, ...path.split("/")];
				for (const [index, component] of components.entries()) {
					current = join(current, component);
					const info = await this.fs.lstat(current);
					if (index === components.length - 1 ? !info.isFile() : !info.isDirectory()) return undefined;
				}
				return new Uint8Array(await this.fs.readFileBytes(current));
			} catch (error) {
				if (this.fs.isFileError(error, "ENOENT") || this.fs.isFileError(error, "ENOTDIR")) return undefined;
				throw error;
			}
		});
	}

	private async writeIdentity(parent: string, resourceId: string, manifest: StaticManifest): Promise<void> {
		await this.fs.atomicWriteFile(join(parent, `.${resourceId}.json`), JSON.stringify(manifest));
	}

	private async readIdentity(parent: string, resourceId: string): Promise<StaticManifest | "missing" | "different"> {
		const content = await this.fs.readFile(join(parent, `.${resourceId}.json`));
		if (content === undefined) return "missing";
		try {
			const parsed = manifestSchema.safeParse(JSON.parse(content));
			return parsed.success ? parsed.data : "different";
		} catch (error) {
			if (error instanceof SyntaxError) return "different";
			throw error;
		}
	}

	private safePath(path: string): boolean {
		return (
			!/[\0\\]/.test(path)
			&& path.split("/").every((part) => Boolean(part) && ![".", "..", ".git"].includes(part))
		);
	}

	private serialize<T>(serviceId: string, resourceId: string, run: () => Promise<T>): Promise<T> {
		if (![serviceId, resourceId].every((id) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id)))
			return Promise.reject(new StaticStoreError());
		const key = `${serviceId}/${resourceId}`;
		const result = (this.pending.get(key) ?? Promise.resolve())
			.catch(() => {})
			.then(() => (this.storage ? this.storage.use(run) : run()))
			.catch((cause: unknown) => {
				throw new StaticStoreError({ cause });
			});
		this.pending.set(key, result);
		void result
			.finally(() => {
				if (this.pending.get(key) === result) this.pending.delete(key);
			})
			.catch(() => {});
		return result;
	}
}

const manifestSchema = z.strictObject({ revision: z.string(), path: z.string(), contentId: z.hash("sha256") });
type StaticManifest = z.infer<typeof manifestSchema>;
