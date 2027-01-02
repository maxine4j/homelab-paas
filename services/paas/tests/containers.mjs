import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { mkdir, rm, writeFile } from "../src/util/file.ts";
import { fixtureRegistryAddress, fixtureRegistryHost } from "./fixtures/registry.ts";
import { artifactDirectory } from "./util/git.ts";
import { waitFor } from "./util/wait.ts";

const root = resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const mode = args.shift() ?? "all";
const down = mode === "development-down";
const development = mode === "development" || down;
if (!development && !["all", "integration", "e2e"].includes(mode))
	throw new Error("Expected all, integration, e2e, development or development-down");
const unique = randomUUID().slice(0, 8);
const id = development
	? `paas-dev-${createHash("sha256").update(root).digest("hex").slice(0, 12)}`
	: `paas-tests-${unique}`;
const build = development ? `${id}-${unique}` : id;
const directory = development ? resolve(root, "artifacts", id) : await artifactDirectory(id);
if (development) await mkdir(directory, { recursive: true, mode: 0o700 });
const image = `${build}:local`;
const paas = development ? `${build}-control-plane:dev` : (process.env["PAAS_IMAGE"] ?? "homelab-paas/paas:ci");
const workload = development
	? `${build}-test-service:dev`
	: (process.env["TEST_SERVICE_IMAGE"] ?? "homelab-paas/test-service:ci");
const browser = process.env["PLAYWRIGHT_IMAGE"] ?? "homelab-paas/playwright:ci";
const envoy = "envoyproxy/envoy:v1.37.0";
const tailscale =
	"tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4";
const registry = "registry:2";
const headscale = "headscale/headscale:0.28.0";
const gateway = mode === "all" || (mode === "integration" && args.some((arg) => arg.includes("tailscale-gateway")));
const needsImages = mode !== "integration" || gateway;
const archive = needsImages && !development ? process.env["PAAS_TEST_IMAGE_ARCHIVE"] : undefined;
const mountedArchive = "/test-images.tar.zst";
const execute = promisify(execFile);
const abort = new AbortController();
let cleaning = false;
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => abort.abort(new Error(`Interrupted by ${signal}`)));

const run = (args, quiet = false) =>
	new Promise((resolve, reject) => {
		const child = spawn("docker", args, {
			cwd: root,
			stdio: quiet ? "pipe" : "inherit",
			signal: cleaning ? undefined : abort.signal,
		});
		let stderr = "";
		child.stdout?.resume();
		child.stderr?.on("data", (chunk) => {
			stderr = `${stderr}${chunk}`.slice(-16_384);
		});
		child.on("error", reject);
		child.on("exit", (code, signal) =>
			code === 0 ? resolve() : reject(new Error(`docker ${args.at(0)} failed (${code ?? signal}): ${stderr}`)),
		);
	});

// Stream exact image layers into the private Engine.
const loadImages = (images) =>
	new Promise((resolve, reject) => {
		const save = spawn("docker", ["save", ...images], {
			cwd: root,
			stdio: ["ignore", "pipe", "inherit"],
			signal: abort.signal,
		});
		const load = spawn("docker", ["exec", "-i", id, "docker", "load"], {
			cwd: root,
			stdio: ["pipe", "inherit", "inherit"],
			signal: abort.signal,
		});
		const fail = (error) => {
			save.kill();
			load.kill();
			reject(error);
		};
		save.on("error", fail);
		load.on("error", fail);
		load.stdin.on("error", fail);
		save.stdout.pipe(load.stdin);
		const completion = (child, name) =>
			new Promise((resolve, reject) =>
				child.on("exit", (code, signal) =>
					code === 0 ? resolve() : reject(new Error(`${name} failed (${code ?? signal})`)),
				),
			);
		Promise.all([completion(save, "Image export"), completion(load, "Image import")]).then(resolve, fail);
	});

