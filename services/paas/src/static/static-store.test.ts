import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import * as files from "../util/file.ts";
import { StaticStore } from "./static-store.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => files.rm(root, { recursive: true, force: true })));
});
const fixture = async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-static-"));
	roots.push(root);
	return { root, store: new StaticStore(root, files) };
};
const identity = { serviceId: "demo", resourceId: "site", revision: "a".repeat(40), path: "/dist" };
const bundle = {
	contentId: "a".repeat(64),
	files: [
		{ path: "index.html", content: new TextEncoder().encode("hello") },
		{ path: "assets/a.bin", content: new Uint8Array([0, 255]) },
	],
};
const replacement = {
	contentId: "b".repeat(64),
	files: [{ path: "index.html", content: new TextEncoder().encode("updated") }],
};

test("a new revision reuses exactly matching published files and atomically refreshes identity", async () => {
	const { root, store } = await fixture();
	await store.publish(identity, bundle);
	const inode = (await files.lstat(join(root, "demo/static/site/index.html"))).ino;
	const rename = vi.fn(files.rename);
	const writeFile = vi.fn(files.writeFile);
	const refreshed = new StaticStore(root, { ...files, rename, writeFile });
	const next = { ...identity, revision: "b".repeat(40), path: "/next" };
	await refreshed.publish(next, { ...bundle, files: [...bundle.files].reverse() });
	expect(rename).not.toHaveBeenCalled();
	expect(writeFile).not.toHaveBeenCalled();
	expect((await files.lstat(join(root, "demo/static/site/index.html"))).ino).toBe(inode);
	expect(await store.inspect(next)).toBe("current");
	expect(await store.inspect(identity)).toBe("different");
	await refreshed.publish(next, bundle, { force: true });
	expect(rename).toHaveBeenCalled();
	expect(writeFile).toHaveBeenCalledTimes(2);
});

test("inspection and equal-content reuse read only the manifest after restart", async () => {
	const { root, store } = await fixture();
	await store.publish(identity, bundle);
	const next = { ...identity, revision: "b".repeat(40) };
	const fs = { ...files };
	const readFile = vi.spyOn(fs, "readFile");
	const readFileBytes = vi.spyOn(fs, "readFileBytes");
	const readdir = vi.spyOn(fs, "readdir");
	const lstat = vi.spyOn(fs, "lstat");
	const restarted = new StaticStore(root, fs);
	await files.rm(join(root, "demo/static/site"), { recursive: true });
	expect(await restarted.inspect(identity)).toBe("current");
	await restarted.publish(next, bundle);
	expect(await restarted.inspect(next)).toBe("current");
	expect(readFile.mock.calls).toEqual(Array.from({ length: 3 }, () => [join(root, "demo/static/.site.json")]));
	expect(lstat.mock.calls).toEqual(
		Array.from({ length: 3 }, () => [[join(root, "demo")], [join(root, "demo/static")]]).flat(),
	);
	expect(readFileBytes).not.toHaveBeenCalled();
	expect(readdir).not.toHaveBeenCalled();
	expect(await restarted.read("demo", "site", "index.html")).toBeUndefined();
	await restarted.publish(next, bundle, { force: true });
	expect(await restarted.read("demo", "site", "index.html")).toEqual(bundle.files[0]!.content);
});

test("a failed identity refresh retains usable content and the old identity until retry", async () => {
	const { root, store } = await fixture();
	await store.publish(identity, bundle);
	const inode = (await files.lstat(join(root, "demo/static/site/index.html"))).ino;
	const next = { ...identity, revision: "b".repeat(40) };
	const write = vi.fn(files.atomicWriteFile).mockRejectedValueOnce(new Error("manifest unavailable"));
	const refreshed = new StaticStore(root, { ...files, atomicWriteFile: write });
	await expect(refreshed.publish(next, bundle)).rejects.toThrow();
	expect(await store.inspect(identity)).toBe("current");
	expect(await store.read("demo", "site", "index.html")).toEqual(bundle.files[0]!.content);
	expect((await files.lstat(join(root, "demo/static/site/index.html"))).ino).toBe(inode);
	await refreshed.publish(next, bundle);
	expect(await store.inspect(next)).toBe("current");
	expect((await files.lstat(join(root, "demo/static/site/index.html"))).ino).toBe(inode);
});

