import { isIPv4 } from "node:net";

import { atomicWriteFile, mkdir } from "../../src/util/file.ts";
import { stringifyYaml } from "../../src/util/yaml.ts";
import { ingressPorts } from "./ports.ts";
import { startTailnetBrowserRelay } from "./tailnet-browser-relay.ts";
import { createTls } from "./tls.ts";
import { waitFor } from "./wait.ts";

/** A real userspace peer in the disposable Engine. Browser traffic stays encrypted through SOCKS. */
export class TestTailnet {
	private relay?: Awaited<ReturnType<typeof startTailnetBrowserRelay>>;

	constructor(
		private readonly cluster: string,
		private readonly docker: (args: string[]) => Promise<string>,
		private readonly gatewayImage: string,
	) {}

	async start(directory: string) {
		const bridgeGateway = (
			await this.docker(["network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}"])
		).trim();
		if (!isIPv4(bridgeGateway)) throw new Error("Expected a Docker bridge gateway");
		const [port, socks] = await ingressPorts();
		const coordinator = `https://${bridgeGateway}:${port}`;
		const headscale = `${this.cluster}-headscale`;
		const peer = `${this.cluster}-peer`;
		const hs = (...args: string[]) => this.docker(["exec", headscale, "headscale", ...args]);
		await mkdir(directory, { recursive: true, mode: 0o755 });
		const tls = await createTls(`${directory}/tls`, bridgeGateway, true);
		await atomicWriteFile(
			`${directory}/config.yaml`,
			stringifyYaml({
				server_url: coordinator,
				listen_addr: `${bridgeGateway}:${port}`,
				noise: { private_key_path: "/var/lib/headscale/noise.key" },
				prefixes: { v4: "100.64.0.0/10", v6: "fd7a:115c:a1e0::/48" },
				database: { type: "sqlite", sqlite: { path: "/var/lib/headscale/db.sqlite" } },
				tls_cert_path: "/etc/headscale/tls/leaf.pem",
				tls_key_path: "/etc/headscale/tls/leaf.key",
				derp: {
					server: {
						enabled: true,
						region_id: 900,
						region_code: "fixture",
						region_name: "Fixture relay",
						stun_listen_addr: `${bridgeGateway}:${port}`,
						private_key_path: "/var/lib/headscale/derp.key",
						automatically_add_embedded_derp_region: true,
						ipv4: bridgeGateway,
					},
				},
				disable_check_updates: true,
				dns: { magic_dns: true, override_local_dns: false, base_domain: "tailnet.test" },
				policy: { mode: "file", path: "/etc/headscale/policy.json" },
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
		await this.docker([
			"run",
			"-d",
			"--name",
			headscale,
			"--label",
			`homelab-paas.cluster=${this.cluster}`,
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
			const log = await this.docker(["logs", "--tail", "30", headscale]).catch(() => "");
			throw new Error(`Headscale startup failed\n${log}`, { cause });
		}
		await hs("users", "create", "probe");
		const key = async (tagged = false) =>
			(await hs("preauthkeys", "create", "--user", "1", ...(tagged ? ["--tags", "tag:gateway"] : []))).trim();
		const initial = await key();
		await this.docker([
			"run",
			"-d",
			"--name",
			peer,
			"--label",
			`homelab-paas.cluster=${this.cluster}`,
			"--network",
			"host",
			"--cap-drop",
			"ALL",
			"-v",
			`${tls.caPath}:/fixture-ca.pem:ro`,
			"-e",
			"SSL_CERT_FILE=/fixture-ca.pem",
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
			this.gatewayImage,
		]);
		return { coordinator, bridgeGateway, socks, key: initial, ca: tls.ca };
	}

	async connect(bridge: string, socks: number, developmentPort?: number) {
		const address = await waitFor("Tailscale node address", async () => {
			const ip = (await this.docker(["exec", `${this.cluster}-tailscale`, "tailscale", "ip", "-4"])).trim();
			return isIPv4(ip) && ip;
		});
		this.relay = await startTailnetBrowserRelay(
			developmentPort ? "0.0.0.0" : bridge,
			socks,
			address,
			developmentPort,
		);
		this.relay.enable();
		const target = new URL(`https://${this.relay.address}`);
		return { host: bridge, port: Number(target.port) };
	}

	async close(): Promise<void> {
		await this.relay?.close();
	}
}
