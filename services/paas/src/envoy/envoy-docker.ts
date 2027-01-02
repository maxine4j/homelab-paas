import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { join } from "node:path/posix";

import { z } from "zod";

import type { CreateContainerOptions, IDockerClient } from "../docker/docker-client.ts";
import type { IHostPathBatchResolver } from "../docker/docker-host-path-resolver.ts";
import type { DockerContainerDetails, DockerNetwork, Labels } from "../docker/types.ts";
import {
	envoyAdminDirectory,
	envoyDirectory,
	ingressTlsDirectory,
	staticIngressDirectory,
} from "../store/platform-paths.ts";

export const envoyDrainSeconds = 10;
export const envoyImage =
	"envoyproxy/envoy:v1.37.0@sha256:d9b4a70739d92b3e28cd407f106b0e90d55df453d7d87773efd22b4429777fe8";
const statusSchema = z.object({ state: z.enum(["setup", "sign-in"]) });
const probeManagement = [
	'printf "GET /auth/status HTTP/1.1\\r\\nHost: %s\\r\\nConnection: close\\r\\n\\r\\n" "$1" |',
	'timeout -k 1 4 openssl s_client -quiet -connect "$2:18443" -servername "$1"',
	'-verify_hostname "$1" -verify_return_error -CAfile "$3" -partial_chain -ignore_unexpected_eof 2>/dev/null',
].join(" ");

type Engine = Pick<
	IDockerClient,
	| "listContainers"
	| "inspectContainer"
	| "inspectNetwork"
	| "createNetwork"
	| "inspectImage"
	| "pullImage"
	| "createContainer"
	| "connectNetwork"
	| "startContainer"
	| "unpauseContainer"
	| "stopContainer"
	| "removeContainer"
> & { exec(id: string, command: string[]): Promise<{ exitCode: number; output: string }> };

export interface IEnvoyDocker {
	/** Serializes repairs and port changes. With no port intent, retains the previously requested bindings. */
	ensure(options?: { publicIngress?: boolean; checkHealth?: boolean }): Promise<string>;
	/** Checks the private management route with the installed certificate and its actual TLS server name. */
	managementReady(hostname: string): Promise<boolean>;
}