let created = false;
let runnerImage;
let existing;
let preserve = false;
let locked = false;
const developmentImages = [];
const failures = [];
const lock = `${directory}/operation.lock`;
const developmentState = async () => {
	const { stdout } = await execute("docker", ["exec", id, "cat", "/workspace/development.json"], {
		cwd: root,
		timeout: 5000,
	});
	return JSON.parse(stdout);
};
const inspectDevelopment = async () => {
	try {
		const { stdout } = await execute("docker", ["container", "inspect", id], { cwd: root, timeout: 5000 });
		const [container] = JSON.parse(stdout);
		if (container?.Config.Labels?.["homelab-paas.development"] !== id) {
			throw new Error("A foreign container owns the development runner name");
		}
		return { running: container.State.Running, image: container.Config.Image };
	} catch (error) {
		if (String(error.stderr).includes("No such container")) return undefined;
		throw error;
	}
};
const developmentCommand = (...command) =>
	run(["exec", id, "node", "--experimental-transform-types", "services/paas/tests/development.mjs", ...command]);
const startDevelopmentCommand = (action) =>
	run([
		"exec",
		"-d",
		id,
		"sh",
		"-c",
		'exec node --experimental-transform-types services/paas/tests/development.mjs "$1" > /workspace/artifacts/development-bootstrap.log 2>&1',
		"development",
		action,
	]);
