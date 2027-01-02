import { request } from "node:http";

import Koa from "koa";
import { expect, test, vi } from "vitest";

import { createStaticRouter } from "../../src/static/static-router.ts";
import { StaticService } from "../../src/static/static-service.ts";
import { StaticStore } from "../../src/static/static-store.ts";
import * as files from "../../src/util/file.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { startTestApi } from "../../src/util/test/router.ts";
import { MockDocker } from "../mocks/docker.ts";
import { MockEnvoy } from "../mocks/envoy.ts";
import { artifactDirectory, TestGit } from "../util/git.ts";
import { inProcessPaas } from "../util/in-process-paas.ts";

test("committed static bundles reconcile through real Git, disk, xDS and HTTP with clean replacements", async () => {
	const directory = await artifactDirectory("static-integration");
	const git = new TestGit(directory);
	await git.init();
	await files.mkdir(`${git.work}/bundle`);
	const descriptor = JSON.stringify({
		version: 1,
		metadata: { serviceId: "demo" },
		resources: { site: { type: "static", path: "bundle", ingress: { network: "internet", auth: false } } },
	});
	const first = await git.commit({ "demo.yaml": descriptor, "bundle/index.html": "first", "bundle/old.js": "old" });
	const docker = new MockDocker("static-integration", []);
	const envoy = new MockEnvoy(`${directory}/state`, []);
	await docker.server.listen(`${directory}/docker.sock`);
	await envoy.server.listen(`${directory}/envoy.sock`);
	const config = testConfig(
		{
			services: { demo: { remote: git.remote, descriptorPath: "demo.yaml" } },
			metadata: { clusterId: "static-integration" },
		},
		process.env,
	);
	const paas = await inProcessPaas(
		config,
		`${directory}/state`,
		`${directory}/docker.sock`,
		`${directory}/envoy.sock`,
		Date.now,
		async () => {},
	);
	const store = new StaticStore(`${directory}/state`, files);
	const api = await startTestApi(
		new Koa().use(createStaticRouter(new StaticService(config, paas.endpoints, store, "internet"))),
	);
	const get = (path: string, host = "site--demo.public.example.test"): Promise<{ status: number; body: string }> =>
		new Promise((resolve, reject) => {
			request(
				`${api.origin}${path}`,
				{ headers: { host, "x-paas-route-binding": "site.demo;v2-internet-anonymous-static" } },
				(response) => {
					let body = "";
					response.setEncoding("utf8");
					response.on("data", (chunk: string) => {
						body += chunk;
					});
					response.on("end", () => resolve({ status: response.statusCode!, body }));
				},
			)
				.on("error", reject)
				.end();
		});
	try {
		await paas.reconciler.reconcile();
		expect(await paas.checkpoints.read("demo")).toMatchObject({ phase: "ready", activeRevision: first });
		expect(await get("/")).toEqual({ status: 200, body: "first" });
		expect(await get("/", "demo.public.example.test")).toEqual({ status: 200, body: "first" });
		expect((await get("/api/ui/cluster")).status).toBe(404);
		expect((await get("/", "example.test")).status).toBe(404);
		expect((await get("/%2e%2e/demo.yaml")).status).toBe(404);
		await files.writeFile(`${directory}/state/demo/static/site/stale`, "stale");
		await files.rm(`${git.work}/bundle/old.js`);
		const second = await git.commit({ "bundle/index.html": "second" });
		await files.writeFile(`${git.work}/bundle/index.html`, "uncommitted");
		await paas.git.refreshFile("demo", config.getServices()["demo"]!);
		await paas.reconciler.reconcile();
		expect(await paas.checkpoints.read("demo")).toMatchObject({ phase: "ready", activeRevision: second });
		expect(await get("/")).toEqual({ status: 200, body: "second" });
		expect((await get("/old.js")).status).toBe(404);
		expect((await get("/stale")).status).toBe(404);
		await paas.management.run();
		expect(await paas.cache.getResource("demo", "site")).toMatchObject({
			sync: "Synced",
			health: "Healthy",
			containers: [],
		});
		await files.writeFile(`${directory}/state/demo/static/site/index.html`, "tampered");
		const exportBundle = vi.spyOn(paas.git, "readDirectory");
		await paas.audit.run("demo");
		await paas.scheduler.settle();
		await paas.reconciler.reconcile();
		await paas.management.run();
		expect(await paas.cache.getResource("demo", "site")).toMatchObject({ sync: "Synced", health: "Healthy" });
		expect(exportBundle).not.toHaveBeenCalled();
		expect(await get("/")).toEqual({ status: 200, body: "tampered" });
		await files.rm(`${directory}/state/demo/static/site/index.html`);
		expect((await get("/")).status).toBe(404);
		await paas.scheduler.redeploy("demo");
		expect(exportBundle).toHaveBeenCalledTimes(1);
		expect(await get("/")).toEqual({ status: 200, body: "second" });
	} finally {
		await paas.stop();
		await api.close();
		await docker.server.close();
		await envoy.server.close();
	}
});
