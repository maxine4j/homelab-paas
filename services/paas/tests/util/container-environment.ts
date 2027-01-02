import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type { PlatformConfig } from "../../src/config/types.ts";
import { JwtClient } from "../../src/ingress/auth/jwt-client.ts";
import { mkdir, readFile, rm, writeFile } from "../../src/util/file.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { parseYaml, stringifyYaml } from "../../src/util/yaml.ts";
import { MockGitHub } from "../mocks/github.ts";
import { artifactDirectory, TestGit } from "./git.ts";
import { ImageRetention } from "./image-retention.ts";
import { ingressPorts } from "./ports.ts";
import { createTls, seedTls } from "./tls.ts";
import { waitFor } from "./wait.ts";

const execute = promisify(execFile);
const fixtures = resolve(import.meta.dirname, "../fixtures");
const root = resolve(import.meta.dirname, "../../../..");
const registryHost = "ghcr.io";
const registryTrust = `/etc/docker/certs.d/${registryHost}`;

interface UpdateFixture {
	image: string;
	previousImageId: string;
	replacementImageId: string;
	registry: string;
	bootstrapPath: string;
}

/** One test owns one cluster, bare Git remote, state directory and OAuth server. */
export class ContainerEnvironment {
	readonly cluster = `e2e-${randomUUID().slice(0, 8)}`;
	readonly github = new MockGitHub();
	readonly image: string;
	readonly paasImage = process.env["PAAS_IMAGE"] ?? "homelab-paas/paas:ci";
	directory = "";
	git!: TestGit;
	config!: PlatformConfig;
	ca = "";
	caPath = "";
	private composeEnvironment: NodeJS.ProcessEnv = {};
	private readonly descriptions: Record<string, string> = {};
	private browserContainer: string | undefined;
	private browserImage: string | undefined;
	private installedBootstrap: string | undefined;
	private originalHosts: string | undefined;
	private registryTrustCreated = false;

	constructor(
		private readonly tailscaleCoordinator?: string,
		image?: string,
		private tailscaleImage?: string,
		browserImage?: string,
	) {
		this.image = image ?? process.env["TEST_SERVICE_IMAGE"] ?? "homelab-paas/test-service:ci";
		this.browserImage = browserImage;
	}

	setTailscaleImage(image: string): void {
		this.tailscaleImage = image;
	}

	async start(mode: "update", candidate?: "unstartable"): Promise<UpdateFixture>;
	async start(mode?: boolean): Promise<void>;
	async start(mode: boolean | "update" = false, candidate?: "unstartable"): Promise<UpdateFixture | void> {
		if (
			mode === "update"
			&& (process.env["PAAS_PRIVATE_TEST_ENGINE"] !== "1"
				|| process.env["DOCKER_HOST"]
				|| process.env["DOCKER_CONTEXT"])
		)
			throw new Error("The update fixture requires the disposable local Engine");
		this.directory = await artifactDirectory(this.cluster);
		this.git = new TestGit(this.directory);
		await this.git.init();
		await this.github.server.listen();
		// Keep image bytes in use; global setup resolved IDs because prune can remove tags.
		const images = new ImageRetention(this.cluster, (args) => this.docker(args));
		if (!this.browserImage)
			[this.browserImage] = await images.resolve([
				process.env["PLAYWRIGHT_IMAGE"] ?? "homelab-paas/playwright:ci",
			]);
		await images.retain([this.paasImage, this.image, this.browserImage!, "envoyproxy/envoy:v1.37.0"]);
		this.config = parseYaml((await readFile(join(fixtures, "config.yaml")))!, "test config") as PlatformConfig;
		this.config.metadata.clusterId = this.cluster;
		this.config.ingress.baseDomain = `${this.cluster}.paas.test`;
		[this.config.ingress.httpPort, this.config.ingress.httpsPort] = await ingressPorts();
		for (const service of ["public", "private", "second"]) {
			this.config.services[service] = {
				remote: this.git.remote,
				branch: "main",
				descriptorPath: `${service}.sd.yaml`,
			};
			this.descriptions[`${service}.sd.yaml`] = await this.descriptor(service, "v1");
		}
		await this.git.commit(this.descriptions);
		await mkdir(`${this.directory}/etc`, { recursive: true, mode: 0o700 });
		await writeFile(`${this.directory}/etc/config.yaml`, stringifyYaml(this.config), { mode: 0o600 });
		const tls = await createTls(
			`${this.directory}/tls`,
			this.config.ingress.baseDomain,
			Object.keys(this.config.services),
		);
		this.ca = tls.ca;
		this.caPath = tls.caPath;
		await seedTls(`${this.directory}/var/_paas/envoy`, tls, "/var/homelab-paas/_paas/envoy");
		this.composeEnvironment = {
			...process.env,
			PAAS_IMAGE: this.paasImage,
			TEST_CLUSTER: this.cluster,
			TEST_DIRECTORY: this.directory,
			TEST_HTTP_PORT: String(this.config.ingress.httpPort),
			TEST_HTTPS_PORT: String(this.config.ingress.httpsPort),
		};
		let update: UpdateFixture | undefined;
		if (mode === "update") {
			update = await this.prepareUpdate(candidate);
		} else if (!mode) {
			const origin = this.github.server.url.replace("127.0.0.1", "host.docker.internal");
			await writeFile(
				`${this.directory}/override.yaml`,
				stringifyYaml({
					services: {
						paas: {
							command: ["node", "tests/bootstrap.mjs"],
							volumes: [
								`${resolve(import.meta.dirname, "../bootstrap.mjs")}:/app/services/paas/tests/bootstrap.mjs:ro`,
							],
							environment: {
								MOCK_GITHUB_ORIGIN: origin,
								MOCK_GITHUB_BROWSER_ORIGIN: origin,
								PAAS_TEST_TAILSCALE_COORDINATOR: this.tailscaleCoordinator,
								PAAS_TEST_TAILSCALE_IMAGE: this.tailscaleImage,
							},
						},
					},
				}),
				{ mode: 0o600 },
			);
		}
		await this.compose(["up", "-d"]);
		await this.waitReady("public", "v1");
		for (const service of ["private", "second"])
			await waitFor(
				`${service} ready checkpoint`,
				async () => (await this.checkpoint(service))?.phase === "ready",
			);
		return update;
	}

