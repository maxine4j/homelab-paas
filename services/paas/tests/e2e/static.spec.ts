import type { ServiceDescriptor } from "@homelab-paas/shared-contracts";

import { staticIngressSocketPath } from "../../src/store/internal-storage.ts";
import { mkdir, rm, writeFile } from "../../src/util/file.ts";
import { parseYaml, stringifyYaml } from "../../src/util/yaml.ts";
import { test, expect } from "../util/browser-fixtures.ts";
import { waitFor } from "../util/wait.ts";

test("static bundles retain ingress policy, clean replacements and shared primary routing through real Envoy", async ({
	environment: env,
}) => {
	const descriptor = parseYaml(await env.descriptor("public", "v1"), "descriptor") as ServiceDescriptor;
	const app = descriptor.resources["app"]!;
	if (app.type !== "web") throw new Error("Expected fixture web resource");
	const ids = await env.workloadIds("public");
	await mkdir(`${env.git.work}/bundle`);
	descriptor.resources = {
		app: { ...app, primary: false },
		site: { type: "static", path: "/bundle", primary: true, ingress: { network: "internet", auth: true } },
		assets: { type: "static", path: "bundle", ingress: { network: "internet", auth: false } },
	};
	const first = await env.git.commit({
		"public.sd.yaml": stringifyYaml(descriptor),
		"bundle/index.html": "first static bundle",
		"bundle/old.js": "old asset",
	});
	await waitFor("static bundle ready", async () => (await env.checkpoint("public"))?.activeRevision === first);
	const cookie = env.publicCookie;
	const verifyIngress = async () => {
		await waitFor(
			"static primary alias requires a session",
			async () => (await env.request(env.url("public"))).status === 302,
		);
		for (const host of ["site--public", "public"]) {
			for (const session of ["", "__Secure-paas_public=invalid"])
				expect((await env.request(env.url(host), session)).status).toBe(302);
			const response = await env.request(env.url(host), cookie);
			expect(response.status).toBe(200);
			expect(await response.text()).toBe("first static bundle");
		}
		const response = await env.request(env.url("assets--public"));
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("first static bundle");
	};
	await verifyIngress();
	const paasId = (await env.docker(["inspect", "-f", "{{.Id}}", env.controller])).trim();
	const [paas, workload] = JSON.parse(await env.docker(["inspect", paasId, ids[0]!]));
	expect(Object.keys(paas.HostConfig.PortBindings ?? {})).toEqual([]);
	expect(paas.Config.ExposedPorts ?? {}).not.toHaveProperty("8081/tcp");
	expect(workload.Mounts).toEqual([]);
	const network = Object.keys(workload.NetworkSettings.Networks).find((name) => paas.NetworkSettings.Networks[name]);
	expect(network).toBeDefined();
	const address = paas.NetworkSettings.Networks[network!].IPAddress;
	expect(address).toBeTruthy();
	await env.docker([
		"exec",
		ids[0]!,
		"node",
		"-e",
		`const assert = require("node:assert/strict");
		const { connect } = require("node:net");
		const probe = (port) => new Promise((resolve, reject) => {
			const socket = connect({ host: process.argv[1], port });
			socket.setTimeout(2000, () => socket.destroy(new Error("TCP probe timed out")));
			socket.once("error", reject);
			socket.once("connect", () => { socket.end(); resolve(); });
		});
		(async () => {
			await probe(8080);
			await assert.rejects(probe(8081), { code: "ECONNREFUSED" });
		})().catch((error) => { console.error(error); process.exitCode = 1; });`,
		address,
	]);
	expect((await env.docker(["exec", env.controller, "stat", "-c", "%a", staticIngressSocketPath])).trim()).toBe(
		"600",
	);
	await env.docker(["restart", env.envoy]);
	await waitFor("static ingress after Envoy restart", async () => (await env.request(env.url("assets--public"))).ok);
	await verifyIngress();
	await env.docker(["kill", env.controller]);
	await env.docker(["start", env.controller]);
	await waitFor(
		"static ingress after abrupt PaaS restart",
		async () => (await env.request(env.url("assets--public"))).ok,
	);
	await verifyIngress();
	expect((await env.request(env.url("assets--public", "/api/ui/cluster"))).status).toBe(404);
	expect(await (await env.request(env.url("app--public", "/version"))).json()).toEqual({ version: "v1" });
	expect(await env.workloadIds("public")).toEqual(ids);
	await writeFile(`${env.directory}/var/services/public/static/assets/stale`, "stale");
	await rm(`${env.git.work}/bundle/old.js`);
	descriptor.resources["site"] = { type: "static", path: "bundle" };
	descriptor.resources["assets"] = {
		type: "static",
		path: "/bundle",
		ingress: { network: "internet", auth: false },
		primary: true,
	};
	const second = await env.git.commit({
		"public.sd.yaml": stringifyYaml(descriptor),
		"bundle/index.html": "second static bundle",
	});
	await waitFor(
		"static bundle replacement serving on the primary alias",
		async () =>
			(await env.checkpoint("public"))?.activeRevision === second
			&& (await (await env.request(env.url("public"))).text()) === "second static bundle",
	);
	expect(await (await env.request(env.url("public"))).text()).toBe("second static bundle");
	expect((await env.request(env.url("site--public"))).status).toBe(404);
	const internal = env.url("site--public", "/", "internal");
	expect((await env.request(internal)).status).toBe(302);
	expect((await env.request(internal, `__Secure-paas_internal=${env.publicToken}`)).status).toBe(302);
	expect(await (await env.request(internal, `__Secure-paas_internal=${env.internalToken}`)).text()).toBe(
		"second static bundle",
	);
	for (const path of ["/old.js", "/stale"])
		expect((await env.request(env.url("assets--public", path))).status).toBe(404);
	await env.docker(["restart", env.controller]);
	await waitFor("static bundle survives restart", async () => (await env.request(env.url("public"))).status === 200);
	expect(await (await env.request(env.url("public"))).text()).toBe("second static bundle");
	expect(await env.workloadIds("public")).toEqual(ids);
});
