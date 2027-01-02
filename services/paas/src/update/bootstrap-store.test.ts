import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as files from "../util/file.ts";
import { BootstrapStore } from "./bootstrap-store.ts";

const image = `ghcr.io/example/paas@sha256:${"a".repeat(64)}`;
const previous = `ghcr.io/example/paas@sha256:${"b".repeat(64)}`;
const source = Buffer.from(`${previous}\n`);
let directory: string;
let path: string;
let store: BootstrapStore;

beforeEach(async () => {
	directory = await files.mkdtemp(join(tmpdir(), "paas-bootstrap-test-"));
	path = join(directory, "image");
	store = new BootstrapStore(files, path);
});

afterEach(async () => {
	await files.rm(directory, { recursive: true, force: true });
});

it("updates the pin and restores the original bytes from a fresh instance", async () => {
	await files.atomicWriteFile(path, source);
	const snapshot = await store.snapshot();
	expect(snapshot.image).toBe(previous);
	await store.writePin(snapshot.bytes, image);
	expect(await files.readFileBytes(path)).toEqual(Buffer.from(`${image}\n`));
	expect((await files.stat(path)).mode & 0o777).toBe(0o600);
	await new BootstrapStore(files, path).restore(snapshot.bytes, image);
	expect(await files.readFileBytes(path)).toEqual(source);
	await store.restore(snapshot.bytes, image);
});

it("refuses to overwrite edits on either commit or rollback", async () => {
	await files.atomicWriteFile(path, source);
	const snapshot = await store.snapshot();
	const edited = Buffer.concat([source, Buffer.from("# operator edit\r\n")]);
	await files.atomicWriteFile(path, edited);
	await expect(store.writePin(snapshot.bytes, image)).rejects.toThrow(/changed/);
	await expect(store.restore(snapshot.bytes, image)).rejects.toThrow(/changed/);
	expect(await files.readFileBytes(path)).toEqual(edited);
});

it("refuses to undo an operator edit made after a successful pin write", async () => {
	await files.atomicWriteFile(path, source);
	const { bytes } = await store.snapshot();
	await store.writePin(bytes, image);
	const committed = await files.readFileBytes(path);
	const edited = Buffer.concat([committed, Buffer.from("# operator edit\r\n")]);
	await files.atomicWriteFile(path, edited);
	await expect(store.restore(bytes, image)).rejects.toThrow(/changed/);
	expect(await files.readFileBytes(path)).toEqual(edited);
});

it("reports an atomic pin write failure and permits rollback with the original file intact", async () => {
	await files.atomicWriteFile(path, source);
	const write = vi.fn<typeof files.atomicWriteFile>().mockRejectedValue(new Error("private path"));
	const failing = new BootstrapStore({ ...files, atomicWriteFile: write }, path);
	const { bytes } = await failing.snapshot();
	await expect(failing.writePin(bytes, image)).rejects.toMatchObject({ code: "write-failed" });
	await failing.restore(bytes, image);
	expect(write).toHaveBeenCalledTimes(1);
	expect(await files.readFileBytes(path)).toEqual(source);
});

it("rejects a missing bootstrap", async () => {
	await expect(store.snapshot()).rejects.toThrow(/bootstrap/);
});

it.each(["", "${PAAS_IMAGE}", "ghcr.io/example/paas:v1.2.3", `${previous}\n\n`, `${previous}\r\n`])(
	"rejects unsupported bootstrap %s",
	async (invalid) => {
		await files.atomicWriteFile(path, invalid);
		await expect(store.snapshot()).rejects.toThrow(/bootstrap/);
	},
);

it("rejects a symlink at the bootstrap path", async () => {
	const target = join(directory, "other.yaml");
	await files.atomicWriteFile(target, source);
	await files.symlink(target, path);
	await expect(store.snapshot()).rejects.toThrow(/bootstrap/);
});
