import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "vitest";

import * as files from "../util/file.ts";
import { TailscaleStorage } from "./tailscale-storage.ts";
import type { EnrollmentRecord } from "./types.ts";

test("keeps cluster enrollment history when node state disappears and preserves archived state", async () => {
	const directory = await files.mkdtemp(join(await files.realpath(tmpdir()), "paas-gateway-"));
	const root = join(directory, "gateway");
	const storage = new TailscaleStorage(files, root, process.geteuid!(), "fixture");
	const record: EnrollmentRecord = { version: 1, clusterId: "fixture", phase: "registered", nodeId: "fixture-node" };
	try {
		await storage.prepare();
		expect(JSON.parse((await files.readFile(join(root, "forward/serve.json"))) ?? "{}")).toEqual({
			TCP: { "80": { TCPForward: "envoy-target:18080" }, "443": { TCPForward: "envoy-target:18443" } },
		});
		await storage.writeRecord(record);
		const state = JSON.stringify({ fixture: Buffer.from("persisted-state").toString("base64") });
		await files.atomicWriteFile(join(root, "node/tailscaled.state"), state, { mode: 0o600 });
		await files.mkdir(join(root, "node/files/profile"), { recursive: true, mode: 0o700 });
		expect(await storage.hasState()).toBe(true);
		await storage.archiveState("previous");
		expect(await storage.hasState()).toBe(false);
		expect(await storage.readRecord()).toEqual(record);
		expect(await files.readFile(join(root, "node-archive-previous/tailscaled.state"))).toBe(state);
		const foreign = new TailscaleStorage(files, root, process.geteuid!(), "another-cluster");
		await expect(foreign.readRecord()).rejects.toThrow("another cluster");
	} finally {
		await files.rm(directory, { recursive: true, force: true });
	}
});

test("refuses symbolic links in the state and enrollment record locations", async () => {
	const directory = await files.mkdtemp(join(await files.realpath(tmpdir()), "paas-gateway-"));
	const root = join(directory, "gateway");
	const storage = new TailscaleStorage(files, root, process.geteuid!(), "fixture");
	try {
		await storage.prepare();
		const external = join(directory, "unrelated");
		await files.atomicWriteFile(external, "keep", { mode: 0o600 });
		await files.symlink(external, join(root, "enrollment.json"));
		await expect(storage.readRecord()).rejects.toThrow("Unsafe Tailscale storage");
		await files.mkdir(join(root, "node/files"), { mode: 0o700 });
		await files.symlink(external, join(root, "node/files/unsafe"));
		await expect(storage.prepare()).rejects.toThrow("Unsafe Tailscale storage");
		expect(await files.readFile(external)).toBe("keep");
	} finally {
		await files.rm(directory, { recursive: true, force: true });
	}
});