	url(service: string, path = "/"): string {
		return `https://${service ? `${service}.` : ""}${this.config.ingress.baseDomain}:${this.config.ingress.httpsPort}${path}`;
	}

	session(userId = "Alice", now = Date.now()): string {
		return new JwtClient(testConfig(this.config), () => now).issue({ userId, sessionId: randomUUID() }, "session");
	}

	async descriptor(serviceId: string, version: string, strategy = "recreate", ready = true): Promise<string> {
		const value = parseYaml((await readFile(join(fixtures, "service.sd.yaml")))!, "test descriptor") as {
			metadata: { serviceId: string };
			resources: {
				app: {
					image: string;
					ingress: { auth: boolean };
					rolloutStrategy?: string;
					env: { name: string; value: string }[];
				};
			};
		};
		value.metadata.serviceId = serviceId;
		value.resources.app.image = this.image;
		value.resources.app.ingress.auth = serviceId !== "public";
		value.resources.app.rolloutStrategy = strategy;
		value.resources.app.env = [
			{ name: "VERSION", value: version },
			{ name: "READY", value: String(ready) },
		];
		return stringifyYaml(value);
	}

	async update(service: string, version: string, strategy = "recreate", ready = true): Promise<string> {
		this.descriptions[`${service}.sd.yaml`] = await this.descriptor(service, version, strategy, ready);
		return this.git.commit(this.descriptions);
	}

	async checkpoint(
		service: string,
	): Promise<{ phase: string; activeRevision?: string; desiredRevision?: string; failures?: number } | undefined> {
		const value = await readFile(`${this.directory}/var/${service}/state.yaml`);
		return value
			? (parseYaml(value, "test checkpoint") as {
					phase: string;
					activeRevision?: string;
					desiredRevision?: string;
					failures?: number;
				})
			: undefined;
	}

	async waitReady(service: string, version: string): Promise<void> {
		await waitFor(`${service} serving ${version} through trusted HTTPS`, async () => {
			const response = await this.request(
				this.url(service, "/version"),
				`__Secure-paas_session=${this.session()}`,
			);
			return (
				response.status === 200
				&& (await response.json()).version === version
				&& (await this.checkpoint(service))?.phase === "ready"
			);
		});
	}