test("changed content replaces the full bundle while health tracks published identity", async () => {
	const { root, store } = await fixture();
	expect(await store.inspect(identity)).toBe("missing");
	await store.publish(identity, bundle);
	expect(await store.inspect(identity)).toBe("current");
	expect(await new StaticStore(root, files).inspect(identity)).toBe("current");
	expect(await store.read("demo", "site", "assets/a.bin")).toEqual(new Uint8Array([0, 255]));
	await files.writeFile(join(root, "demo/static/site/stale"), "untracked");
	expect(await store.inspect(identity)).toBe("current");
	await store.publish(identity, replacement);
	expect(await store.read("demo", "site", "stale")).toBeUndefined();
	expect(await store.read("demo", "site", "assets/a.bin")).toBeUndefined();
	expect(await store.inspect({ ...identity, revision: "b".repeat(40) })).toBe("different");
	await files.writeFile(join(root, "demo/static/site/index.html"), "changed");
	expect(await store.inspect(identity)).toBe("current");
	expect(await store.inspect({ ...identity, path: "new-path" })).toBe("different");
	await files.writeFile(join(root, "demo/static/.site.json"), "invalid");
	expect(await store.inspect(identity)).toBe("different");
});

test.each(["../escape", "/escape", "a/../../escape", "a\\b", ".git/config", "a\0b"])(
	"rejects unsafe export file %j",
	async (path) => {
		const { store } = await fixture();
		await expect(
			store.publish(identity, { ...bundle, files: [{ path, content: new Uint8Array() }] }),
		).rejects.toThrow();
	},
);

test("serving refuses traversal and symlinks, including a symlink resource root", async () => {
	const { root, store } = await fixture();
	await store.publish(identity, bundle);
	await files.symlink(join(root, "demo/static/site/index.html"), join(root, "demo/static/site/link"));
	for (const path of ["../site/index.html", "/index.html", "link", "assets/../../index.html", "a\\b"])
		expect(await store.read("demo", "site", path)).toBeUndefined();
	expect(await store.inspect(identity)).toBe("current");
	await files.rename(join(root, "demo/static/site"), join(root, "demo/static/old"));
	await files.symlink(join(root, "demo/static/old"), join(root, "demo/static/site"));
	expect(await store.read("demo", "site", "index.html")).toBeUndefined();
	await store.publish(identity, bundle, { force: true });
	expect(await store.inspect(identity)).toBe("current");
});

test("invalid input or failed staging retains the previous published bundle", async () => {
	const { root, store } = await fixture();
	await store.publish(identity, bundle);
	await expect(
		store.publish(identity, { ...bundle, files: [{ path: "../escape", content: new Uint8Array() }] }),
	).rejects.toThrow();
	const failing = new StaticStore(root, {
		...files,
		writeFile: async () => {
			throw new Error("disk full");
		},
	});
	await expect(failing.publish(identity, bundle, { force: true })).rejects.toThrow();
	expect(await store.inspect(identity)).toBe("current");
});

test("failed promotion restores the previous directory; failed rollback retains its backup", async () => {
	const { root, store } = await fixture();
	await store.publish(identity, bundle);
	let renames = 0;
	const failing = new StaticStore(root, {
		...files,
		rename: async (...args) => {
			renames++;
			if (renames === 2) throw new Error("promotion failed");
			return files.rename(...args);
		},
	});
	await expect(failing.publish(identity, replacement)).rejects.toThrow();
	expect(await store.inspect(identity)).toBe("current");
	renames = 0;
	const failedRollback = new StaticStore(root, {
		...files,
		rename: async (...args) => {
			renames++;
			if (renames >= 2) throw new Error("disk unavailable");
			return files.rename(...args);
		},
	});
	await expect(failedRollback.publish(identity, replacement)).rejects.toThrow();
	const backup = (await files.readdir(join(root, "demo/static"))).find((entry) => entry.endsWith(".previous"));
	expect(backup).toBeDefined();
	expect(await files.readFile(join(root, "demo/static", backup!, "index.html"))).toBe("hello");
});

test("a failed manifest update after promoting changed content restores the previous publication", async () => {
	const { root, store } = await fixture();
	await store.publish(identity, bundle);
	const next = { ...identity, revision: "b".repeat(40) };
	const atomicWriteFile = vi.fn(files.atomicWriteFile).mockRejectedValueOnce(new Error("disk failure"));
	const failing = new StaticStore(root, { ...files, atomicWriteFile });
	await expect(failing.publish(next, replacement)).rejects.toThrow();
	expect(await store.inspect(identity)).toBe("current");
	expect(await store.inspect(next)).toBe("different");
	expect(await store.read("demo", "site", "index.html")).toEqual(bundle.files[0]!.content);
	await failing.publish(next, replacement);
	expect(await store.inspect(next)).toBe("current");
	expect(await store.read("demo", "site", "index.html")).toEqual(replacement.files[0]!.content);
});