export class EnvoyDocker implements IEnvoyDocker {
	private readonly name: string;
	private readonly networkName: string;
	private readonly gatewayLink: string;
	private readonly labels: Labels;
	private readonly networkLabels: Labels;
	private publicIngress = false;
	private pending: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly docker: Engine,
		private readonly hostPaths: IHostPathBatchResolver,
		clusterId: string,
		private readonly serviceNetworks: () => Promise<DockerNetwork[]>,
		private readonly bootstrapRevision: string,
		private readonly isReady: () => Promise<boolean>,
		private readonly image = envoyImage,
		private readonly now: () => number = Date.now,
	) {
		this.name = `paas-${clusterId}-envoy`;
		this.networkName = `${this.name}-public`;
		this.gatewayLink = `${clusterId}-tailscale-link`;
		this.labels = { "homelab-paas.cluster": clusterId, "homelab-paas.role": "envoy" };
		this.networkLabels = { ...this.labels, "homelab-paas.role": "envoy-public" };
	}

	ensure({
		publicIngress,
		checkHealth = false,
	}: { publicIngress?: boolean; checkHealth?: boolean } = {}): Promise<string> {
		const operation = this.pending.then(async () => {
			this.publicIngress = publicIngress ?? this.publicIngress;
			return this.converge(checkHealth);
		});
		this.pending = operation.catch(() => {});
		return operation;
	}

	async managementReady(hostname: string): Promise<boolean> {
		try {
			const envoy = await this.docker.inspectContainer(this.name);
			if (!envoy?.running || !this.matches(envoy.labels, this.labels)) return false;
			const address = envoy.networks[this.gatewayLink]?.address ?? "";
			if (isIP(address) !== 4) return false;
			const { output, exitCode } = await this.docker.exec(envoy.id, [
				"sh",
				"-c",
				probeManagement,
				"probe",
				hostname,
				address,
				join(ingressTlsDirectory, "ingress.pem"),
			]);
			const [headers, body] = output.split("\r\n\r\n", 2);
			return (
				exitCode === 0
				&& Boolean(headers?.match(/^HTTP\/1\.[01] 200(?:\s|$)/))
				&& body !== undefined
				&& statusSchema.safeParse(JSON.parse(body)).success
			);
		} catch {
			return false;
		}
	}

	private async converge(checkHealth: boolean): Promise<string> {
		const peers = await this.docker.listContainers({ all: true, labels: this.labels });
		const existing = await this.docker.inspectContainer(this.name);
		if (existing && (!peers.some(({ id }) => id === existing.id) || !this.matches(existing.labels, this.labels)))
			throw new Error("Managed Envoy name is already in use");
		const options = await this.specification();
		await this.publicNetwork();
		await Promise.all(peers.filter(({ id }) => id !== existing?.id).map(({ id }) => this.retire(id)));
		const networks = await this.serviceNetworks();
		const allowedNetworks = new Set([this.networkName, this.gatewayLink, ...networks.map(({ name }) => name)]);
		const reusable =
			existing?.imageId === options.image
			&& existing.labels["homelab-paas.envoy-spec"] === options.labels?.["homelab-paas.envoy-spec"]
			&& existing.restartPolicy === "no"
			&& !existing.paused
			&& this.matchesMounts(existing, options.volumes!)
			&& this.matchesPorts(existing)
			&& existing.networks[this.networkName] !== undefined
			&& Object.keys(existing.networks).every((name) => allowedNetworks.has(name))
			&& (!checkHealth
				|| !existing.running
				|| this.now() - Date.parse(existing.startedAt ?? "") < 5_000
				|| (await this.isReady()));

		let id: string;
		if (reusable) id = existing.id;
		else {
			if (existing) await this.retire(existing.id);
			id = await this.docker.createContainer(options);
		}
		for (const network of networks) {
			if (!network.containerIds.includes(id) && !(await this.owned(id)).networks[network.name]) {
				try {
					await this.docker.connectNetwork(network.id, id);
				} catch (error) {
					if (!(await this.owned(id)).networks[network.name]) throw error;
				}
			}
		}
		let running = await this.owned(id);
		if (!running.running) {
			await this.docker.startContainer(id);
			running = await this.owned(id);
		}
		if (!running.running) throw new Error("Managed Envoy exited during startup");
		return this.identity(running);
	}

	private matchesMounts(
		container: DockerContainerDetails,
		volumes: NonNullable<CreateContainerOptions["volumes"]>,
	): boolean {
		return (
			container.mounts?.length === volumes.length
			&& volumes.every(({ hostPath, mountPath, readOnly }) =>
				container.mounts?.some(
					(mount) =>
						mount.type === "bind"
						&& mount.source === hostPath
						&& mount.destination === mountPath
						&& mount.readOnly === readOnly,
				),
			)
		);
	}

	private matchesPorts(container: DockerContainerDetails): boolean {
		const bindings = container.portBindings ?? {};
		if (!this.publicIngress) return Object.keys(bindings).length === 0;
		return (
			Object.keys(bindings).length === 2
			&& ["80", "443"].every((port) => {
				const bindingsForPort = bindings[`${port}/tcp`];
				const binding = bindingsForPort?.at(0);
				return bindingsForPort?.length === 1 && binding?.address === "" && binding.port === port;
			})
		);
	}

	private identity(container: DockerContainerDetails): string {
		return `${container.id}:${container.startedAt ?? ""}`;
	}

	private async retire(id: string): Promise<void> {
		const existing = await this.owned(id);
		if (existing.paused) await this.docker.unpauseContainer(id);
		if (existing.running) await this.docker.stopContainer(id, 5);
		await this.docker.removeContainer((await this.owned(id)).id);
	}

	private async specification(): Promise<CreateContainerOptions> {
		let image = await this.docker.inspectImage(this.image);
		if (!image) {
			await this.docker.pullImage(this.image);
			image = await this.docker.inspectImage(this.image);
		}
		if (!image) throw new Error("Envoy image is unavailable");
		const mountPaths = [envoyDirectory, envoyAdminDirectory, staticIngressDirectory, ingressTlsDirectory];
		const hostPaths = await this.hostPaths.resolveAll(mountPaths);
		const volumes = mountPaths.map((mountPath, index) => {
			const hostPath = hostPaths.at(index);
			if (!hostPath) throw new Error(`Cannot resolve the Envoy bind mount for ${mountPath}`);
			return { hostPath, mountPath, readOnly: mountPath !== envoyAdminDirectory };
		});
		const options: CreateContainerOptions = {
			name: this.name,
			image: image.id,
			command: ["-c", join(envoyDirectory, "envoy.yaml"), "--drain-time-s", String(envoyDrainSeconds)],
			env: { ENVOY_UID: "0" },
			volumes,
			hostPorts: (this.publicIngress ? [80, 443] : []).map((port) => ({
				containerPort: port,
				hostPort: port,
				protocol: "tcp",
				bindAddress: "",
			})),
			network: this.networkName,
			gatewayPriority: 1,
			restartPolicy: "no",
		};
		const spec = createHash("sha256")
			.update(JSON.stringify([options, this.bootstrapRevision]))
			.digest("hex");
		return { ...options, labels: { ...this.labels, "homelab-paas.envoy-spec": spec } };
	}

	private async publicNetwork(): Promise<void> {
		const current = await this.docker.inspectNetwork(this.networkName);
		const network =
			current
			?? (await this.docker.inspectNetwork(
				await this.docker.createNetwork({
					name: this.networkName,
					driver: "bridge",
					labels: this.networkLabels,
				}),
			));
		if (
			!network
			|| network.name !== this.networkName
			|| network.driver !== "bridge"
			|| network.internal
			|| !this.matches(network.labels, this.networkLabels)
		)
			throw new Error("Managed Envoy public bridge is unavailable");
	}

	private async owned(id: string): Promise<DockerContainerDetails> {
		const container = await this.docker.inspectContainer(id);
		if (!container || container.id !== id || !this.matches(container.labels, this.labels))
			throw new Error("Envoy container does not match the cluster identity");
		return container;
	}

	private matches(actual: Labels, expected: Labels): boolean {
		return Object.entries(expected).every(([key, value]) => actual[key] === value);
	}
}
