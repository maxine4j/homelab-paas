import { telemetryClientDirectory, telemetryDirectory } from "../../src/docker/docker-telemetry-certificates.ts";
import { envoyDrainSeconds } from "../../src/envoy/envoy-docker.ts";
import { envoyAdminSocketPath } from "../../src/store/internal-storage.ts";
import { atomicWriteFile, readFile, mkdir, readdir } from "../../src/util/file.ts";
import { parseYaml, stringifyYaml } from "../../src/util/yaml.ts";
import { test, expect } from "../util/browser-fixtures.ts";
import { waitFor } from "../util/wait.ts";

test.use({ production: true });

test("production startup uses the isolated Envoy directory and cleans obsolete internal output only", async ({
	environment: env,
}) => {
	const [envoy] = JSON.parse(await env.docker(["inspect", `paas-${env.cluster}-envoy`]));
	const telemetryPaths = [
		`${telemetryDirectory}/authority.pem`,
		`${telemetryDirectory}/server.pem`,
		`${telemetryClientDirectory}/ca.pem`,
		`${telemetryClientDirectory}/identity.pem`,
	];
	const telemetryStat = async (format: string) =>
		(await env.compose(["exec", "-T", "paas", "stat", "-c", format, ...telemetryPaths])).trim();
	expect(await telemetryStat("%a")).toBe("600\n600\n600\n600");
	const telemetryInodes = await telemetryStat("%i");
	expect(envoy.Mounts).toHaveLength(3);
	expect(envoy.Mounts).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ Destination: "/var/homelab-paas/_paas/envoy", RW: false }),
			expect.objectContaining({ Destination: "/var/homelab-paas/_paas/envoy-admin", RW: true }),
			expect.objectContaining({ Destination: "/var/homelab-paas/_paas/static-ingress", RW: false }),
		]),
	);
	expect(envoy.Config.Cmd).toEqual([
		"-c",
		"/var/homelab-paas/_paas/envoy/envoy.yaml",
		"--drain-time-s",
		String(envoyDrainSeconds),
	]);
	await env.compose(["stop", "paas"]);
	const root = `${env.directory}/var`;
	const obsolete = [
		"gone/state.yaml",
		"gone/events.yaml",
		"_paas/git/private/" + "f".repeat(64) + "/HEAD",
		"_paas/ui-git/gone/HEAD",
		"gone/static/site/index.html",
		"__paas/static/gone/site/index.html",
	];
	const retained = ["private/data/keep", "private/credentials.env"];
	for (const name of [...obsolete, ...retained]) {
		const path = `${root}/${name}`;
		await mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true, mode: 0o700 });
		await atomicWriteFile(path, name === "gone/state.yaml" ? stringifyYaml({ phase: "ready" }) : "sentinel", {
			mode: 0o600,
		});
	}
	const pem = await readFile(`${root}/_paas/envoy/ingress.pem`);
	await env.compose(["start", "paas"]);
	await waitFor("obsolete internal artifacts removed", async () =>
		(await Promise.all(obsolete.map((name) => readFile(`${root}/${name}`)))).every((value) => value === undefined),
	);
	for (const name of retained) expect(await readFile(`${root}/${name}`)).toBe("sentinel");
	expect(await readFile(`${root}/_paas/envoy/ingress.pem`)).toBe(pem);
	expect((await readdir(`${root}/_paas/git`)).filter((name) => /^[a-f0-9]{64}$/.test(name))).toHaveLength(1);
	expect(await readFile(`${root}/private/state.yaml`)).toContain("phase: ready");
	for (const name of ["private.state.yaml", "private.events.yaml", "routes.yaml"])
		expect(await readFile(`${root}/_paas/${name}`)).toBeUndefined();
	expect((await env.request(env.url("public", "/version"))).status).toBe(200);
	expect(await telemetryStat("%i")).toBe(telemetryInodes);
});

