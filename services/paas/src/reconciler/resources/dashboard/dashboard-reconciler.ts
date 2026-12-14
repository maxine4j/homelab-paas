import { createHash } from "node:crypto";
import { join } from "node:path";

import type { DashboardResource } from "@homelab-paas/shared-contracts";

import type { IGitArtifactService } from "../../../git/git-service.ts";
import { isFileError } from "../../../util/file.ts";
import type * as files from "../../../util/file.ts";
import { parseYaml, stringifyYaml } from "../../../util/yaml.ts";
import { YamlError } from "../../../util/yaml.ts";
import type {
	DashboardIdentity,
	DashboardPublication,
	DashboardReconciliationRequest,
	IDashboardInspector,
	IDashboardPublisher,
	IDashboardResourceReconciler,
} from "./types.ts";

const SERVICE_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const UID = /^[0-9a-f]{40}$/;

/** First 40 hex characters of SHA-256 over JSON.stringify([serviceId, resourceId, path]); stable across title/content edits. */
export const dashboardUid = (serviceId: string, resourceId: string, path: string): string =>
	createHash("sha256")
		.update(JSON.stringify([serviceId, resourceId, path]))
		.digest("hex")
		.slice(0, 40);

/** Applies the descriptor title and derived UID to a classic Grafana dashboard object, dropping any database id. */
export const dashboardContent = (
	serviceId: string,
	resourceId: string,
	resource: DashboardResource,
	artifact: Uint8Array,
): { content: string; uid: string; digest: string } => {
	const parsed: unknown = JSON.parse(new TextDecoder().decode(artifact));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new Error("Dashboard source must be a JSON object");
	const dashboard: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
	delete dashboard["id"];
	dashboard["title"] = resource.title;
	const uid = dashboardUid(serviceId, resourceId, resource.path);
	dashboard["uid"] = uid;
	const content = JSON.stringify(dashboard);
	return { content, uid, digest: createHash("sha256").update(content).digest("hex") };
};

export class DashboardResourceReconciler implements IDashboardResourceReconciler {
	constructor(
		private readonly git: IGitArtifactService,
		private readonly publisher: IDashboardPublisher,
	) {}

	/** Reads and transforms the whole service set before any file changes; failures propagate for normal retry. */
	async reconcile(request: DashboardReconciliationRequest): Promise<void> {
		const publications: DashboardPublication[] = [];
		for (const [resourceId, resource] of request.dashboards) {
			const artifact = await this.git.readArtifact(
				request.serviceId,
				request.source,
				request.revision,
				resource.path,
			);
			const { content, uid, digest } = dashboardContent(request.serviceId, resourceId, resource, artifact);
			publications.push({ resourceId, uid, revision: request.revision, content, digest });
		}
		await this.publisher.publish(request.serviceId, publications);
	}
}

export class DashboardPublicationStore implements IDashboardPublisher, IDashboardInspector {
	private readonly pending = new Map<string, Promise<unknown>>();
	constructor(
		private readonly root: string,
		private readonly fs: typeof files,
	) {}

	publish(serviceId: string, publications: DashboardPublication[]): Promise<void> {
		return this.serialize(serviceId, () => this.write(serviceId, publications));
	}

	inspect(identity: DashboardIdentity): Promise<"current" | "missing" | "different"> {
		return this.serialize(identity.serviceId, () => this.read(identity));
	}

	pruneRemoved(isConfigured: (serviceId: string) => boolean): Promise<void> {
		return this.serialize("*", async () => {
			let entries: string[];
			try {
				entries = await this.fs.readdir(this.root);
			} catch (error) {
				if (isFileError(error, "ENOENT")) return;
				throw error;
			}
			const failures: unknown[] = [];
			for (const entry of entries) {
				if (!SERVICE_ID.test(entry) || isConfigured(entry)) continue;
				try {
					await this.fs.rm(join(this.root, entry), { recursive: true, force: true });
				} catch (error) {
					failures.push(error);
				}
			}
			if (failures.length) throw new AggregateError(failures, "Dashboard publication cleanup failed");
		});
	}

	private async write(serviceId: string, publications: DashboardPublication[]): Promise<void> {
		this.assertServiceId(serviceId);
		const directory = join(this.root, serviceId);
		if (!publications.length) {
			await this.fs.rm(directory, { recursive: true, force: true });
			return;
		}
		const wanted = new Set<string>();
		for (const publication of publications) {
			if (!UID.test(publication.uid)) throw new Error("Invalid dashboard UID");
			wanted.add(`${publication.uid}.json`).add(`${publication.uid}.meta`);
		}
		await this.fs.mkdir(directory, { recursive: true, mode: 0o755 });
		if (!(await this.fs.lstat(directory)).isDirectory()) throw new Error("Invalid dashboard service directory");
		await this.fs.chmod(directory, 0o755);
		for (const publication of publications) {
			for (const [name, data] of [
				[`${publication.uid}.json`, publication.content],
				[
					`${publication.uid}.meta`,
					stringifyYaml({ revision: publication.revision, digest: publication.digest }),
				],
			] as const) {
				const target = join(directory, name);
				await this.fs.atomicWriteFile(target, data, { mode: 0o644 });
				await this.fs.chmod(target, 0o644);
			}
		}
		for (const entry of await this.fs.readdir(directory))
			if (!wanted.has(entry) && UID.test(entry.slice(0, 40)) && /\.(?:json|meta)$/.test(entry))
				await this.fs.rm(join(directory, entry), { force: true });
	}

	private async read(identity: DashboardIdentity): Promise<"current" | "missing" | "different"> {
		this.assertServiceId(identity.serviceId);
		const uid = dashboardUid(identity.serviceId, identity.resourceId, identity.path);
		const directory = join(this.root, identity.serviceId);
		try {
			const bytes = await this.fs.readFileBytes(join(directory, `${uid}.json`));
			const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "different";
			if ((parsed as { uid?: unknown }).uid !== uid) return "different";
			const sidecar = (await this.fs.readFile(join(directory, `${uid}.meta`))) ?? "";
			const manifest: { revision?: unknown; digest?: unknown } | undefined = sidecar
				? (parseYaml(sidecar, `${uid}.meta`) as { revision?: unknown; digest?: unknown })
				: undefined;
			if (manifest?.revision !== identity.revision) return "different";
			return manifest?.digest === createHash("sha256").update(bytes).digest("hex") ? "current" : "different";
		} catch (error) {
			if (isFileError(error, "ENOENT")) return "missing";
			if (error instanceof SyntaxError || error instanceof YamlError) return "different";
			throw error;
		}
	}

	private assertServiceId(serviceId: string): void {
		if (!SERVICE_ID.test(serviceId)) throw new Error("Invalid dashboard service identity");
	}

	private serialize<T>(serviceId: string, run: () => Promise<T>): Promise<T> {
		const result = (this.pending.get(serviceId) ?? Promise.resolve()).catch(() => {}).then(run);
		this.pending.set(serviceId, result);
		void result
			.finally(() => {
				if (this.pending.get(serviceId) === result) this.pending.delete(serviceId);
			})
			.catch(() => {});
		return result;
	}
}
