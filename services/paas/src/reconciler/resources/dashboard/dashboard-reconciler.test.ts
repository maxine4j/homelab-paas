import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DashboardResource } from "@homelab-paas/shared-contracts";
import { afterEach, expect, test, vi } from "vitest";

import type { IGitArtifactService } from "../../../git/git-service.ts";
import type { GitFileSource } from "../../../git/types.ts";
import * as files from "../../../util/file.ts";
import { sleep } from "../../../util/sleep.ts";
import {
	DashboardPublicationStore,
	DashboardResourceReconciler,
	dashboardContent,
	dashboardUid,
} from "./dashboard-reconciler.ts";
import type { DashboardPublication, IDashboardPublisher } from "./types.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => files.rm(root, { recursive: true, force: true })));
});
const digest = (content: string): string => createHash("sha256").update(content).digest("hex");
const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const source: GitFileSource = { remote: "local", descriptorPath: "/repo/demo.sd.yaml" };
const charts: [string, DashboardResource][] = [
	["overview", { type: "dashboard", title: "Overview", path: "dashboards/overview.json" }],
];

test("derived identity is the truncated SHA-256 of the service, resource and path tuple", () => {
	const uid = dashboardUid("demo", "overview", "dashboards/overview.json");
	expect(uid).toMatch(/^[0-9a-f]{40}$/);
	expect(uid).toBe(
		createHash("sha256")
			.update(JSON.stringify(["demo", "overview", "dashboards/overview.json"]))
			.digest("hex")
			.slice(0, 40),
	);
	expect(dashboardUid("demo", "overview", "other.json")).not.toBe(uid);
	expect(dashboardUid("demo", "renamed", "dashboards/overview.json")).not.toBe(uid);
	expect(dashboardUid("other", "overview", "dashboards/overview.json")).not.toBe(uid);
});

test("transformed content carries the descriptor title and UID and drops the database id", () => {
	const resource: DashboardResource = { type: "dashboard", title: "Renamed", path: "dashboards/a.json" };
	const { content, uid } = dashboardContent(
		"demo",
		"overview",
		resource,
		encode({ id: 7, title: "Source", panels: [] }),
	);
	expect(JSON.parse(content)).toEqual({ title: "Renamed", uid, panels: [] });
	const changed = dashboardContent(
		"demo",
		"overview",
		{ ...resource, title: "Edited" },
		encode({ id: 9, title: "Other" }),
	);
	expect(changed.uid).toBe(uid);
});

test.each(["[]", "null", "42", '"text"'])("rejects non-object dashboard JSON %s", async (json) => {
	const git: IGitArtifactService = { readArtifact: async () => new TextEncoder().encode(json) };
	const publisher = { publish: vi.fn(async () => {}), pruneRemoved: vi.fn(async () => {}) };
	await expect(
		new DashboardResourceReconciler(git, publisher).reconcile({
			serviceId: "demo",
			revision: "a".repeat(40),
			source,
			dashboards: charts,
		}),
	).rejects.toThrow();
	expect(publisher.publish).not.toHaveBeenCalled();
});

test("invalidates the whole set before changing any publication", async () => {
	const git: IGitArtifactService = {
		readArtifact: async (_serviceId, _source, _revision, path) =>
			path === "dashboards/bad.json" ? new TextEncoder().encode("{broken") : encode({ id: 1 }),
	};
	const publish = vi.fn(async () => {});
	const reconciler = new DashboardResourceReconciler(git, { publish, pruneRemoved: async () => {} });
	await expect(
		reconciler.reconcile({
			serviceId: "demo",
			revision: "a".repeat(40),
			source,
			dashboards: [
				...charts,
				["bad", { type: "dashboard", title: "Bad", path: "dashboards/bad.json" } as DashboardResource],
			],
		}),
	).rejects.toThrow();
	expect(publish).not.toHaveBeenCalled();
});

test("publishes the validated set in descriptor order and prunes on an empty set", async () => {
	const git: IGitArtifactService = { readArtifact: async () => encode({ id: 3, title: "x" }) };
	const published: DashboardPublication[][] = [];
	const publisher: IDashboardPublisher = {
		publish: async (_serviceId, publications) => {
			published.push(publications);
		},
		pruneRemoved: async () => {},
	};
	const reconciler = new DashboardResourceReconciler(git, publisher);
	const request = { serviceId: "demo", revision: "a".repeat(40), source };
	await reconciler.reconcile({
		...request,
		dashboards: [
			["one", { type: "dashboard", title: "One", path: "d/one.json" }],
			["two", { type: "dashboard", title: "Two", path: "d/two.json" }],
		],
	});
	expect(published).toHaveLength(1);
	expect(published[0]!.map((entry) => entry.resourceId)).toEqual(["one", "two"]);
	expect(published[0]!.every((entry) => entry.revision === "a".repeat(40))).toBe(true);
	await reconciler.reconcile({ ...request, dashboards: [] });
	expect(published).toHaveLength(2);
	expect(published[1]).toEqual([]);
});

