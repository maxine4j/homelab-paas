import { execFile } from "node:child_process";
import { once } from "node:events";
import { isIPv4 } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";
import { chromium, expect as browserExpect } from "@playwright/test";
import { beforeAll, expect, test } from "vitest";
import { WebSocket } from "ws";

import { gatewayImage } from "../../src/tailscale/tailscale-docker.ts";
import { atomicWriteFile, chmod, mkdir, readFile, rename, rm } from "../../src/util/file.ts";
import { sleep } from "../../src/util/sleep.ts";
import { parseYaml, stringifyYaml } from "../../src/util/yaml.ts";
import { ContainerEnvironment } from "../util/container-environment.ts";
import { artifactDirectory } from "../util/git.ts";
import { reservePort } from "../util/ports.ts";
import { startTailnetBrowserRelay } from "../util/tailnet-browser-relay.ts";
import { waitFor } from "../util/wait.ts";

const previousGatewayImage =
	"tailscale/tailscale:v1.94.1@sha256:21df0b5a84efa35c0a507f4dd2340e1b1295683634a28968707354d5bd991d9c";
const exec = promisify(execFile);
let browserImage: string;

beforeAll(async () => {
	if (process.env["PAAS_TEST_TAILSCALE_GATEWAY"] !== "1") return;
	if (process.env["PAAS_PRIVATE_TEST_ENGINE"] !== "1" || process.env["DOCKER_HOST"] || process.env["DOCKER_CONTEXT"])
		throw new Error("Tailscale integration requires the private test Engine");
	browserImage = (
		await new ContainerEnvironment().docker([
			"image",
			"inspect",
			"-f",
			"{{.Id}}",
			process.env["PLAYWRIGHT_IMAGE"] ?? "homelab-paas/playwright:ci",
		])
	).trim();
});

