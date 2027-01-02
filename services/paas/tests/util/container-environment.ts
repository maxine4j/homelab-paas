import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { deriveClusterId } from "../../src/config/paas-config.ts";
import type { PlatformConfig } from "../../src/config/types.ts";
import { AuthStore } from "../../src/ingress/auth/auth-store.ts";
import { ingressTlsDirectory } from "../../src/store/platform-paths.ts";
import { atomicWriteFile, mkdir, mkdtemp, readFile, rm, writeFile } from "../../src/util/file.ts";
import { parseYaml, stringifyYaml } from "../../src/util/yaml.ts";
import { artifactDirectory, TestGit } from "./git.ts";
import { ImageRetention } from "./image-retention.ts";
import { TestTailnet } from "./test-tailnet.ts";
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
	previousPin: string;
	replacementImageId: string;
	registry: string;
	bootstrapPath: string;
}

/** Each test owns a private cluster, Git remote, trusted CA and a userspace tailnet. */
export class ContainerEnvironment {
	private readonly domain = `e2e-${randomUUID().slice(0, 8)}.paas.test`;
	readonly cluster = deriveClusterId(this.domain);
	readonly controller = `${this.cluster}-controller`;
	readonly envoy = `paas-${this.cluster}-envoy`;
	readonly image = process.env["TEST_SERVICE_IMAGE"] ?? "homelab-paas/test-service:ci";
	readonly paasImage = process.env["PAAS_IMAGE"] ?? "homelab-paas/paas:ci";
	directory = "";
	git!: TestGit;
	config!: Omit<PlatformConfig, "metadata">;
	ca = "";
	caPath = "";
	setupCode = "";
	managementToken = "";
	publicToken = "";
	internalToken = "";
	private readonly descriptions: Record<string, string> = {};
	private browserImage = process.env["PLAYWRIGHT_IMAGE"] ?? "homelab-paas/playwright:ci";
	private originalHosts: string | undefined;
	private registryTrustCreated = false;
	private registryAddress?: string;
	private relay?: { host: string; port: number };
	private readonly gateway = "homelab-paas/test-gateway:ci";
	private readonly tailnet = new TestTailnet(this.cluster, (args) => this.docker(args), this.gateway);

	constructor(private readonly developmentRelayPort?: number) {}

	get managementCookie() {
		return `__Host-paas_management=${this.managementToken}`;
	}

	get publicCookie() {
		return `__Secure-paas_public=${this.publicToken}`;
	}

