import { execFile } from "node:child_process";
import { isIPv4 } from "node:net";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import type { UiTailscaleStatus } from "@homelab-paas/shared-contracts";
import { expect, test } from "vitest";

import { gatewayImage } from "../../src/tailscale/tailscale-docker.ts";
import { atomicWriteFile, chmod, mkdir, readFile, rename, rm } from "../../src/util/file.ts";
import { sleep } from "../../src/util/sleep.ts";
import { parseYaml, stringifyYaml } from "../../src/util/yaml.ts";
import { ContainerEnvironment } from "../util/container-environment.ts";
import { artifactDirectory } from "../util/git.ts";
import { ingressPorts } from "../util/ports.ts";
import { waitFor } from "../util/wait.ts";

const previousGatewayImage =
	"tailscale/tailscale:v1.94.1@sha256:21df0b5a84efa35c0a507f4dd2340e1b1295683634a28968707354d5bd991d9c";
const exec = promisify(execFile);

test.skipIf(process.env["PAAS_TEST_TAILSCALE_GATEWAY"] !== "1")(
	"retains the gateway identity across repairs and requires authenticated recovery after state loss",
	async () => {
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
		const [port, socks] = await ingressPorts();
		const coordinator = `http://${bridgeGateway}:${port}`;
		const workloadImage = process.env["TEST_SERVICE_IMAGE"] ?? "homelab-paas/test-service:ci";
		const workloadId = (
			await new ContainerEnvironment().docker(["image", "inspect", "-f", "{{.Id}}", workloadImage])
		).trim();
		const env = new ContainerEnvironment(coordinator, workloadId);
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
			return response.json();
		};
		const ready = () =>
			waitFor(
				"locally ready Tailscale forwarding",
				async () => {
					lastStatus = await status();
					return lastStatus.state === "enrolled" && lastStatus.forwardingReady && lastStatus;
				},
				95_000,
			);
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
			await config();
			expect((await env.request(env.url("", management))).status).toBe(302);
			await waitFor(
				"pending device approval",
				async () => {
					lastStatus = await status();
					return lastStatus.state === "pending-approval";
				},
				95_000,
			);
			expect(lastStatus?.forwardingReady).toBe(false);
			expect(
				(
					await env.request(env.url("", `${management}/re-enroll`), cookie(), {
						method: "POST",
						body: JSON.stringify({ authKey: "fixture-pending-sentinel" }),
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
			const peerRequest = async (authority: string, path: string, ca = "") =>
				(
					await exec(
						"python3",
						[
							"-c",
							`
import http.client, socket, ssl, sys
with socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=4) as sock:
    stream = sock.makefile("rb")
    sock.sendall(bytes.fromhex("050100"))
    assert stream.read(2) == bytes.fromhex("0500")
    sock.sendall(bytes.fromhex("05010001") + socket.inet_aton(sys.argv[2]) + (8443).to_bytes(2, "big"))
    header = stream.read(4)
    assert header[:2] == bytes.fromhex("0500")
    size = {1: 4, 4: 16}.get(header[3])
    stream.read((size if size is not None else stream.read(1)[0]) + 2)
    stream.close()
    authority, path, ca = sys.argv[3:]
    context = ssl.create_default_context(cafile=ca) if ca else ssl._create_unverified_context()
    with context.wrap_socket(sock, server_hostname=authority.split(":")[0]) as secure:
        secure.sendall(f"GET {path} HTTP/1.1\\r\\nHost: {authority}\\r\\nConnection: close\\r\\n\\r\\n".encode())
        response = http.client.HTTPResponse(secure)
        response.begin()
        print(response.read().decode() + str(response.status), end="")

`,
							String(socks),
							v4,
							authority,
							path,
							ca,
						],
						{ timeout: 5000 },
					)
				).stdout.trim();
			const peerProbe = () => peerRequest("envoy-target:18443", "/_paas/tailscale-ready");
			await waitFor("peer reaches health responder", async () => (await peerProbe()) === "204");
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
				peerRequest(`${target}.${env.config.ingress.baseDomain}:8443`, "/", env.caPath);
			await waitFor(
				"tailnet static primary and internet web sibling ready",
				async () =>
					(await env.checkpoint("second"))?.activeRevision === revision
					&& (await tailRequest("second")) === "tailnet fixture200",
				120_000,
			);
			expect(await tailRequest("site.second")).toBe("tailnet fixture200");
			expect(await tailRequest("app.second")).toMatch(/404$/);
			for (const host of ["second", "site.second"])
				expect((await env.request(env.url(host), cookie())).status).toBe(404);
			expect((await env.request(env.url("app.second", "/version"), cookie())).status).toBe(200);
			expect(await env.workloadIds("second")).toEqual(originalWorkloads);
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
const socket = require("node:net").connect(18443, process.argv[1]);
socket.once("connect", () => process.exit(1));
socket.once("error", () => process.exit(0));
socket.setTimeout(2000, () => process.exit(0));
`;
			await exec(process.execPath, ["-e", denyProbe, address]);
			await env.compose(["exec", "-T", "paas", "node", "-e", denyProbe, address]);
			const workload = (await env.workloadIds("public")).at(0)!;
			await docker(["exec", workload, "node", "-e", denyProbe, address]);
			const inspect = async () => docker(["inspect", name]);
			expect((await inspect()).includes(initial)).toBe(false);
			expect((await readFile(`${env.directory}/etc/config.yaml`))?.includes(initial)).toBe(false);
			for (const entry of ["enrollment.json", "forward/serve.json", "node/tailscaled.state"]) {
				const contents = await readFile(`${env.directory}/var/_paas/tailscale/${entry}`);
				expect(contents !== undefined && !contents.includes(initial)).toBe(true);
			}
			await docker(["exec", name, "test", "!", "-e", "/run/paas-enroll/key"]);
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
			await waitFor(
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
			await waitFor("replacement Envoy reachable from peer", async () => (await peerProbe()) === "204");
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
			await waitFor(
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
			await waitFor("coordinator outage", async () => (await status()).state === "outage", 100_000);
			await docker(["start", headscale]);
			await ready();
			expect(await identity()).toEqual(original);
			const origin = new URL(env.url("")).origin;
			const request = (authKey: string, source: string, token: string) =>
				env.request(env.url("", `${management}/re-enroll`), token, {
					method: "POST",
					body: JSON.stringify({ authKey }),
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
			await waitFor(
				"tailnet static restored after gateway recovery",
				async () => (await tailRequest("second")) === "tailnet fixture200",
			);
			const state = `${env.directory}/var/_paas/tailscale/node`;
			await rename(state, `${state}-fixture-backup`);
			await waitFor(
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
			probeAbort.abort();
			await probeWork;
			await docker(["rm", "-f", "-v", peer, headscale, imageHolder, foreign, reservation]).catch(() => {});
			try {
				await env.close();
				await rm(directory, { recursive: true, force: true });
			} catch (cause) {
				failure ??= new Error("Tailscale fixture cleanup failed", { cause });
			}
		}
		if (failure) throw failure;
	},
	600_000,
);