	/** Verify the CA and original DNS hostname while connecting to loopback ingress. */
	request(
		url: string,
		cookie = "",
		options: {
			method?: "GET" | "POST";
			headers?: Record<string, string>;
			body?: string;
			ca?: string;
			timeoutMs?: number;
		} = {},
	): Promise<Response> {
		return new Promise((resolve, reject) => {
			const req = httpsRequest(
				url,
				{
					ca: options.ca ?? this.ca,
					// Probe the active listener after xDS changes instead of reusing a connection on a draining listener.
					agent: false,
					method: options.method ?? "GET",
					family: 4,
					lookup: (_host, _options, callback) => callback(null, "127.0.0.1", 4),
					headers: { cookie, ...options.headers },
					timeout: options.timeoutMs ?? 5000,
				},
				(res) => {
					const chunks: Buffer[] = [];
					res.on("data", (chunk: Buffer) => chunks.push(chunk));
					res.on("error", reject);
					res.on("end", () => {
						const headers = new Headers();
						for (const [key, value] of Object.entries(res.headers))
							for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
								headers.append(key, item);
						const body = chunks.length ? Buffer.concat(chunks) : null;
						resolve(new Response(body, { status: res.statusCode, headers }));
					});
				},
			);
			req.on("timeout", () => req.destroy(new Error(`HTTPS observation timed out: ${url}`)));
			req.on("error", reject);
			req.end(options.body);
		});
	}

	async workloadIds(service: string): Promise<string[]> {
		return (
			await this.docker([
				"ps",
				"-aq",
				"--filter",
				`label=homelab-paas.cluster=${this.cluster}`,
				"--filter",
				`label=homelab-paas.service=${service}`,
			])
		)
			.trim()
			.split("\n")
			.filter(Boolean);
	}

	async compose(args: string[]): Promise<string> {
		const files = ["-f", this.installedBootstrap ?? join(fixtures, "compose.yaml")];
		if (!this.installedBootstrap && (await readFile(`${this.directory}/override.yaml`)))
			files.push("-f", `${this.directory}/override.yaml`);
		return this.docker(["compose", "-p", this.cluster, ...files, ...args], this.composeEnvironment);
	}

	async envoyConfigDump(): Promise<string> {
		return this.compose([
			"exec",
			"-T",
			"paas",
			"node",
			"--input-type=module",
			"-e",
			`import { NodeEnvoyTransport } from './dist/envoy/envoy-transport.js';
			import { envoyAdminSocketPath } from './dist/store/internal-storage.js';
			import { sleep } from './dist/util/sleep.js';
			const transport = new NodeEnvoyTransport({
				adminSocketPath: envoyAdminSocketPath, timeoutMs: 2000, maxResponseBytes: 16 * 1024 * 1024,
			}, sleep);
			const { status, body } = await transport.readConfigDump();
			if (status !== 200) throw new Error('Envoy config dump returned HTTP ' + status);
			console.log(body);`,
		]);
	}

	async docker(args: string[], env = process.env): Promise<string> {
		return (await execute("docker", args, { cwd: root, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 }))
			.stdout;
	}

	async startBrowser(resolverOverrides = ""): Promise<string> {
		const envoy = (await this.compose(["ps", "-q", "envoy"])).trim();
		const address = (
			await this.docker([
				"inspect",
				"--format",
				`{{(index .NetworkSettings.Networks "${this.cluster}_default").IPAddress}}`,
				envoy,
			])
		).trim();
		this.browserContainer = `${this.cluster}-browser`;
		await this.docker([
			"run",
			"-d",
			"--init",
			"--name",
			this.browserContainer,
			"--label",
			`homelab-paas.cluster=${this.cluster}`,
			"--network",
			`${this.cluster}_default`,
			"--add-host",
			"host.docker.internal:host-gateway",
			"--shm-size",
			"256m",
			"-p",
			"127.0.0.1::3000",
			"-v",
			`${root}:${root}:ro`,
			"-v",
			`${this.directory}:/test-state:ro`,
			"-e",
			`TEST_DOMAIN=${this.config.ingress.baseDomain}`,
			"-e",
			`ENVOY_ADDRESS=${address}`,
			"-e",
			`TEST_HOST_RESOLVER_OVERRIDES=${resolverOverrides}`,
			this.browserImage!,
			"node",
			resolve(import.meta.dirname, "browser-server.mjs"),
		]);
		const endpoint = await waitFor("trusted Chromium browser server", async () => {
			const logs = await this.docker(["logs", this.browserContainer!]);
			return logs.match(/ws:\/\/[^\s]+/)?.at(0);
		});
		const port = (await this.docker(["port", this.browserContainer, "3000/tcp"])).trim().split(":").at(-1);
		const url = new URL(endpoint);
		url.hostname = "127.0.0.1";
		url.port = port!;
		return url.href;
	}

