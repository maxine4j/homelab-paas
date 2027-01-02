import { isIP } from "node:net";
import { join } from "node:path";

import { z } from "zod";

import type { IDockerClient } from "../docker/docker-client.ts";
import type { IHostPathBatchResolver } from "../docker/docker-host-path-resolver.ts";
import type { DockerContainerDetails, DockerNetwork, Labels } from "../docker/types.ts";
import { forwardingConfig } from "./tailscale-storage.ts";
import type { DaemonStatus, GatewayEndpoint } from "./types.ts";

export const gatewayImage =
	"tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4";
const clusterLabel = "homelab-paas.cluster";
const roleLabel = "homelab-paas.role";
const isolated = "com.docker.network.bridge.gateway_mode_ipv4";
const statusSchema = z.object({
	BackendState: z.string(),
	AuthURL: z.string(),
	HaveNodeKey: z.boolean().default(false),
	TailscaleIPs: z.array(z.string()).nullable(),
	Self: z
		.object({ ID: z.string(), Online: z.boolean(), KeyExpiry: z.iso.datetime({ offset: true }).optional() })
		.nullable(),
});
const serveSchema = z.strictObject({
	TCP: z.strictObject({
		"80": z.strictObject({ TCPForward: z.literal(forwardingConfig.TCP["80"].TCPForward) }),
		"443": z.strictObject({ TCPForward: z.literal(forwardingConfig.TCP["443"].TCPForward) }),
	}),
});
const submitScript = [
	"exec >/dev/null 2>&1",
	"umask 077",
	"trap 'rm -f /run/paas-enroll/key' EXIT",
	"trap 'exit 1' HUP INT TERM",
	"IFS= read -r -t 5 key || exit 1",
	'printf %s "$key" > /run/paas-enroll/key || exit 1',
	"unset key",
	'timeout -k 1 17 tailscale up --timeout=12s --auth-key=file:/run/paas-enroll/key "$@"',
].join("\n");

export class UnsafeTailscaleTopology extends Error {
	constructor(readonly reason: "unsafe-topology" | "name-collision" | "unexpected-attachment" = "unsafe-topology") {
		super("Unsafe Tailscale Docker topology");
	}
}

type Engine = Pick<
	IDockerClient,
	| "createContainer"
	| "startContainer"
	| "unpauseContainer"
	| "stopContainer"
	| "removeContainer"
	| "listContainers"
	| "inspectContainer"
	| "inspectImage"
	| "pullImage"
	| "createNetwork"
	| "inspectNetwork"
	| "connectNetwork"
	| "disconnectNetwork"
> & {
	exec(id: string, command: string[], stdin?: string): Promise<{ exitCode: number; output: string }>;
};

export interface ITailscaleDocker {
	ensure(): Promise<GatewayEndpoint>;
	remove(): Promise<void>;
	observe(id: string): Promise<DaemonStatus>;
	submit(id: string, key: string): Promise<void>;
	coordinatorAvailable(id: string): Promise<boolean>;
	forwardingReady(id: string): Promise<boolean>;
}

export class TailscaleDocker implements ITailscaleDocker {
	private readonly name: string;
	private readonly labels: Labels;

	constructor(
		private readonly docker: Engine,
		private readonly hostPaths: IHostPathBatchResolver,
		private readonly clusterId: string,
		private readonly directory: string,
		private readonly coordinator?: string,
		private readonly image: string = gatewayImage,
	) {
		this.name = `${clusterId}-tailscale`;
		this.labels = this.role("tailscale");
	}

	async ensure(): Promise<GatewayEndpoint> {
		try {
			return await this.converge();
		} catch (error) {
			if (error instanceof UnsafeTailscaleTopology) await this.remove().catch(() => {});
			throw error;
		}
	}

	async remove(): Promise<void> {
		for (const candidate of await this.docker.listContainers({ all: true, labels: this.labels })) {
			if (this.matches(candidate.labels, this.labels)) await this.removeOwned(candidate.id);
		}
	}

	async observe(id: string): Promise<DaemonStatus> {
		const status = await this.run(id, ["tailscale", "status", "--json", "--peers=false"]);
		const parsed = statusSchema.parse(JSON.parse(status));
		return {
			state: parsed.BackendState,
			addresses: (parsed.TailscaleIPs ?? []).filter((address) => isIP(address) !== 0 && !address.includes("%")),
			nodeId: parsed.Self?.ID || undefined,
			hasNodeKey: parsed.HaveNodeKey,
			hasAuthUrl: Boolean(parsed.AuthURL),
			keyExpiry: parsed.Self?.KeyExpiry ? Date.parse(parsed.Self.KeyExpiry) : undefined,
			online: parsed.Self?.Online ?? false,
		};
	}

	async submit(id: string, key: string): Promise<void> {
		await this.owned(id, this.labels);
		const flags = ["--hostname", this.name, "--accept-dns=false", "--accept-routes=false"];
		if (this.coordinator) flags.push("--login-server", this.coordinator);
		await this.docker.exec(id, ["sh", "-c", submitScript, "enroll", ...flags], `${key}\n`);
	}