const devCa = `${directory}/development-ca.pem`;
const deploy = async () => {
	if (development) {
		const revision = (await execute("git", ["rev-parse", "HEAD"], { cwd: root, timeout: 5000 })).stdout.trim();
		for (const [dockerfile, tag, flags] of [
			["services/paas/Dockerfile", paas, ["--build-arg", `BUILD_SHA=${revision}`]],
			["services/test-service/Dockerfile", workload, []],
		]) {
			await run(["build", "-f", dockerfile, "-t", tag, ...flags, "."]);
			developmentImages.push(tag);
		}
	}
	if (existing) {
		if (!existing.running) await run(["start", id]);
	} else {
		await run(["build", "-f", "services/paas/tests/fixtures/runner.Dockerfile", "-t", image, "."]);
		runnerImage = image;
		created = true;
		await run([
			"run",
			"-d",
			"--privileged",
			"--name",
			id,
			"--label",
			development ? `homelab-paas.development=${id}` : `homelab-paas.test-run=${id}`,
			"-e",
			"DOCKER_TLS_CERTDIR=",
			"-e",
			`PAAS_IMAGE=${paas}`,
			"-e",
			`TEST_SERVICE_IMAGE=${workload}`,
			"-e",
			`PLAYWRIGHT_IMAGE=${browser}`,
			...(development ? ["--publish", "127.0.0.1::9443"] : []),
			...(mode === "e2e" || mode === "all"
				? ["--add-host", `${fixtureRegistryHost}:${fixtureRegistryAddress}`]
				: []),
			...(archive ? ["--mount", `type=bind,source=${resolve(archive)},target=${mountedArchive},readonly`] : []),
			image,
			"dockerd",
			"--host=unix:///var/run/docker.sock",
		]);
	}
	await waitFor(
		"private Docker Engine",
		async () => {
			await run(["exec", id, "docker", "info"], true);
			return true;
		},
		60_000,
		abort.signal,
	);
	if (archive) {
		await run(["exec", id, "docker", "load", "--input", mountedArchive]);
	} else if (development && existing) {
		await loadImages([paas, workload]);
	} else if (needsImages) {
		for (const ref of [envoy, headscale, tailscale, ...(development ? [] : [registry])]) {
			try {
				await run(["image", "inspect", ref], true);
			} catch {
				await run(["pull", ref]);
			}
		}
		const gatewayId = (await execute("docker", ["inspect", "-f", "{{.Id}}", tailscale])).stdout.trim();
		await loadImages([paas, workload, ...(development ? [] : [browser, registry]), envoy, headscale, gatewayId]);
		await run(["exec", id, "docker", "tag", gatewayId, "homelab-paas/test-gateway:ci"]);
	}
	if (development) {
		if (!existing || !existing.running) {
			const action = existing ? "resume" : "start";
			await startDevelopmentCommand(action);
		}
		if (existing) {
			if (!existing.running) await developmentCommand("ready");
			await developmentCommand("replace", paas);
		}
		const ready = await waitFor("development management HTTPS", developmentState, 120_000, abort.signal);
		await waitFor(
			"development CA",
			async () => {
				await run(["exec", id, "test", "-s", "/workspace/artifacts/development-ca.pem"], true);
				return true;
			},
			10_000,
			abort.signal,
		);
		await run(["cp", `${id}:/workspace/artifacts/development-ca.pem`, devCa]);
		await developmentCommand("report");
		const { stdout } = await execute("docker", ["port", id, "9443/tcp"], { cwd: root, timeout: 5000 });
		const address = stdout.trim();
		if (!/^127\.0\.0\.1:[0-9]+$/.test(address)) throw new Error("Unexpected development host binding");
		const hostname = new URL(ready.url).hostname;
		const profile = resolve(directory, "chromium-profile");
		const shell = (argument) => "'" + argument.replaceAll("'", "'\"'\"'") + "'";
		const chrome = process.platform === "darwin" ? 'open -na "Google Chrome" --args' : "chromium";
		console.log(`Development CA: ${devCa}`);
		console.log(`Trust the development CA in your test browser, then run:`);
		console.log(
			`${chrome} --user-data-dir=${shell(profile)} --host-resolver-rules=${shell(`MAP ${hostname} ${address}`)} ${shell(ready.url)}`,
		);
		console.log(
			`curl --cacert ${shell(devCa)} --connect-to ${shell(`${hostname}:443:${address}`)} ${shell(new URL("/auth/status", ready.url).href)}`,
		);
		preserve = true;
	}
	if (mode !== "e2e" && !development) {
		const flags = gateway ? ["-e", "PAAS_TEST_TAILSCALE_GATEWAY=1"] : [];
		await run(["exec", ...flags, id, "pnpm", "test:integration", ...(mode === "integration" ? args : [])]);
	}
	if (mode !== "integration" && !development) {
		const shard = args[0]?.match(/^--balanced-shard=(.*)$/)?.[1];
		const command =
			shard === undefined
				? ["pnpm", "--filter", "@homelab-paas/paas", "test:e2e", ...args]
				: ["node", "services/paas/tests/shards.mts", shard, ...args.slice(1)];
		await run(["exec", id, ...command]);
	}
};
try {
	console.log(`Container artifacts: ${directory}`);
	if (development) {
		await mkdir(lock, { mode: 0o700 });
		locked = true;
		existing = await inspectDevelopment();
	}
	if (down) {
		if (existing) {
			created = true;
			runnerImage = existing.image;
			if (existing.running) await developmentCommand("diagnostics");
		}
	} else {
		await deploy();
	}
} catch (error) {
	failures.push(error);
} finally {
	cleaning = true;
	const attempt = async (operation) => {
		try {
			await operation();
		} catch (error) {
			failures.push(error);
		}
	};
	if (created && !preserve) {
		// Keep Unix sockets on the runner's Linux filesystem and export artifacts after the tests.
		await attempt(() => run(["cp", `${id}:/workspace/artifacts/.`, directory]));
		await attempt(async () => {
			for (const [name, args] of [
				["engine.log", ["logs", id]],
				...(!down || existing.running
					? [
							["docker-final.txt", ["exec", id, "docker", "ps", "-a", "--no-trunc"]],
							["networks-final.txt", ["exec", id, "docker", "network", "ls"]],
						]
					: []),
			]) {
				const result = await execute("docker", args, {
					cwd: root,
					timeout: 15_000,
					maxBuffer: 16 * 1024 * 1024,
				});
				await writeFile(`${directory}/${name}`, `${result.stdout}${result.stderr}`, { mode: 0o600 });
			}
		});
		await attempt(() => run(["rm", "-fv", id]));
	}
	if (development && existing && !down && failures.length) {
		await attempt(() => run(["cp", `${id}:/workspace/artifacts/.`, directory]));
	}
	if (runnerImage && !preserve) await attempt(() => run(["image", "rm", runnerImage]));
	if (developmentImages.length) await attempt(() => run(["image", "rm", ...developmentImages]));
	if (locked) await attempt(() => rm(lock, { recursive: true, force: true }));
}
if (failures.length) throw new AggregateError(failures, "Container run failed; diagnostics retained");