	async close(): Promise<void> {
		// Compose does not own workloads or service networks. Remove only this cluster's objects.
		const failures: unknown[] = [];
		const attempt = async (operation: () => Promise<unknown>) => {
			try {
				await operation();
			} catch (error) {
				failures.push(error);
			}
		};
		await attempt(() => this.compose(["stop", "paas"]));
		const containers = (await this.docker(["ps", "-aq", "--filter", `label=homelab-paas.cluster=${this.cluster}`]))
			.trim()
			.split("\n")
			.filter(Boolean);
		if (containers.length) await attempt(() => this.docker(["rm", "-f", ...containers]));
		await attempt(() => this.compose(["down", "--remove-orphans"]));
		const networks = (
			await this.docker(["network", "ls", "-q", "--filter", `label=homelab-paas.cluster=${this.cluster}`])
		)
			.trim()
			.split("\n")
			.filter(Boolean);
		if (networks.length) await attempt(() => this.docker(["network", "rm", ...networks]));
		// Image IDs are shared test inputs; keep their bytes available for later tests.
		await attempt(() => this.github.server.close());
		const hosts = this.originalHosts;
		if (hosts !== undefined) await attempt(() => writeFile("/etc/hosts", hosts));
		if (this.registryTrustCreated) await attempt(() => rm(registryTrust, { recursive: true }));
		if (failures.length) throw new AggregateError(failures, "Test cluster cleanup failed");
	}

	private async prepareUpdate(candidateTarget = "replacement"): Promise<UpdateFixture> {
		// Docker resolves the production-shaped reference entirely within this disposable runner.
		const tlsDirectory = join(this.directory, "registry-tls");
		const tls = await createTls(tlsDirectory, registryHost);
		await mkdir("/etc/docker/certs.d", { recursive: true });
		await mkdir(registryTrust);
		this.registryTrustCreated = true;
		await writeFile(join(registryTrust, "ca.crt"), tls.ca);
		this.originalHosts = await readFile("/etc/hosts");
		if (this.originalHosts === undefined) throw new Error("The private Engine's hosts file is missing");
		await writeFile("/etc/hosts", `${this.originalHosts}\n127.0.0.1 ${registryHost}\n`);
		if (!(await lookup(registryHost, { all: true })).every(({ address }) => address === "127.0.0.1"))
			throw new Error("The fixture registry must resolve to loopback");

		const registry = `${this.cluster}-registry`;
		await this.docker([
			"run",
			"-d",
			"--name",
			registry,
			"--label",
			`homelab-paas.cluster=${this.cluster}`,
			"-p",
			"127.0.0.1:443:5000",
			"-v",
			`${tlsDirectory}:/tls:ro`,
			"-e",
			"REGISTRY_HTTP_TLS_CERTIFICATE=/tls/leaf.pem",
			"-e",
			"REGISTRY_HTTP_TLS_KEY=/tls/leaf.key",
			"registry:2",
		]);
		await waitFor(
			"fixture registry",
			async () => (await this.request(`https://${registryHost}/v2/`, "", { ca: tls.ca })).status === 200,
		);

		const base = `${this.cluster}-paas-base:fixture`;
		const previous = `${this.cluster}-paas:previous`;
		const candidate = `${registryHost}/fixture/${this.cluster}:replacement`;
		await this.docker(["tag", this.paasImage, base]);
		for (const [tag, version, target] of [
			[previous, "v1.0.0", "fixture"],
			[candidate, "v2.0.0", candidateTarget],
		] as const) {
			await this.docker([
				"build",
				"-f",
				join(fixtures, "update.Dockerfile"),
				"--target",
				target,
				"-t",
				tag,
				"--build-arg",
				`PAAS_BASE_IMAGE=${base}`,
				"--build-arg",
				`FIXTURE_VERSION=${version}`,
				"--build-arg",
				`FIXTURE_CLUSTER=${this.cluster}`,
				".",
			]);
		}
		const [previousImageId, replacementImageId] = await new ImageRetention(this.cluster, (args) =>
			this.docker(args),
		).resolve([previous, candidate]);
		if (!previousImageId || !replacementImageId) throw new Error("Both fixture images must be built");
		const push = await this.docker(["push", candidate]);
		const digest = /digest: (sha256:[a-f0-9]{64})/.exec(push)?.at(1);
		if (!digest) throw new Error("The fixture registry did not report a manifest digest");
		const image = `${candidate.split(":").at(0)}@${digest}`;
		await this.docker(["image", "rm", replacementImageId]);

		await writeFile(join(this.directory, "etc/update-candidate"), image, { mode: 0o600 });
		this.composeEnvironment["PAAS_IMAGE"] = previousImageId;
		const bootstrapPath = join(this.directory, "etc/docker-compose.yaml");
		await writeFile(bootstrapPath, await this.compose(["config"]), { mode: 0o600 });
		this.installedBootstrap = bootstrapPath;
		return { image, previousImageId, replacementImageId, registry, bootstrapPath };
	}
}
