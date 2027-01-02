import { createHash } from "node:crypto";
import { join } from "node:path/posix";

import type { CreateContainerOptions, IDockerClient } from "../docker/docker-client.ts";
import type { IHostPathResolver } from "../docker/docker-host-path-resolver.ts";
import type { DockerContainerDetails, DockerNetwork, Labels } from "../docker/types.ts";
import {
	envoyAdminDirectory,
	envoyDirectory,
	ingressTlsDirectory,
	staticIngressDirectory,
} from "../store/platform-paths.ts";

export const envoyDrainSeconds = 60;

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
	| "stopContainer"
	| "removeContainer"
>;

export interface IEnvoyDocker {
	/** Ensures the cluster's Envoy is running and returns its current process identity. */
	ensure(): Promise<string>;
}

export class EnvoyDocker implements IEnvoyDocker {
	private readonly name: string;
	private readonly networkName: string;
	private readonly labels: Labels;
	private readonly networkLabels: Labels;

	constructor(
		private readonly docker: Engine,
		private readonly hostPaths: IHostPathResolver,
		clusterId: string,
		private readonly ports: { httpPort: number; httpsPort?: number },
		private readonly serviceNetworks: () => Promise<DockerNetwork[]>,
		private readonly bootstrapRevision: string,
		private readonly image = "envoyproxy/envoy:v1.37.0",
	) {
		this.name = `paas-${clusterId}-envoy`;
		this.networkName = `${this.name}-public`;
		this.labels = { "homelab-paas.cluster": clusterId, "homelab-paas.role": "envoy" };
		this.networkLabels = { ...this.labels, "homelab-paas.role": "envoy-public" };
	}

	async ensure(): Promise<string> {
		const peers = await this.docker.listContainers({ all: true, labels: this.labels });
		if (peers.length > 1) throw new Error("Multiple Envoy containers match the cluster identity");
		const peer = peers.at(0);
		const named = await this.docker.inspectContainer(this.name);
		if (named && named.id !== peer?.id) throw new Error("Managed Envoy name is already in use");
		const existing = peer && (await this.owned(peer.id));
		const options = await this.specification();
		await this.publicNetwork();
		const reusable =
			existing?.imageId === options.image
			&& existing.labels["homelab-paas.envoy-spec"] === options.labels?.["homelab-paas.envoy-spec"]
			&& existing.networks[this.networkName] !== undefined;
		if (reusable && existing.running) return this.identity(existing);

		const networks = await this.serviceNetworks();
		let id: string;
		if (reusable) id = existing.id;
		else {
			if (existing?.running) await this.docker.stopContainer(existing.id, 10);
			if (existing) await this.docker.removeContainer((await this.owned(existing.id)).id);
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
		await this.docker.startContainer((await this.owned(id)).id);
		const running = await this.owned(id);
		if (!running.running) throw new Error("Managed Envoy exited during startup");
		return this.identity(running);
	}

	private identity(container: DockerContainerDetails): string {
		return `${container.id}:${container.startedAt ?? ""}`;
	}

	private async specification(): Promise<CreateContainerOptions> {
		let image = await this.docker.inspectImage(this.image);
		if (!image) {
			await this.docker.pullImage(this.image);
			image = await this.docker.inspectImage(this.image);
		}
		if (!image) throw new Error("Envoy image is unavailable");
		const volumes = await Promise.all(
			[envoyDirectory, envoyAdminDirectory, staticIngressDirectory, ingressTlsDirectory].map(
				async (mountPath) => {
					const hostPath = await this.hostPaths.resolve(mountPath);
					if (!hostPath) throw new Error(`Cannot resolve the Envoy bind mount for ${mountPath}`);
					return { hostPath, mountPath, readOnly: mountPath !== envoyAdminDirectory };
				},
			),
		);
		const options: CreateContainerOptions = {
			name: this.name,
			image: image.id,
			command: ["-c", join(envoyDirectory, "envoy.yaml"), "--drain-time-s", String(envoyDrainSeconds)],
			env: { ENVOY_UID: "0" },
			volumes,
			hostPorts: [this.ports.httpPort, ...(this.ports.httpsPort ? [this.ports.httpsPort] : [])].map((port) => ({
				containerPort: port,
				hostPort: port,
				protocol: "tcp",
				bindAddress: "",
			})),
			network: this.networkName,
			gatewayPriority: 1,
			restartPolicy: "unless-stopped",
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