	async start(mode: "update", candidate?: "unstartable"): Promise<UpdateFixture>;
	async start(mode?: "setup" | "ready" | "approval"): Promise<void>;
	async start(
		mode: "setup" | "ready" | "update" | "approval" = "ready",
		candidate?: "unstartable",
	): Promise<UpdateFixture | void> {
		if (
			process.env["PAAS_PRIVATE_TEST_ENGINE"] !== "1"
			|| process.env["DOCKER_HOST"]
			|| process.env["DOCKER_CONTEXT"]
		)
			throw new Error("Use pnpm test:containers for the disposable Engine and dedicated ingress ports.");
		const development = this.developmentRelayPort !== undefined;
		this.directory = development ? await mkdtemp("/workspace/development-") : await artifactDirectory(this.cluster);
		this.git = new TestGit(this.directory);
		await this.git.init();
		const images = new ImageRetention(this.cluster, (args) => this.docker(args));
		if (!development) this.browserImage = (await images.resolve([this.browserImage]))[0]!;
		const [envoy] = await images.resolve(["envoyproxy/envoy:v1.37.0"]);
		await images.retain([this.paasImage, this.image, envoy!, ...(development ? [] : [this.browserImage])]);
		this.config = parseYaml((await readFile(join(fixtures, "config.yaml")))!, "test config") as typeof this.config;
		this.config.ingress.baseDomain = this.domain;
		if (mode === "update") this.config.releaseTrack = "stable";
		for (const service of development ? [] : ["public", "private", "second"]) {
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
		const tls = await createTls(`${this.directory}/tls`, this.domain);
		this.ca = tls.ca;
		this.caPath = tls.caPath;
		await seedTls(`${this.directory}/var/platform/tls/ingress`, tls, ingressTlsDirectory);
		const auth = new AuthStore(`${this.directory}/var/platform/auth/auth.sqlite`, this.domain);
		await auth.initializeFresh();
		auth.close();
		let gateway = this.gateway;
		const pending = `${this.directory}/var/platform/tailscale/node/fixture-pending-approval`;
		if (mode === "approval") {
			gateway = `${this.cluster}-approval:fixture`;
			await this.docker([
				"build",
				"-f",
				join(fixtures, "tailscale-approval.Dockerfile"),
				"--build-arg",
				`TAILSCALE_IMAGE=${this.gateway}`,
				"-t",
				gateway,
				fixtures,
			]);
			await mkdir(join(pending, ".."), { recursive: true, mode: 0o700 });
			await writeFile(pending, "", { mode: 0o600 });
			await this.docker([
				"run",
				"-d",
				"--network",
				"none",
				"--label",
				`homelab-paas.cluster=${this.cluster}`,
				"--entrypoint",
				"/bin/sleep",
				gateway,
				"900",
			]);
		}
		const { coordinator, bridgeGateway, socks, key } = await this.tailnet.start(`${this.directory}/headscale`);
		await mkdir(`${this.directory}/run`, { recursive: true, mode: 0o700 });
		await writeFile(`${this.directory}/run/enrollment.key`, key, { mode: 0o600 });
		const update = mode === "update" ? await this.prepareUpdate(candidate) : undefined;
		const tests = "/app/services/paas/tests";
		const controllerArguments = [
			"run",
			"-d",
			"--init",
			"--name",
			this.controller,
			"--label",
			`homelab-paas.cluster=${this.cluster}`,
			"--label",
			"homelab-paas.role=control-plane",
			"--security-opt",
			"label=type:spc_t",
			"--security-opt",
			"label=level:s0",
			"-v",
			`${this.directory}/etc:/etc/paas`,
			"-v",
			`${this.directory}/var:/var/lib/paas`,
			"-v",
			`${this.directory}/run:/run/paas`,
			"-v",
			`${this.git.remote}:${this.git.remote}:ro`,
			"-v",
			"/var/run/docker.sock:/var/run/docker.sock",
			"-v",
			`${fixtures}/test-options.mjs:${tests}/test-options.mjs:ro`,
			"-e",
			`TEST_DOMAIN=${this.domain}`,
			"-e",
			`PAAS_TEST_TAILSCALE_COORDINATOR=${coordinator}`,
			"-e",
			`PAAS_TEST_TAILSCALE_IMAGE=${gateway}`,
			"-e",
			`PAAS_TEST_ENVOY_IMAGE=${envoy}`,
			"--health-cmd",
			`node -e "fetch('http://127.0.0.1:8080/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"`,
			"--health-interval",
			"1s",
			"--health-timeout",
			"3s",
			"--health-retries",
			"30",
		];
		if (!update) {
			controllerArguments.push(
				"-v",
				`${resolve(import.meta.dirname, "../bootstrap.mjs")}:${tests}/bootstrap.mjs:ro`,
			);
		}
		await this.docker([
			...controllerArguments,
			...(update ? [update.previousImageId] : [this.paasImage, "node", "tests/bootstrap.mjs"]),
		]);
		if (mode === "approval") {
			await waitFor("detected pending device approval", async () => {
				const result = await this.docker([
					"exec",
					this.controller,
					"node",
					"-e",
					"fetch('http://127.0.0.1:8080/_paas/bootstrap-status').then(r => r.text()).then(console.log)",
				]);
				return JSON.parse(result).gateway.state === "pending-approval";
			});
			await rm(pending);
		}
		this.relay = await this.tailnet.connect(bridgeGateway, socks, this.developmentRelayPort);
		await waitFor(
			"management through Tailscale",
			async () => (await this.request(this.url("", "/auth/status"))).ok,
		);
		if (development) {
			await atomicWriteFile(
				"/workspace/development.json",
				JSON.stringify({
					directory: this.directory,
					cluster: this.cluster,
					controller: this.controller,
					envoy: this.envoy,
					domain: this.domain,
					url: this.url(""),
					caPath: this.caPath,
					bridgeGateway,
					socks,
					controllerArguments,
				}),
			);
			return;
		}
		await this.prepareAuth(mode === "setup");
		await this.waitReady("public", "v1");
		for (const service of ["private", "second"])
			await waitFor(
				`${service} ready checkpoint`,
				async () => (await this.checkpoint(service))?.phase === "ready",
			);
		return update;
	}

	url(service: string, path = "/", network: "public" | "internal" = "public"): string {
		const name = service ? `${service}.${network}` : "paas.internal";
		return `https://${name}.${this.domain}${path}`;
	}

	private async prepareAuth(setup: boolean): Promise<void> {
		const store = new AuthStore(`${this.directory}/var/platform/auth/auth.sqlite`, this.domain);
		await store.open();
		try {
			this.setupCode = store.issueSetupCode()!.code;
			if (setup) return;
			const checked = store.checkSetupCode(this.setupCode);
			if (checked.state !== "authorized") throw new Error("Failed to initialize fixture account");
			const credential = { id: "fixture", counter: 0, publicKey: Uint8Array.of(1) };
			this.managementToken = store.completeSetup({
				generation: checked.generation,
				username: "Alice",
				email: "alice@example.test",
				userHandle: new Uint8Array(32).fill(1),
				credential,
			})!.token;
			this.publicToken = store.authenticateCredential(credential.id, 0, 0, "public")!.token;
			this.internalToken = store.authenticateCredential(credential.id, 0, 0, "internal")!.token;
		} finally {
			store.close();
		}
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
		const value = await readFile(`${this.directory}/var/services/${service}/state.yaml`);
		return value
			? (parseYaml(value, "test checkpoint") as {
					phase: string;
					activeRevision?: string;
					desiredRevision?: string;
					failures?: number;
				})
			: undefined;
	}

	async waitReady(service: string, version: string, timeoutMs?: number): Promise<void> {
		await waitFor(
			`${service} serving ${version} through trusted HTTPS`,
			async () => {
				const response = await this.request(
					this.url(service, "/version"),
					service === "public" ? "" : this.publicCookie,
				);
				return (
					response.status === 200
					&& (await response.json()).version === version
					&& (await this.checkpoint(service))?.phase === "ready"
				);
			},
			timeoutMs,
		);
	}

	/** Verify the CA and original DNS hostname while connecting to loopback ingress. */
	request(
		url: string,
		cookie = "",
		options: {
			method?: "GET" | "POST" | "DELETE";
			internet?: boolean;
			headers?: Record<string, string>;
			body?: string;
			ca?: string;
			timeoutMs?: number;
		} = {},
	): Promise<Response> {
		return new Promise((resolve, reject) => {
			const target = new URL(url);
			const relay =
				!options.internet && target.hostname.endsWith(`.internal.${this.domain}`) ? this.relay : undefined;
			const address =
				relay?.host ?? (target.hostname === registryHost ? this.registryAddress : undefined) ?? "127.0.0.1";
			const req = httpsRequest(
				url,
				{
					ca: options.ca ?? this.ca,
					// Probe the active listener after xDS changes instead of reusing a connection on a draining listener.
					agent: false,
					method: options.method ?? "GET",
					family: 4,
					port: relay?.port ?? (target.port || 443),
					lookup: (_host, _options, callback) => callback(null, address, 4),
					headers: { host: target.host, cookie, ...options.headers },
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

	async envoyConfigDump(): Promise<string> {
		return this.docker([
			"exec",
			this.controller,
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

	async startBrowser(): Promise<string> {
		if (!this.relay) throw new Error("Missing tailnet relay");
		const browserContainer = `${this.cluster}-browser`;
		const address = (
			await this.docker(["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"])
		).trim();
		const resolverOverrides = `MAP *.internal.${this.domain} ${this.relay.host}:${this.relay.port}`;
		await this.docker([
			"run",
			"-d",
			"--init",
			"--name",
			browserContainer,
			"--label",
			`homelab-paas.cluster=${this.cluster}`,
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
			const logs = await this.docker(["logs", browserContainer!]);
			return logs.match(/ws:\/\/[^\s]+/)?.at(0);
		});
		const port = (await this.docker(["port", browserContainer, "3000/tcp"])).trim().split(":").at(-1);
		const url = new URL(endpoint);
		url.hostname = "127.0.0.1";
		url.port = port!;
		return url.href;
	}

	async close(): Promise<void> {
		// Stop reconciliation before deleting the cluster's containers.
		const failures: unknown[] = [];
		const attempt = async (operation: () => Promise<unknown>) => {
			try {
				await operation();
			} catch (error) {
				failures.push(error);
			}
		};
		await attempt(() => this.tailnet.close());
		const controller = (await this.docker(["ps", "-q", "--filter", `name=^/${this.controller}$`])).trim();
		if (controller) await attempt(() => this.docker(["stop", controller]));
		const containers = (await this.docker(["ps", "-aq", "--filter", `label=homelab-paas.cluster=${this.cluster}`]))
			.trim()
			.split("\n")
			.filter(Boolean);
		if (containers.length) await attempt(() => this.docker(["rm", "-f", ...containers]));
		const networks = (
			await this.docker(["network", "ls", "-q", "--filter", `label=homelab-paas.cluster=${this.cluster}`])
		)
			.trim()
			.split("\n")
			.filter(Boolean);
		if (networks.length) await attempt(() => this.docker(["network", "rm", ...networks]));
		// Image IDs are shared test inputs; keep their bytes available for later tests.
		const hosts = this.originalHosts;
		if (hosts !== undefined) await attempt(() => writeFile("/etc/hosts", hosts));
		if (this.registryTrustCreated) await attempt(() => rm(registryTrust, { recursive: true }));
		if (failures.length) throw new AggregateError(failures, "Test cluster cleanup failed");
	}

	private async prepareUpdate(candidateTarget = "replacement"): Promise<UpdateFixture> {
		// Docker resolves the production-shaped reference entirely within this disposable runner.
		const tlsDirectory = join(this.directory, "registry-tls");
		const tls = await createTls(tlsDirectory, registryHost, true);
		await mkdir("/etc/docker/certs.d", { recursive: true });
		await mkdir(registryTrust);
		this.registryTrustCreated = true;
		await writeFile(join(registryTrust, "ca.crt"), tls.ca);
		this.originalHosts = await readFile("/etc/hosts");
		if (this.originalHosts === undefined) throw new Error("The private Engine's hosts file is missing");

		const registry = `${this.cluster}-registry`;
		await this.docker([
			"run",
			"-d",
			"--name",
			registry,
			"--label",
			`homelab-paas.cluster=${this.cluster}`,
			"-e",
			"REGISTRY_HTTP_ADDR=0.0.0.0:443",
			"-v",
			`${tlsDirectory}:/tls:ro`,
			"-e",
			"REGISTRY_HTTP_TLS_CERTIFICATE=/tls/leaf.pem",
			"-e",
			"REGISTRY_HTTP_TLS_KEY=/tls/leaf.key",
			"registry:2",
		]);
		this.registryAddress = (
			await this.docker(["inspect", "-f", "{{.NetworkSettings.IPAddress}}", registry])
		).trim();
		await writeFile("/etc/hosts", `${this.originalHosts}\n${this.registryAddress} ${registryHost}\n`);
		if (!(await lookup(registryHost, { all: true })).every(({ address }) => address === this.registryAddress))
			throw new Error("The fixture registry must resolve to the private registry container");
		await waitFor(
			"fixture registry",
			async () => (await this.request(`https://${registryHost}/v2/`, "", { ca: tls.ca })).status === 200,
		);

		const base = `${this.cluster}-paas-base:fixture`;
		const previous = `${registryHost}/fixture/${this.cluster}:previous`;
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
		const publish = async (tag: string) => {
			const push = await this.docker(["push", tag]);
			const digest = /digest: (sha256:[a-f0-9]{64})/.exec(push)?.at(1);
			if (!digest) throw new Error("The fixture registry did not report a manifest digest");
			return `${tag.split(":").at(0)}@${digest}`;
		};
		const previousPin = await publish(previous);
		const image = await publish(candidate);
		await this.docker(["image", "rm", replacementImageId]);

		await writeFile(join(this.directory, "etc/update-candidate"), image, { mode: 0o600 });
		await mkdir(join(this.directory, "var/platform/update"), { recursive: true, mode: 0o700 });
		const bootstrapPath = join(this.directory, "var/platform/update/image");
		await writeFile(bootstrapPath, `${previousPin}\n`, { mode: 0o600 });
		return { image, previousPin, previousImageId, replacementImageId, registry, bootstrapPath };
	}
}