	async coordinatorAvailable(id: string): Promise<boolean> {
		await this.owned(id, this.labels);
		// Match the pinned daemon's current control protocol capability version.
		const url = new URL("/key?v=148", this.coordinator ?? "https://controlplane.tailscale.com");
		const result = await this.docker.exec(id, [
			"timeout",
			"-k",
			"1",
			"7",
			"wget",
			"-q",
			"-O",
			"/dev/null",
			url.href,
		]);
		return result.exitCode === 0;
	}

	async forwardingReady(id: string): Promise<boolean> {
		const matches = async (): Promise<boolean> =>
			serveSchema.safeParse(JSON.parse(await this.run(id, ["tailscale", "serve", "status", "--json"]))).success;
		if (!(await matches())) {
			await this.run(id, ["sh", "-c", "tailscale serve set-raw < /etc/paas-forward/serve.json"]);
			if (!(await matches())) return false;
		}
		await this.owned(id, this.labels);
		const probes = await Promise.all(
			[
				`http://${forwardingConfig.TCP["80"].TCPForward}`,
				`https://${forwardingConfig.TCP["443"].TCPForward}`,
			].map((origin) =>
				this.docker.exec(id, [
					"timeout",
					"6",
					"sh",
					"-c",
					`wget --no-check-certificate -S -O /dev/null ${origin}/_paas/tailscale-ready 2>&1`,
				]),
			),
		);
		return probes.every(({ exitCode, output }) => exitCode === 0 && /^\s*HTTP\/1\.[01] 204(?:\s|$)/m.test(output));
	}

	private async run(id: string, command: string[]): Promise<string> {
		await this.owned(id, this.labels);
		const result = await this.docker.exec(id, ["timeout", "-k", "1", "15", ...command]);
		if (result.exitCode !== 0) throw new Error("Tailscale operation failed");
		return result.output;
	}

	private async converge(): Promise<GatewayEndpoint> {
		const containers = await this.docker.listContainers({ all: true });
		const named = containers.find((entry) => entry.names.includes(`/${this.name}`));
		if (named && !this.matches(named.labels, this.labels)) throw new UnsafeTailscaleTopology("name-collision");
		const owned = containers.filter((entry) => this.matches(entry.labels, this.labels));
		const envoyLabels = this.role("envoy");
		const proxies = containers.filter((entry) => this.matches(entry.labels, envoyLabels));
		const runningProxies = proxies.filter((entry) => entry.state === "running");
		if (runningProxies.length > 1) throw new UnsafeTailscaleTopology();
		const proxy = runningProxies.at(0) ?? (proxies.length === 1 ? proxies.at(0) : undefined);
		const egress = await this.network("egress", false);
		const link = await this.network("link", true);
		const knownGateways = new Set(owned.map((entry) => entry.id));
		const attachmentAllowed = (id: string, allowEnvoy: boolean): boolean =>
			knownGateways.has(id) || (allowEnvoy && id === proxy?.id);
		if (
			egress.containerIds.some((id) => !attachmentAllowed(id, false))
			|| link.containerIds.some((id) => !attachmentAllowed(id, true))
		)
			throw new UnsafeTailscaleTopology("unexpected-attachment");
		for (const entry of containers) {
			if (knownGateways.has(entry.id) || entry.state === "running") continue;
			const stopped = await this.docker.inspectContainer(entry.id);
			if (stopped?.networks[egress.name] || (entry.id !== proxy?.id && stopped?.networks[link.name]))
				throw new UnsafeTailscaleTopology("unexpected-attachment");
		}
		if (proxy?.state !== "running") throw new Error("Envoy is unavailable");
		let gateway = named && (await this.owned(named.id, this.labels));
		for (const extra of owned) if (extra.id !== gateway?.id) await this.removeOwned(extra.id);
		if (gateway && Object.keys(gateway.networks).some((name) => name !== egress.name && name !== link.name))
			throw new UnsafeTailscaleTopology("unexpected-attachment");
		const [node, forward] = await this.hostPaths.resolveAll([
			join(this.directory, "node"),
			join(this.directory, "forward"),
		]);
		if (!node || !forward) throw new Error("Cannot resolve Tailscale storage mounts");
		let image = await this.docker.inspectImage(this.image);
		if (!image) {
			await this.docker.pullImage(this.image);
			image = await this.docker.inspectImage(this.image);
		}
		if (!image) throw new Error("Tailscale image unavailable");

		const expectedMount = (source: string, destination: string, readOnly: boolean): boolean =>
			gateway?.mounts?.some(
				(mount) =>
					mount.type === "bind"
					&& mount.source === source
					&& mount.destination === destination
					&& mount.readOnly === readOnly,
			) ?? false;
		if (
			gateway
			&& (gateway.imageId !== image.id
				|| gateway.labels["homelab-paas.tailscale-spec"] !== "2"
				|| gateway.healthStatus === "unhealthy"
				|| gateway.paused
				|| gateway.restartPolicy !== "no"
				|| Object.keys(gateway.portBindings ?? {}).length !== 0
				|| gateway.mounts?.filter((mount) => mount.type === "bind").length !== 2
				|| !expectedMount(node, "/var/lib/tailscale", false)
				|| !expectedMount(forward, "/etc/paas-forward", true)
				|| !gateway.networks[egress.name])
		) {
			await this.removeOwned(gateway.id);
			gateway = undefined;
		}
		const id =
			gateway?.id
			?? (await this.docker.createContainer({
				name: this.name,
				image: image.id,
				labels: { ...this.labels, "homelab-paas.tailscale-spec": "2" },
				entrypoint: ["/usr/local/bin/tailscaled"],
				command: [
					"--tun=userspace-networking",
					"--state=/var/lib/tailscale/tailscaled.state",
					"--no-logs-no-support",
				],
				network: egress.name,
				gatewayPriority: 1,
				restartPolicy: "no",
				capDrop: ["ALL"],
				noNewPrivileges: true,
				disableLogs: true,
				healthcheck: {
					test: ["CMD-SHELL", "tailscale status --json --peers=false >/dev/null 2>&1"],
					interval: 5_000_000_000,
					timeout: 3_000_000_000,
					startPeriod: 5_000_000_000,
					retries: 3,
				},
				tmpfs: { "/run/paas-enroll": "rw,noexec,nosuid,nodev,mode=0700,size=64k" },
				volumes: [
					{ hostPath: node, mountPath: "/var/lib/tailscale" },
					{ hostPath: forward, mountPath: "/etc/paas-forward", readOnly: true },
				],
			}));
		await this.attach(link, proxy.id, envoyLabels, ["envoy-target"]);
		await this.attach(link, id, this.labels);
		await this.verifyMembers(egress, [id]);
		await this.verifyMembers(link, [id, proxy.id]);
		if (!(await this.owned(id, this.labels)).running) await this.docker.startContainer(id);
		const envoyAddress = (await this.owned(proxy.id, envoyLabels)).networks[link.name]?.address;
		if (!envoyAddress || isIP(envoyAddress) !== 4) throw new Error("Envoy bridge address unavailable");
		return { id, envoyAddress };
	}