test("write failures propagate while inspection reports the retained prior publication", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-dashboards-"));
	roots.push(root);
	const store = new DashboardPublicationStore(root, files);
	const uid = dashboardUid("demo", "overview", "d/overview.json");
	const content = JSON.stringify({ uid, title: "Overview" });
	const publication: DashboardPublication = {
		resourceId: "overview",
		uid,
		revision: "a".repeat(40),
		content,
		digest: digest(content),
	};
	await store.publish("demo", [publication]);
	const identity = { serviceId: "demo", resourceId: "overview", path: "d/overview.json", revision: "a".repeat(40) };
	expect(await store.inspect(identity)).toBe("current");
	const failing = new DashboardPublicationStore(root, {
		...files,
		atomicWriteFile: async () => {
			throw new Error("disk unavailable");
		},
	});
	await expect(failing.publish("demo", [{ ...publication, revision: "b".repeat(40) }])).rejects.toThrow(
		"disk unavailable",
	);
	expect(await store.inspect(identity)).toBe("current");
	expect(await store.inspect({ ...identity, revision: "b".repeat(40) })).toBe("different");
	await files.writeFile(join(root, "demo", `${publication.uid}.json`), "tampered");
	expect(await store.inspect(identity)).toBe("different");
});

test("publication writes world-readable files with sidecars and prunes obsolete output", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-dashboards-"));
	roots.push(root);
	const store = new DashboardPublicationStore(root, files);
	const stale: DashboardPublication = {
		resourceId: "old",
		uid: "a".repeat(40),
		revision: "old",
		content: "{}",
		digest: "old",
	};
	await store.publish("demo", [stale]);
	await files.writeFile(join(root, "demo", "unrelated"), "kept");
	const identity = { serviceId: "demo", resourceId: "overview", path: "d/overview.json", revision: "a".repeat(40) };
	const uid = dashboardUid("demo", "overview", identity.path);
	const publication: DashboardPublication = {
		resourceId: "overview",
		uid,
		revision: identity.revision,
		content: JSON.stringify({ uid, title: "Overview" }),
		digest: digest(JSON.stringify({ uid, title: "Overview" })),
	};
	await store.publish("demo", [publication]);
	expect(await store.inspect(identity)).toBe("current");
	expect((await files.lstat(join(root, "demo", `${uid}.json`))).mode & 0o777).toBe(0o644);
	expect((await files.lstat(join(root, "demo"))).mode & 0o777).toBe(0o755);
	expect(await files.readFile(join(root, "demo", `${uid}.meta`))).toContain(identity.revision);
	expect((await files.readdir(join(root, "demo"))).sort()).toEqual(
		[`${uid}.json`, `${uid}.meta`, "unrelated"].sort(),
	);
	await store.publish("demo", []);
	await expect(files.lstat(join(root, "demo"))).rejects.toThrow();
});

test("removed-service pruning deletes only unconfigured service directories", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-dashboards-"));
	roots.push(root);
	const store = new DashboardPublicationStore(root, files);
	const identity = { serviceId: "demo", resourceId: "overview", path: "d/overview.json", revision: "a".repeat(40) };
	await store.publish("demo", [
		{
			resourceId: "overview",
			uid: dashboardUid("demo", "overview", identity.path),
			revision: identity.revision,
			content: "{}",
			digest: digest("{}"),
		},
	]);
	await store.publish("gone", []);
	await files.mkdir(join(root, "gone"), { recursive: true });
	await files.writeFile(join(root, "gone", "leftover"), "stale");
	await files.writeFile(join(root, "not_valid"), "untouched");
	await store.pruneRemoved((id) => id === "demo");
	expect((await files.readdir(join(root, "demo"))).length).toBe(2);
	expect(await files.readFile(join(root, "not_valid"))).toBe("untouched");
	await expect(files.lstat(join(root, "gone"))).rejects.toThrow();
});

test("inspection rejects identities for unknown services and reports missing output", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-dashboards-"));
	roots.push(root);
	const store = new DashboardPublicationStore(root, files);
	await expect(
		store.inspect({ serviceId: "Demo", resourceId: "overview", path: "d/a.json", revision: "a".repeat(40) }),
	).rejects.toThrow("Invalid dashboard service identity");
	expect(
		await store.inspect({ serviceId: "demo", resourceId: "overview", path: "d/a.json", revision: "a".repeat(40) }),
	).toBe("missing");
});

test("concurrent publications for one service serialize", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-dashboards-"));
	roots.push(root);
	let active = 0;
	const observed: number[] = [];
	const wrapped = {
		...files,
		atomicWriteFile: async (path: string, data: string | Uint8Array, options?: files.FileWriteOptions) => {
			active += 1;
			observed.push(active);
			await sleep(1);
			await files.atomicWriteFile(path, data, options);
			active -= 1;
		},
	};
	const serialized = new DashboardPublicationStore(root, wrapped);
	const make = (uid: string): DashboardPublication => ({
		resourceId: uid,
		uid,
		revision: "a".repeat(40),
		content: "{}",
		digest: digest("{}"),
	});
	await Promise.all([
		serialized.publish("demo", [make("a".repeat(40))]),
		serialized.publish("demo", [make("b".repeat(40))]),
	]);
	expect(observed).toEqual([1, 1, 1, 1]);
});