test("Envoy admin stays private and confirms xDS across container restarts", async ({ environment: env }) => {
	const envoyName = `paas-${env.cluster}-envoy`;
	const dumpMatchesDiscovery = async () => {
		const { configs } = JSON.parse(await env.envoyConfigDump());
		for (const [file, type] of [
			["cds", "ClustersConfigDump"],
			["lds", "ListenersConfigDump"],
		]) {
			const path = `${env.directory}/var/_paas/envoy/${file}.yaml`;
			const discovery = parseYaml((await readFile(path))!, path) as { version_info: string };
			const config = configs.find(
				(entry: Record<string, unknown>) => entry["@type"] === `type.googleapis.com/envoy.admin.v3.${type}`,
			);
			if (!config || config.version_info !== discovery.version_info) return false;
		}
		return true;
	};
	await waitFor("initial CDS and LDS acceptance over the admin socket", dumpMatchesDiscovery);
	expect((await env.docker(["exec", envoyName, "stat", "-c", "%a %F", envoyAdminSocketPath])).trim()).toBe(
		"600 socket",
	);
	expect(
		(
			await env.compose([
				"exec",
				"-T",
				"paas",
				"node",
				"-e",
				`require('node:http').get({
					socketPath: process.argv[1], path: '/stats', signal: AbortSignal.timeout(2000),
				}, response => { console.log(response.statusCode); response.resume(); });`,
				envoyAdminSocketPath,
			])
		).trim(),
	).toBe("403");

	const [workload] = await env.workloadIds("public");
	const [envoy] = JSON.parse(await env.docker(["inspect", envoyName]));
	const [app] = JSON.parse(await env.docker(["inspect", workload!]));
	const [bridge] = Object.keys(app.NetworkSettings.Networks);
	const address = envoy.NetworkSettings.Networks[bridge!].IPAddress;
	expect(address).toBeTruthy();
	expect(envoy.NetworkSettings.Ports["9901/tcp"]).toBeUndefined();
	const probe = await env.docker([
		"exec",
		workload!,
		"node",
		"-e",
		`
		const fs = require('node:fs');
		const net = require('node:net');
		const socket = net.connect({ host: process.argv[1], port: 9901 });
		socket.setTimeout(2000, () => socket.destroy(new Error('TCP probe timed out')));
		socket.on('connect', () => { socket.destroy(); process.exitCode = 1; });
		socket.on('error', error => {
			if (error.code !== 'ECONNREFUSED' || fs.existsSync(process.argv[2])) throw error;
			console.log('admin unreachable');
		});
	`,
		address,
		envoyAdminSocketPath,
	]);
	expect(probe.trim()).toBe("admin unreachable");

	await env.docker(["rm", "-f", envoy.Id]);
	await waitFor(
		"PaaS recreates the removed Envoy",
		async () => {
			const id = (await env.docker(["inspect", "--format", "{{.Id}}", envoyName])).trim();
			return id !== envoy.Id && (await dumpMatchesDiscovery());
		},
		45_000,
	);
	await env.waitReady("public", "v1");
	expect(await env.workloadIds("public")).toEqual([workload]);
	await env.compose(["restart", "paas"]);
	await waitFor("persisted CDS and LDS after PaaS restart", dumpMatchesDiscovery);
	await env.update("public", "v2");
	await env.waitReady("public", "v2");
	await waitFor("updated CDS and LDS after PaaS restart", dumpMatchesDiscovery);
});

test("the built image's production command deploys and authorizes without test composition", async ({
	environment: env,
}) => {
	const id = (await env.compose(["ps", "-q", "paas"])).trim();
	const [container] = JSON.parse(await env.docker(["inspect", id]));
	expect(container.Config.Cmd).toEqual(["node", "dist/main.js"]);
	expect(container.Config.Env.some((entry: string) => entry.startsWith("MOCK_GITHUB"))).toBe(false);
	expect(container.Mounts.some((mount: { Destination: string }) => mount.Destination.includes("bootstrap.mjs"))).toBe(
		false,
	);
	expect((await env.request(env.url("public", "/version"))).status).toBe(200);
	expect((await env.request(env.url("private", "/version"))).status).toBe(302);
	expect((await env.request(env.url("private", "/version"), `__Secure-paas_session=${env.session()}`)).status).toBe(
		200,
	);
	expect(env.github.server.requests).toHaveLength(0);
	const discoveryPath = "/discovery/metrics";
	const tokenPath = `${env.directory}/var/_paas/metrics-discovery.token`;
	const token = await readFile(tokenPath);
	expect(Boolean(token)).toBe(true);
	await env.compose([
		"exec",
		"-T",
		"paas",
		"node",
		"-e",
		`const { readFile } = require("node:fs/promises");
		const { ok } = require("node:assert/strict");
		(async () => {
			const url = "http://127.0.0.1:9090/discovery/metrics";
			const token = await readFile("/var/homelab-paas/_paas/metrics-discovery.token", "utf8");
			ok((await fetch(url)).status === 401);
			const response = await fetch(url, { headers: { authorization: "Bearer " + token } });
			ok(response.ok && Array.isArray(await response.json()));
		})().catch((error) => { console.error(error); process.exitCode = 1; });`,
	]);
	const headers = { authorization: `Bearer ${token}` };
	const publicResponse = await env.request(env.url("public", discoveryPath), "", { headers });
	expect(await publicResponse.text()).toContain("Hello, test-service");
	const managementResponse = await env.request(env.url("", discoveryPath), `__Secure-paas_session=${env.session()}`, {
		headers,
	});
	expect(managementResponse.headers.get("content-type")).not.toContain("application/json");
	const workloads = await env.workloadIds("private");
	await env.compose(["restart", "paas"]);
	await waitFor(
		"production restart restores authenticated routing",
		async () =>
			(await env.request(env.url("private", "/version"), `__Secure-paas_session=${env.session()}`)).status
			=== 200,
	);
	expect(await env.workloadIds("private")).toEqual(workloads);
	expect((await readFile(tokenPath)) === token).toBe(true);
	await env.compose(["stop", "paas"]);
	expect(JSON.parse(await env.docker(["inspect", id])).at(0).State).toMatchObject({ Running: false, ExitCode: 0 });
	const path = `${env.directory}/etc/config.yaml`;
	const original = (await readFile(path))!;
	try {
		await atomicWriteFile(path, "invalid: configuration", { mode: 0o600 });
		await env.compose(["up", "-d", "--no-deps", "paas"]);
		await waitFor("fatal startup exit", async () => {
			const [container] = JSON.parse(await env.docker(["inspect", id]));
			return !container.State.Running && container.State.ExitCode === 1;
		});
		expect(await env.compose(["logs", "--no-color", "paas"])).toContain(
			"Fatal process failure: unhandledRejection",
		);
		expect(await env.workloadIds("private")).toEqual(workloads);
	} finally {
		await atomicWriteFile(path, original, { mode: 0o600 });
	}
});