	private role(role: string): Labels {
		return { [clusterLabel]: this.clusterId, [roleLabel]: role };
	}

	private matches(actual: Labels, expected: Labels): boolean {
		return Object.entries(expected).every(([key, value]) => actual[key] === value);
	}

	private async owned(id: string, labels: Labels): Promise<DockerContainerDetails> {
		const container = await this.docker.inspectContainer(id);
		if (!container || container.id !== id) throw new Error("Tailscale container unavailable");
		if (!this.matches(container.labels, labels)) throw new UnsafeTailscaleTopology();
		return container;
	}

	private async removeOwned(id: string): Promise<void> {
		const container = await this.docker.inspectContainer(id);
		if (!container) return;
		if (container.id !== id || !this.matches(container.labels, this.labels)) throw new UnsafeTailscaleTopology();
		if (container.paused) await this.docker.unpauseContainer(id);
		if (container.running) await this.docker.stopContainer(id, 5);
		await this.owned(id, this.labels);
		await this.docker.removeContainer(id);
	}

	private async network(suffix: string, internal: boolean): Promise<DockerNetwork> {
		const name = `${this.name}-${suffix}`;
		const labels = this.role(`tailscale-${suffix}`);
		const options = internal ? { [isolated]: "isolated" } : undefined;
		let network = await this.docker.inspectNetwork(name);
		if (network && !this.matches(network.labels, labels)) throw new UnsafeTailscaleTopology("name-collision");
		if (!network) {
			const id = await this.docker.createNetwork({ name, driver: "bridge", internal, labels, options });
			network = await this.docker.inspectNetwork(id);
			if (!network || network.id !== id) throw new Error("Tailscale bridge unavailable");
		}
		if (
			network.name !== name
			|| network.driver !== "bridge"
			|| network.internal !== internal
			|| !this.matches(network.labels, labels)
			|| (internal && network.options?.[isolated] !== "isolated")
		)
			throw new UnsafeTailscaleTopology();
		return network;
	}

	private async attach(network: DockerNetwork, id: string, labels: Labels, aliases?: string[]): Promise<void> {
		const current = (await this.owned(id, labels)).networks[network.name];
		if (current && (!aliases || aliases.every((alias) => current.aliases.includes(alias)))) return;
		const fresh = await this.docker.inspectNetwork(network.id);
		if (!fresh || fresh.id !== network.id || !this.matches(fresh.labels, network.labels))
			throw new UnsafeTailscaleTopology();
		if (current) await this.docker.disconnectNetwork(network.id, id);
		await this.owned(id, labels);
		await this.docker.connectNetwork(network.id, id, aliases);
	}

	private async verifyMembers(network: DockerNetwork, allowed: string[]): Promise<void> {
		const fresh = await this.docker.inspectNetwork(network.id);
		if (!fresh || fresh.id !== network.id) throw new Error("Tailscale bridge unavailable");
		if (!this.matches(fresh.labels, network.labels)) throw new UnsafeTailscaleTopology();
		if (fresh.containerIds.some((id) => !allowed.includes(id)))
			throw new UnsafeTailscaleTopology("unexpected-attachment");
	}
}
