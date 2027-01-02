import { execFile } from "node:child_process";
import { request } from "node:https";
import { promisify } from "node:util";

import { AuthStore } from "../src/ingress/auth/auth-store.ts";
import { atomicWriteFile, readFile } from "../src/util/file.ts";
import { ContainerEnvironment } from "./util/container-environment.ts";
import { TestTailnet } from "./util/test-tailnet.ts";
import { waitFor } from "./util/wait.ts";

if (process.env["PAAS_PRIVATE_TEST_ENGINE"] !== "1" || process.env["DOCKER_HOST"] || process.env["DOCKER_CONTEXT"]) {
	throw new Error("The development appliance requires the private Docker runner");
}

const execute = promisify(execFile);
const docker = async (args) =>
	(await execute("docker", args, { maxBuffer: 16 * 1024 * 1024, timeout: 120_000 })).stdout;
const relayPort = 9443;
const statePath = "/workspace/development.json";
const readState = async () => {
	const content = await readFile(statePath);
	if (!content) throw new Error("Development state has not initialized");
	return JSON.parse(content);
};

const managementReady = async (state) => {
	const { hostname } = new URL(state.url);
	const ca = await readFile(state.caPath);
	if (!ca) throw new Error("Development CA is unavailable");
	return waitFor(
		"verified development management HTTPS",
		() =>
			new Promise((resolve, reject) => {
				const req = request(
					{
						agent: false,
						host: "127.0.0.1",
						port: relayPort,
						servername: hostname,
						headers: { host: hostname },
						ca,
						path: "/auth/status",
						timeout: 3000,
					},
					(response) => {
						response.resume();
						resolve(response.statusCode === 200);
					},
				);
				req.on("timeout", () => req.destroy(new Error("Management HTTPS timed out")));
				req.on("error", reject);
				req.end();
			}),
	);
};

const start = async () => {
	const deployment = new ContainerEnvironment(relayPort);
	try {
		await deployment.start("setup");
		const ca = await readFile(deployment.caPath);
		if (!ca) throw new Error("Development CA is unavailable");
		await atomicWriteFile("/workspace/artifacts/development-ca.pem", ca);
	} catch (error) {
		await saveLogs(deployment).catch(() => {});
		throw error;
	}
};

const resume = async (state) => {
	await docker(["start", `${state.cluster}-headscale`, `${state.cluster}-peer`, state.controller]);
	const tailnet = new TestTailnet(state.cluster, docker, "homelab-paas/test-gateway:ci");
	await tailnet.connect(state.bridgeGateway, state.socks, relayPort);
	await managementReady(state);
};

const replace = async (state, image) => {
	if (!image) throw new Error("Missing development control-plane image");
	const previous = (await docker(["container", "inspect", "--format", "{{.Image}}", state.controller])).trim();
	const replacement = (await docker(["image", "inspect", "--format", "{{.Id}}", image])).trim();
	if (previous === replacement) {
		await managementReady(state);
		return;
	}
	const runController = (imageId) => docker([...state.controllerArguments, imageId, "node", "tests/bootstrap.mjs"]);
	await docker(["stop", "--time", "5", state.controller]);
	await docker(["rm", state.controller]);
	try {
		await runController(replacement);
		await managementReady(state);
	} catch (error) {
		await saveLogs(state).catch(() => {});
		await docker(["rm", "-f", state.controller]).catch(() => {});
		await runController(previous);
		await managementReady(state);
		throw new Error("The rebuilt control plane failed to start. The previous image was restored.", {
			cause: error,
		});
	}
};

const report = async (state) => {
	await managementReady(state);
	console.log(`Management URL: ${state.url}`);
	const auth = new AuthStore(`${state.directory}/var/platform/auth/auth.sqlite`, state.domain);
	try {
		await auth.open();
		const code = auth.issueSetupCode();
		if (code) console.log(`Setup code: ${code.code}`);
	} finally {
		auth.close();
	}
};

const saveLogs = async (state) => {
	for (const [name, container] of [
		["control-plane.log", state.controller],
		["envoy.log", state.envoy],
		["gateway.log", `${state.cluster}-tailscale`],
	]) {
		const logs = await execute("docker", ["logs", "--tail", "200", container], { timeout: 5000 }).catch(
			() => undefined,
		);
		if (logs) await atomicWriteFile(`/workspace/artifacts/${name}`, logs.stdout + logs.stderr);
	}
};

const action = process.argv[2] ?? "start";
if (action === "start") await start();
else if (action === "resume") await resume(await readState());
else if (action === "ready") await managementReady(await readState());
else if (action === "replace") await replace(await readState(), process.argv[3]);
else if (action === "report") await report(await readState());
else if (action === "diagnostics") await saveLogs(await readState());
else throw new Error("Unknown development command");