test
	.skipIf(process.env["PAAS_TEST_TAILSCALE_GATEWAY"] !== "1")
	.each([
		"protects management across listener and gateway changes",
		"retains the gateway identity across repairs and requires authenticated recovery after state loss",
	])(
	"%s",
	async (scenario) => {
		if (
			process.env["PAAS_PRIVATE_TEST_ENGINE"] !== "1"
			|| process.env["DOCKER_HOST"]
			|| process.env["DOCKER_CONTEXT"]
		)
			throw new Error("Tailscale integration requires the private test Engine");
		const bridgeGateway = (
			await new ContainerEnvironment().docker([
				"network",
				"inspect",
				"bridge",
				"--format",
				"{{(index .IPAM.Config 0).Gateway}}",
			])
		).trim();
		expect(isIPv4(bridgeGateway)).toBe(true);
		const [coordinatorPort, peerPort] = await Promise.all([reservePort(), reservePort()]);
		const { port } = coordinatorPort;
		const { port: socks } = peerPort;
		let portsHeld = true;
		const releasePorts = async () => {
			if (!portsHeld) return;
			portsHeld = false;
			await Promise.all([coordinatorPort.release(), peerPort.release()]);
		};
		const coordinator = `http://${bridgeGateway}:${port}`;
		const workloadImage = process.env["TEST_SERVICE_IMAGE"] ?? "homelab-paas/test-service:ci";
		const workloadId = (
			await new ContainerEnvironment().docker(["image", "inspect", "-f", "{{.Id}}", workloadImage])
		).trim();
		const browserScenario = scenario === "protects management across listener and gateway changes";
		const env = new ContainerEnvironment(coordinator, workloadId, undefined, browserImage);
		const name = `${env.cluster}-tailscale`;
		const headscale = `${env.cluster}-headscale`;
		const peer = `${env.cluster}-peer`;
		const foreign = `${env.cluster}-foreign`;
		const reservation = `${env.cluster}-address-reservation`;
		const approvalImage = `${env.cluster}-approval:fixture`;
		const imageHolder = `${env.cluster}-approval-image`;
		const directory = await artifactDirectory(`${env.cluster}-coordinator`);
		const docker = (args: string[]) => env.docker(args);
		const hs = (...args: string[]) => docker(["exec", headscale, "headscale", ...args]);
		const ts = (...args: string[]) => docker(["exec", name, "tailscale", ...args]);
		const probeAbort = new AbortController();
		let probeWork: Promise<void> | undefined;
		let failure: Error | undefined;
		const publicFailures: number[] = [];
		let lastStatus: UiTailscaleStatus | undefined;
		const management = "/api/ui/cluster/tailscale";
		const cookie = () => `__Secure-paas_session=${env.session()}`;
		const config = () =>
			atomicWriteFile(`${env.directory}/etc/config.yaml`, stringifyYaml(env.config), { mode: 0o600 });
		const status = async (): Promise<UiTailscaleStatus> => {
			const response = await env.request(env.url("", management), cookie());
			expect(response.status).toBe(200);
			const observed: UiTailscaleStatus = await response.json();
			lastStatus = observed;
			return observed;
		};
		const ready = () =>
			observe(
				"locally ready Tailscale forwarding",
				async () => {
					const observed = await status();
					return observed.state === "enrolled" && observed.forwardingReady && observed;
				},
				95_000,
			);
		const observe = <T>(label: string, action: () => Promise<T | undefined | false>, timeout?: number) => {
			console.info(`[${env.cluster}] Waiting for ${label}`);
			return waitFor(label, action, timeout);
		};
		const identity = async () => {
			const info = JSON.parse(await ts("status", "--json", "--peers=false")) as {
				Self: { ID: string };
				TailscaleIPs: string[];
			};
			return { id: info.Self.ID, addresses: info.TailscaleIPs };
		};
		try {
			const fixtures = resolve(import.meta.dirname, "../fixtures");
			await docker([
				"build",
				"--build-arg",
				`TAILSCALE_IMAGE=${previousGatewayImage}`,
				"-t",
				approvalImage,
				"-f",
				join(fixtures, "tailscale-approval.Dockerfile"),
				fixtures,
			]);
			const olderId = (await docker(["image", "inspect", "-f", "{{.Id}}", approvalImage])).trim();
			env.setTailscaleImage(olderId);
			await docker([
				"run",
				"-d",
				"--name",
				imageHolder,
				"--network",
				"none",
				"--entrypoint",
				"/bin/sleep",
				olderId,
				"900",
			]);
			await env.start();
			await releasePorts();
			await chmod(directory, 0o755);
			await atomicWriteFile(
				`${directory}/config.yaml`,
				stringifyYaml({
					server_url: coordinator,
					listen_addr: `${bridgeGateway}:${port}`,
					noise: { private_key_path: "/var/lib/headscale/noise.key" },
					prefixes: { v4: "100.64.0.0/10", v6: "fd7a:115c:a1e0::/48" },
					database: { type: "sqlite", sqlite: { path: "/var/lib/headscale/db.sqlite" } },
					derp: { paths: ["/etc/headscale/derp.yaml"] },
					disable_check_updates: true,
					dns: { magic_dns: true, override_local_dns: false, base_domain: "tailnet.test" },
					policy: { mode: "file", path: "/etc/headscale/policy.json" },
				}),
				{ mode: 0o644 },
			);
			await atomicWriteFile(
				`${directory}/derp.yaml`,
				stringifyYaml({
					regions: new Map([
						[
							900,
							{
								regionid: 900,
								regioncode: "unused",
								regionname: "Unused fixture relay",
								nodes: [
									{
										name: "unused",
										regionid: 900,
										hostname: "unused.tailnet.test",
										ipv4: "192.0.2.1",
										ipv6: "none",
									},
								],
							},
						],
					]),
				}),
				{ mode: 0o644 },
			);
			await atomicWriteFile(
				`${directory}/policy.json`,
				JSON.stringify({
					acls: [{ action: "accept", src: ["*"], dst: ["*:*"] }],
				}),
				{ mode: 0o644 },
			);
			await docker([
				"run",
				"-d",
				"--name",
				headscale,
				"--network",
				"host",
				"-v",
				`${directory}:/etc/headscale:ro`,
				"headscale/headscale:0.28.0",
				"serve",
			]);
			try {
				await waitFor("Headscale", () => hs("users", "list"), 20_000);
			} catch (cause) {
				const log = await exec("docker", ["logs", "--tail", "30", headscale]).catch(() => undefined);
				throw new Error(`Headscale startup failed\n${log?.stdout ?? ""}\n${log?.stderr ?? ""}`, { cause });
			}
			await hs("users", "create", "probe");
			const key = async (tagged = false) =>
				(await hs("preauthkeys", "create", "--user", "1", ...(tagged ? ["--tags", "tag:gateway"] : []))).trim();
			const initial = await key(true);
			await docker([
				"run",
				"-d",
				"--name",
				peer,
				"--network",
				"host",
				"--cap-drop",
				"ALL",
				"-e",
				`TS_AUTHKEY=${await key()}`,
				"-e",
				"TS_USERSPACE=true",
				"-e",
				`TS_SOCKS5_SERVER=127.0.0.1:${socks}`,
				"-e",
				`TS_EXTRA_ARGS=--login-server=${coordinator} --accept-dns=false`,
				"-e",
				"TS_TAILSCALED_EXTRA_ARGS=--no-logs-no-support",
				gatewayImage,
			]);
			const node = `${env.directory}/var/_paas/tailscale/node`;
			await mkdir(node, { recursive: true, mode: 0o700 });
			const approval = join(node, "fixture-pending-approval");
			await atomicWriteFile(approval, "", { mode: 0o600 });
			env.config.tailscale = { authKey: initial };
			const enrollmentStart = new Date().toISOString();
			if (browserScenario) {
				const postEnrollment = (action: string, body: object) =>
					env.request(env.url("", `${management}/${action}`), cookie(), {
						method: "POST",
						body: JSON.stringify(body),
						headers: {
							"content-type": "application/json",
							"x-paas-config": "1",
							origin: new URL(env.url("")).origin,
						},
					});
				expect((await postEnrollment("enable", { revision: (await status()).revision })).status).toBe(202);
				const waitForKey = () =>
					waitFor("keyless gateway waiting for enrollment", async () => {
						const candidate = await status();
						return candidate.state === "waiting-for-key" && candidate;
					});
				let enrollmentStatus: number;
				const deadline = Date.now() + 30_000;
				do {
					const { revision } = await waitForKey();
					enrollmentStatus = (await postEnrollment("enroll", { revision, authKey: initial })).status;
					if (enrollmentStatus === 409) await sleep(200);
				} while (enrollmentStatus === 409 && Date.now() < deadline);
				expect(enrollmentStatus).toBe(202);
				env.config.tailscale = {};
			} else await config();
			expect((await env.request(env.url("", management))).status).toBe(302);
			await observe(
				"pending device approval",
				async () => {
					return (await status()).state === "pending-approval";
				},
				95_000,
			);
			expect(lastStatus?.forwardingReady).toBe(false);
			expect(
				(
					await env.request(env.url("", `${management}/re-enroll`), cookie(), {
						method: "POST",
						body: JSON.stringify({ revision: lastStatus?.revision, authKey: "fixture-pending-sentinel" }),
						headers: {
							"content-type": "application/json",
							"x-paas-config": "1",
							origin: new URL(env.url("")).origin,
						},
					})
				).status,
			).toBe(409);
			const pending = await identity();
			await rm(approval);
			await ready();
			const original = await identity();
			expect(original).toEqual(pending);
			const v4 = original.addresses.find(isIPv4)!;
			expect(v4).toBeTruthy();
			// The disposable runner shares the Engine host namespace with the peer's SOCKS listener.
			const peerRequest = async (
				authority: string,
				path: string,
				ca = "",
				headers: Record<string, string> = {},
				method = "GET",
				responseHeader = "",
				port = 443,
			) =>
				(
					await exec(
						"python3",
						[
							"-c",
							`
import contextlib, http.client, json, socket, ssl, sys
authority, path, ca, headers, method, response_header, port = sys.argv[3:]
port = int(port)
with socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=4) as sock:
    stream = sock.makefile("rb")
    sock.sendall(bytes.fromhex("050100"))
    assert stream.read(2) == bytes.fromhex("0500")
    sock.sendall(bytes.fromhex("05010001") + socket.inet_aton(sys.argv[2]) + port.to_bytes(2, "big"))
    header = stream.read(4)
    assert header[:2] == bytes.fromhex("0500")
    size = {1: 4, 4: 16}.get(header[3])
    stream.read((size if size is not None else stream.read(1)[0]) + 2)
    stream.close()
    context = ssl.create_default_context(cafile=ca) if ca else ssl._create_unverified_context()
    with (context.wrap_socket(sock, server_hostname=authority.split(":")[0]) if port == 443 else contextlib.nullcontext(sock)) as connection:
        headers = {"connection": "close", **json.loads(headers)}
        extra = "".join(f"{key}: {value}\\r\\n" for key, value in headers.items())
        connection.sendall(f"{method} {path} HTTP/1.1\\r\\nHost: {authority}\\r\\n{extra}\\r\\n".encode())
        response = http.client.HTTPResponse(connection)
        response.begin()
        body = (response.getheader(response_header) or "") if response_header else (
            "" if response.status == 101 else response.read().decode()
        )
        print(body + str(response.status), end="")

`,
							String(socks),
							v4,
							authority,
							path,
							ca,
							JSON.stringify(headers),
							method,
							responseHeader,
							String(port),
						],
						{ timeout: 5000 },
					)
				).stdout.trim();
			const peerProbe = () => peerRequest("envoy-target:18443", "/_paas/tailscale-ready");
			await observe("peer reaches HTTPS health responder", async () => (await peerProbe()) === "204");
			expect(await peerRequest("envoy-target:18080", "/_paas/tailscale-ready", "", {}, "GET", "", 80)).toBe(
				"204",
			);
			const originalWorkloads = await env.workloadIds("second");
			const descriptor = parseYaml(await env.descriptor("second", "v1"), "mixed gateway fixture") as {
				resources: Record<string, unknown>;
			};
			descriptor.resources["site"] = {
				type: "static",
				primary: true,
				path: "second-site",
				ingress: { network: "tailscale", auth: false },
			};
			const revision = await env.git.commit({
				"second.sd.yaml": stringifyYaml(descriptor),
				"second-site/index.html": "tailnet fixture",
			});
			const tailRequest = (target: string) =>
				peerRequest(`${target}.${env.config.ingress.baseDomain}`, "/", env.caPath);
			await waitFor(
				"tailnet static primary and internet web sibling ready",
				async () =>
					(await env.checkpoint("second"))?.activeRevision === revision
					&& (await tailRequest("second")) === "tailnet fixture200",
				120_000,
			);
			expect(await tailRequest("site.second")).toBe("tailnet fixture200");
			expect(await tailRequest("app.second")).toMatch(/404$/);
			const http = (target: string, path: string) =>
				peerRequest(`${target}.${env.config.ingress.baseDomain}`, path, "", {}, "GET", "location", 80);
			for (const target of ["second", "site.second"]) {
				const response = await http(target, "/docs/?q=1");
				expect(response.slice(-3)).toBe("301");
				expect(response.slice(0, -3)).toBe(`https://${target}.${env.config.ingress.baseDomain}/docs/?q=1`);
			}
			expect(await http("app.second", "/")).toBe("404");
			for (const host of ["second", "site.second"])
				expect((await env.request(env.url(host), cookie())).status).toBe(404);
			expect((await env.request(env.url("app.second", "/version"), cookie())).status).toBe(200);
			expect(await env.workloadIds("second")).toEqual(originalWorkloads);
			if (scenario === "protects management across listener and gateway changes") {
				const base = env.config.ingress.baseDomain;
				const publicAuthority = new URL(env.url("")).host;
				const tailAuthority = base;
				await env.compose([
					"exec",
					"-T",
					"paas",
					"node",
					"-e",
					`
	const headers = { host: process.argv[1], cookie: process.argv[2], "x-paas-network": "tailscale" };
	const base = "http://127.0.0.1:8080";
	Promise.all(["/health", "/", "/api/ui/services", "/auth/login"].map((path) =>
		fetch(base + path, { headers }).then((response) => response.status)
	)).then((statuses) => process.exit(statuses.join(",") === "200,404,404,404" ? 0 : 1));
	`,
					publicAuthority,
					cookie(),
				]);
				const tailManagement = (path: string, headers = {}) =>
					peerRequest(tailAuthority, path, env.caPath, { cookie: cookie(), ...headers });
				const liveHeaders = {
					connection: "Upgrade",
					upgrade: "websocket",
					"sec-websocket-version": "13",
					"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
					origin: `https://${tailAuthority}`,
				};
				for (const path of ["/", management, "/api/ui/auth/passkeys", "/api/ui/live", "/assets/missing.js"]) {
					expect(await tailManagement(path)).toMatch(/404$/);
				}
				expect(await tailManagement("/api/ui/live", liveHeaders)).toMatch(/404$/);
				const socket = new WebSocket(env.url("", "/api/ui/live").replace(/^https:/, "wss:"), {
					ca: env.ca,
					handshakeTimeout: 10_000,
					family: 4,
					lookup: (_host, _options, callback) => callback(null, "127.0.0.1", 4),
					headers: { cookie: cookie(), origin: new URL(env.url("")).origin },
				});
				try {
					await once(socket, "open");
					const first = once(socket, "message");
					socket.send(JSON.stringify({ type: "subscribe", id: "services", target: { kind: "services" } }));
					await first;
					const probeRelay = await startTailnetBrowserRelay(bridgeGateway, socks, v4);
					const canonicalRelay = await startTailnetBrowserRelay(bridgeGateway, socks, v4);
					try {
						const browser = await chromium.connect(
							await env.startBrowser(
								`MAP paas-tailnet-probe.${base}:443 ${probeRelay.address}, MAP ${base}:443 ${canonicalRelay.address}`,
							),
						);
						try {
							const context = await browser.newContext();
							await context.addCookies([
								{
									name: "__Secure-paas_session",
									value: env.session(),
									domain: `.${base}`,
									path: "/",
									secure: true,
									httpOnly: true,
									sameSite: "Lax",
								},
							]);
							const page = await context.newPage();
							await page.goto(env.url("", "/#/cluster"));
							const testAccess = page.getByRole("button", { name: "Test browser access" });
							const apply = page.getByRole("button", { name: "Apply", exact: true });
							await testAccess.click();
							await browserExpect(page.getByText(/^Browser probe failed/)).toBeVisible();
							await browserExpect(apply).toBeDisabled();
							expect((await status()).management?.requested).toBe("internet");
							probeRelay.enable();
							await testAccess.click();
							await browserExpect(apply).toBeEnabled({ timeout: 15_000 });
							await apply.click();
							await browserExpect(page.getByText(/^Switch accepted/)).toBeVisible({ timeout: 15_000 });
							const target = await page
								.getByRole("link", { name: /to verify management access/ })
								.getAttribute("href");
							expect(target).toBe(`https://${tailAuthority}/?verify-management=tailscale#/cluster`);
							const reopened = await context.newPage();
							await expect(reopened.goto(target!)).rejects.toThrow();
							await browserExpect(page.getByText("Confirmed", { exact: true })).toHaveCount(0);
							await waitFor(
								"live cutover accepts authenticated tailnet requests",
								async () => (await tailManagement(management)).endsWith("200"),
								120_000,
							);
							canonicalRelay.enable();
							await reopened.goto(target!);
							await browserExpect(reopened.getByText("Confirmed", { exact: true })).toBeVisible();
							expect((await env.request(env.url("", management), cookie())).status).toBe(404);
						} finally {
							await browser.close();
						}
					} finally {
						await Promise.all([probeRelay.close(), canonicalRelay.close()]);
					}
					await observe(
						"source WebSocket closes after apply",
						async () => socket.readyState === WebSocket.CLOSED,
					);
					env.config.ingress.management = { network: "tailscale" };
					expect(
						parseYaml((await readFile(`${env.directory}/etc/config.yaml`))!, "saved live cutover"),
					).toMatchObject({ ingress: { management: { network: "tailscale" } } });
					await env.compose(["restart", "paas"]);
				} finally {
					socket.terminate();
				}
				await waitFor(
					"tailnet management after restart",
					async () => (await tailManagement(management)).endsWith("200"),
					120_000,
				);
				expect(await tailManagement("/")).toContain("Homelab PaaS");
				expect(await tailManagement("/api/ui/auth/passkeys")).toMatch(/200$/);
				expect(await tailManagement("/api/ui/live", liveHeaders)).toBe("101");
				expect(
					await tailManagement("/api/ui/live", {
						...liveHeaders,
						origin: new URL(env.url("")).origin,
					}),
				).toMatch(/403$/);
				for (const path of [
					"/api/ui/cluster/config",
					"/api/ui/services/private/secrets",
					"/api/ui/auth/passkeys/options",
				]) {
					const denied = await env.request(env.url("", path), cookie(), {
						method: "POST",
						headers: {
							host: tailAuthority,
							origin: `https://${tailAuthority}`,
							"content-type": "application/json",
							"x-paas-config": "1",
						},
						body: "{}",
					});
					expect(denied.status).toBe(404);
					expect(denied.headers.get("location")).toBeNull();
				}
				for (const path of ["/", management, "/assets/missing.js", "/api/ui/live", "/api/ui/auth/passkeys"]) {
					for (const host of [publicAuthority, tailAuthority]) {
						const denied = await env.request(env.url("", path), cookie(), {
							headers: { host, "x-forwarded-host": tailAuthority, "x-forwarded-proto": "https" },
						});
						expect(denied.status).toBe(404);
						expect(denied.headers.get("location")).toBeNull();
					}
				}
				const chooser = `/auth/login?redirect_uri=${encodeURIComponent(`https://${tailAuthority}/?return=1`)}`;
				expect((await env.request(env.url("auth", chooser))).status).toBe(200);
				expect(await peerRequest(`auth.${base}`, chooser, env.caPath)).toMatch(/404$/);
				const login = await env.request(env.url("auth", chooser.replace("/auth/login", "/oauth/github/login")));
				expect(login.status).toBe(302);
				const authorize = new URL(login.headers.get("location")!);
				expect(authorize.searchParams.get("redirect_uri")).toBe(env.url("auth", "/auth/callback"));
				const result = await fetch(new URL(`${authorize.pathname}${authorize.search}`, env.github.server.url), {
					redirect: "manual",
				});
				const callback = await env.request(
					result.headers.get("location")!,
					login.headers.get("set-cookie")!.split(";")[0],
				);
				expect(callback.status).toBe(302);
				expect(callback.headers.get("location")).toBe(`https://${tailAuthority}/?return=1`);
				expect(
					(
						await tailManagement(management, {
							cookie: callback.headers.getSetCookie().at(-1)!.split(";")[0],
						})
					).endsWith("200"),
				).toBe(true);
				const noLogin = async (id: string) =>
					(await env.descriptor(id, "v1")).replace("auth: true", "auth: false");
				await env.git.commit({
					"private.sd.yaml": await noLogin("private"),
					"second.sd.yaml": stringifyYaml(descriptor).replace("auth: true", "auth: false"),
				});
				await waitFor(
					"auth moves to the tailnet with only unauthenticated public workloads",
					async () => (await peerRequest(`auth.${base}`, chooser, env.caPath)).endsWith("200"),
					120_000,
				);
				expect((await env.request(env.url("auth", chooser))).status).toBe(404);
				const tailLogin = await peerRequest(
					`auth.${base}`,
					chooser.replace("/auth/login", "/oauth/github/login"),
					env.caPath,
					{},
					"GET",
					"location",
				);
				expect(tailLogin).toMatch(/302$/);
				expect(new URL(tailLogin.slice(0, -3)).searchParams.get("redirect_uri")).toBe(
					`https://auth.${base}/auth/callback`,
				);
				expect(await peerRequest(`auth.${base}`, management, env.caPath, { cookie: cookie() })).toMatch(/404$/);
				await docker(["stop", name]);
				expect((await env.request(env.url("", management), cookie())).status).toBe(404);
				await waitFor(
					"tailnet management unavailable during gateway loss",
					async () => !(await tailManagement(management).catch(() => "")).endsWith("200"),
				);
				await waitFor(
					"tailnet management recovers after gateway repair",
					async () => (await tailManagement(management)).endsWith("200"),
					120_000,
				);
				await env.compose(["restart", "envoy"]);
				await waitFor(
					"live upgrades reach the selected management origin after Envoy restart",
					async () => (await tailManagement("/api/ui/live", liveHeaders)) === "101",
					120_000,
				);
				env.config.ingress.management = { network: "internet" };
				await config();
				await env.compose(["restart", "paas"]);
				await waitFor(
					"host-local Internet recovery",
					async () => {
						const response = await env.request(env.url("", management), cookie());
						return (
							response.status === 200
							&& (await response.json()).management?.active?.network === "internet"
						);
					},
					120_000,
				);
				return;
			}
			for (const action of ["pause", "resume"]) {
				const response = await env.request(env.url("", `/api/ui/services/second/${action}`), cookie(), {
					method: "POST",
					timeoutMs: 50_000,
					headers: { "x-paas-lifecycle": "1", origin: new URL(env.url("")).origin },
				});
				expect(response.status).toBe(204);
				await waitFor(`tailnet static after ${action}`, async () =>
					(await tailRequest("second")).endsWith(action === "pause" ? "404" : "200"),
				);
			}
			const envoyId = (await env.compose(["ps", "-q", "envoy"])).trim();
			const address = (
				await docker([
					"inspect",
					"-f",
					`{{(index .NetworkSettings.Networks "${name}-link").IPAddress}}`,
					envoyId,
				])
			).trim();
			expect(isIPv4(address)).toBe(true);
			const denyProbe = `
const socket = require("node:net").connect(Number(process.argv[2]), process.argv[1]);
socket.once("connect", () => process.exit(1));
socket.once("error", () => process.exit(0));
socket.setTimeout(2000, () => process.exit(0));
`;
			const workload = (await env.workloadIds("public")).at(0)!;
			for (const port of ["18080", "18443"]) {
				await exec(process.execPath, ["-e", denyProbe, address, port]);
				await env.compose(["exec", "-T", "paas", "node", "-e", denyProbe, address, port]);
				await docker(["exec", workload, "node", "-e", denyProbe, address, port]);
			}
			const inspect = async () => docker(["inspect", name]);
			expect((await inspect()).includes(initial)).toBe(false);
			expect((await readFile(`${env.directory}/etc/config.yaml`))?.includes(initial)).toBe(false);
			for (const entry of ["enrollment.json", "forward/serve.json", "node/tailscaled.state"]) {
				const contents = await readFile(`${env.directory}/var/_paas/tailscale/${entry}`);
				expect(contents !== undefined && !contents.includes(initial)).toBe(true);
			}
			await docker(["exec", name, "test", "!", "-e", "/run/paas-enroll/key"]);
			console.info(`[${env.cluster}] Checking enrollment redaction in Docker events`);
			const events = await docker([
				"events",
				"--since",
				enrollmentStart,
				"--until",
				new Date().toISOString(),
				"--filter",
				`container=${name}`,
				"--format",
				"{{json .}}",
			]);
			expect(events.includes(initial)).toBe(false);
			expect(JSON.stringify(await status()).includes(initial)).toBe(false);
			await env.compose(["restart", "paas"]);
			await ready();
			expect(await identity()).toEqual(original);
			await docker(["restart", name]);
			await waitFor("gateway daemon restarts with the registered identity", async () => {
				const observed = await identity();
				return observed.id === original.id && observed.addresses.join() === original.addresses.join();
			});
			const override = `${env.directory}/override.yaml`;
			const oldOverride = (await readFile(override))!;
			await atomicWriteFile(override, oldOverride.replace(olderId, gatewayImage), { mode: 0o600 });
			await env.compose(["up", "-d", "--no-deps", "--force-recreate", "paas"]);
			await observe(
				"gateway image upgraded",
				async () =>
					(await docker(["inspect", "-f", "{{.Image}}", name])).trim()
					=== (await docker(["image", "inspect", "-f", "{{.Id}}", gatewayImage])).trim(),
			);
			await ready();
			expect(await identity()).toEqual(original);
			await env.compose(["restart", "envoy"]);
			await waitFor("restarted Envoy reachable from peer", async () => (await peerProbe()) === "204");
			const link = `${name}-link`;
			let replacementAddress: string;
			await env.compose(["pause", "paas"]);
			try {
				await env.compose(["up", "-d", "--no-deps", "--force-recreate", "envoy"]);
				const replacement = (await env.compose(["ps", "-q", "envoy"])).trim();
				await docker([
					"run",
					"-d",
					"--name",
					reservation,
					"--network",
					link,
					"--entrypoint",
					"/bin/sleep",
					workloadId,
					"60",
				]);
				await docker(["network", "connect", "--alias", "envoy-target", link, replacement]);
				replacementAddress = (
					await docker([
						"inspect",
						"-f",
						`{{(index .NetworkSettings.Networks "${link}").IPAddress}}`,
						replacement,
					])
				).trim();
				expect(replacementAddress).not.toBe(address);
				await docker(["rm", "-f", reservation]);
			} finally {
				await env.compose(["unpause", "paas"]);
			}
			await observe("replacement Envoy reachable from peer", async () => (await peerProbe()) === "204");
			expect(await env.envoyConfigDump()).toContain(replacementAddress);
			expect(await identity()).toEqual(original);
			await env.waitReady("public", "v1");

			probeWork = (async () => {
				while (!probeAbort.signal.aborted) {
					const observed = await env.request(env.url("public", "/version")).then(
						(r) => r.status,
						() => 0,
					);
					if (observed !== 200) publicFailures.push(observed);
					await sleep(250, probeAbort.signal).catch(() => {});
				}
			})();
			await docker([
				"run",
				"-d",
				"--name",
				foreign,
				"--network",
				`${name}-link`,
				"--entrypoint",
				"/bin/sleep",
				workloadId,
				"600",
			]);
			await observe(
				"foreign attachment withdraws forwarding",
				async () => (await status()).reason === "unexpected-attachment",
			);
			expect((await docker(["inspect", "-f", "{{.State.Running}}", foreign])).trim()).toBe("true");
			await expect(inspect()).rejects.toThrow();
			await docker(["rm", "-f", foreign]);
			await ready();
			expect(await identity()).toEqual(original);
			await ts("serve", "--bg", "--tcp=9443", "tcp://envoy-target:18443");
			await waitFor(
				"extra Serve mapping removed",
				async () => !(await ts("serve", "status", "--json")).includes("9443"),
			);
			const previousId = (await docker(["inspect", "-f", "{{.Id}}", name])).trim();
			await docker(["rm", "-f", name]);
			await waitFor("replacement gateway restores the registered identity", async () => {
				const id = (await docker(["inspect", "-f", "{{.Id}}", name])).trim();
				if (id === previousId) return false;
				const observed = await identity();
				return observed.id === original.id && observed.addresses.join() === original.addresses.join();
			});
			await ready();
			expect(await identity()).toEqual(original);
			await docker(["stop", headscale]);
			await observe("coordinator outage", async () => (await status()).state === "outage", 100_000);
			await docker(["start", headscale]);
			await ready();
			expect(await identity()).toEqual(original);
			const origin = new URL(env.url("")).origin;
			const request = async (authKey: string, source: string, token: string) =>
				env.request(env.url("", `${management}/re-enroll`), token, {
					method: "POST",
					body: JSON.stringify({ revision: (await status()).revision, authKey }),
					headers: { "content-type": "application/json", "x-paas-config": "1", origin: source },
				});
			expect(original.id).toMatch(/^\d+$/);
			await hs("nodes", "expire", "--identifier", original.id);
			await waitFor(
				"confirmed rejection requires recovery",
				async () => (await status()).reason === "identity-rejected",
				95_000,
			);
			// Headscale keeps the administrator-set expiry even when it accepts a new auth key.
			// Lift that restriction here. The state-loss case below exercises fresh-key recovery.
			await hs(
				"nodes",
				"expire",
				"--identifier",
				original.id,
				"--expiry",
				new Date(Date.now() + 3600_000).toISOString(),
			);
			await ready();
			expect(await identity()).toEqual(original);

			delete env.config.tailscale;
			await config();
			await waitFor("gateway disabled", async () => (await status()).state === "disabled", 95_000);
			expect((await env.request(env.url("second"), cookie())).status).toBe(404);
			await expect(tailRequest("second")).rejects.toThrow();
			await expect(inspect()).rejects.toThrow();
			env.config.tailscale = {};
			await config();
			await ready();
			expect(await identity()).toEqual(original);
			await observe(
				"tailnet static restored after gateway recovery",
				async () => (await tailRequest("second")) === "tailnet fixture200",
			);
			const state = `${env.directory}/var/_paas/tailscale/node`;
			await rename(state, `${state}-fixture-backup`);
			await observe(
				"missing identity requires recovery",
				async () => (await status()).reason === "identity-lost",
			);
			const fresh = await key(true);
			expect((await request(fresh, origin, "")).status).toBe(302);
			expect((await request(fresh, "https://other.test", cookie())).status).toBe(403);
			const admitted = await Promise.all([request(fresh, origin, cookie()), request(fresh, origin, cookie())]);
			expect(admitted.map((response) => response.status).sort()).toEqual([202, 409]);
			await ready();
			expect(await identity()).not.toEqual(original);
			expect((await inspect()).includes(fresh)).toBe(false);
			expect(publicFailures).toEqual([]);
		} catch (cause) {
			const platform = await env.compose(["logs", "--tail", "20", "paas", "envoy"]).catch(() => "");
			const gateway = await docker([
				"inspect",
				"-f",
				"{{.State.Status}} {{.State.ExitCode}} {{json .NetworkSettings.Networks}}",
				name,
			]).catch(() => "Gateway container absent");
			const daemon = await ts("status", "--json", "--peers=false")
				.then((value) => {
					const { BackendState, HaveNodeKey, Self } = JSON.parse(value);
					return JSON.stringify({ BackendState, HaveNodeKey, online: Self?.Online });
				})
				.catch(() => "Daemon status unavailable");
			const files = await env
				.compose([
					"exec",
					"-T",
					"paas",
					"ls",
					"-ld",
					"/var/homelab-paas",
					"/var/homelab-paas/_paas",
					"/var/homelab-paas/_paas/tailscale",
					"/var/homelab-paas/_paas/tailscale/node",
				])
				.catch(() => "");
			failure = new Error(
				`Tailscale fixture failed (last observed status: ${JSON.stringify(lastStatus)})\n${gateway}\n${daemon}\n${files}\n${platform}`,
				{
					cause,
				},
			);
		} finally {
			await releasePorts();
			probeAbort.abort();
			await probeWork;
			await docker(["rm", "-f", "-v", peer, headscale, imageHolder, foreign, reservation]).catch(() => {});
			await env
				.close()
				.then(() => rm(directory, { recursive: true, force: true }))
				.catch((cause) => {
					if (!failure) throw new Error("Tailscale fixture cleanup failed", { cause });
				});
		}
		if (failure) throw failure;
	},
	// The lifecycle case crosses several one-minute configuration reloads and gateway health intervals.
	1_080_000,
);
