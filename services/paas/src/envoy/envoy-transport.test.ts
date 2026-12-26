import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "vitest";

import { mkdtemp, readFile, readdir, rm, stat } from "../util/file.ts";
import { sleep } from "../util/sleep.ts";
import { NodeEnvoyTransport } from "./envoy-transport.ts";

test("atomically replaces discovery files with restricted permissions", async () => {
	const directory = await mkdtemp(join(tmpdir(), "paas-envoy-"));
	try {
		const transport = new NodeEnvoyTransport(
			{
				directory,
				adminSocketPath: join(directory, "admin.sock"),
				timeoutMs: 1000,
				maxResponseBytes: 1024,
			},
			sleep,
		);
		await transport.writeDiscoveryFile("cds.yaml", "first");
		await transport.writeDiscoveryFile("cds.yaml", "replacement");
		expect(await readFile(join(directory, "cds.yaml"))).toBe("replacement");
		expect(await readdir(directory)).toEqual(["cds.yaml"]);
		expect((await stat(join(directory, "cds.yaml"))).mode & 0o777).toBe(0o600);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("reads admin status and body and enforces the response size limit", async () => {
	const directory = await mkdtemp(join(tmpdir(), "paas-envoy-"));
	const adminSocketPath = join(directory, "admin.sock");
	const paths: (string | undefined)[] = [];
	const server = createServer((request, response) => {
		paths.push(request.url);
		if (paths.length === 3) return;
		if (paths.length === 4) {
			response.write("partial");
			return;
		}
		response.writeHead(503);
		response.end("unavailable");
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(adminSocketPath, resolve);
	});
	try {
		const options = {
			directory,
			adminSocketPath,
			timeoutMs: 1000,
			maxResponseBytes: 1024,
		};
		expect(await new NodeEnvoyTransport(options, sleep).readConfigDump()).toEqual({
			status: 503,
			body: "unavailable",
		});
		await expect(
			new NodeEnvoyTransport({ ...options, maxResponseBytes: 1 }, sleep).readConfigDump(),
		).rejects.toThrow("byte limit");
		const boundedTransport = new NodeEnvoyTransport({ ...options, timeoutMs: 100 }, sleep);
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(boundedTransport.readConfigDump()).rejects.toThrow("timed out");
		}
		expect(paths).toEqual(Array(4).fill("/config_dump"));
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => {
			server.close((error) => (error ? reject(error) : resolve()));
		});
		await rm(directory, { recursive: true, force: true });
	}
});
