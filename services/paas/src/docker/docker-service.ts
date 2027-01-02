import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { ResourceDevice, ResourceHostPort, ResourceLimits, ResourceVolume } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../config/paas-config.ts";
import { dashboardDirectory, servicesDirectory } from "../store/platform-paths.ts";
import { DockerClientError } from "./docker-client.ts";
import type { IDockerClient } from "./docker-client.ts";
import type { IHostPathResolver } from "./docker-host-path-resolver.ts";
import { telemetryClientDirectory, telemetryResourceId, telemetryServiceId } from "./docker-telemetry-certificates.ts";
import type {
	ClusterWorkload,
	CreateControlPlaneUpdaterOptions,
	DockerContainerDetails,
	DockerControlPlaneConfig,
	DockerControlPlaneContainer,
	DockerControlPlaneImage,
	DockerHealthcheck,
	DockerNetwork,
	Labels,
	ServiceContainer,
} from "./types.ts";

export interface CreateResourceContainerOptions {
	serviceId: string;
	resourceId: string;
	revision: string;
	spec: string;
	/** Optional unique instance identity for overlapping deployments. */
	instanceId?: string;
	imageId: string;
	command?: string[];
	env?: Record<string, string>;
	volumes?: ResourceVolume[];
	devices?: ResourceDevice[];
	supplementaryGroups?: number[];
	privileged?: boolean;
	selinuxLabeling?: boolean;
	hostPorts?: ResourceHostPort[];
	metrics?: { port: number; path?: string };
	metricsScraper?: boolean;
	limits?: ResourceLimits;
}

/** Client failures propagate as DockerClientError. Ownership, identity and
 * infrastructure invariant failures reject with DockerServiceError.
 * Queries include stopped containers. Inspections return null on absence.
 */
export interface IDockerService {
	listServiceContainers(serviceId: string, resourceId?: string): Promise<ServiceContainer[]>;
	inspectServiceContainer(serviceId: string, containerId: string): Promise<DockerContainerDetails | null>;
	readServiceContainerLogs(serviceId: string, containerId: string): Promise<string>;
	inspectServiceNetwork(serviceId: string): Promise<DockerNetwork | null>;
	prepareServiceNetwork(serviceId: string): Promise<void>;
	/** Full sha256 image IDs resolve locally and reject with not-found when absent. */
	resolveImage(reference: string): Promise<string>;
	createResourceContainer(options: CreateResourceContainerOptions): Promise<string>;
	startServiceContainer(serviceId: string, containerId: string): Promise<void>;
	stopServiceContainer(serviceId: string, containerId: string, timeoutSeconds: number): Promise<void>;
	/** Removes the owned container, then its verified unprotected image when it has no shared references.
	 * preserveImageId protects an imminent replacement before its container exists.
	 * Missing images and deletion conflicts are harmless; other cleanup failures propagate.
	 */
	removeServiceContainer(serviceId: string, containerId: string, preserveImageId?: string): Promise<void>;
}

export interface IDockerInfrastructure {
	/** Fresh read-only identity, running state, attachment and supported peer-alias verification. */
	inspectServiceInfrastructure(serviceId: string): Promise<boolean>;
}

export interface IDockerControlPlaneReplacement {
	controlPlaneUpdaterName(): string;
	/** Creates the reservation. The caller must start the helper and handle launch failures. */
	createControlPlaneUpdater(options: Omit<CreateControlPlaneUpdaterOptions, "name" | "labels">): Promise<string>;
	/** Creates a stopped replacement using a snapshot of this cluster's control plane.
	 * Explicit bootstrap overrides preserve settings that happen to equal old image defaults.
	 */
	createControlPlaneReplacement(
		previous: DockerControlPlaneContainer,
		oldImage: DockerControlPlaneImage,
		image: string,
		explicit?: DockerControlPlaneConfig,
	): Promise<string>;
}

export interface IClusterWorkloads {
	/** Includes stopped workloads with complete deployment identity; excludes infrastructure and other clusters.
	 * Metrics-only inventory selects running workloads with deployed metrics opt-in labels.
	 * DockerClientError propagates on inventory failure.
	 */
	listClusterWorkloads(options?: { metricsOnly: boolean }): Promise<ClusterWorkload[]>;
}

export interface IDockerVolumeHelperCleanup {
	/** Removes stopped, unprotected helpers created at least six hours ago for this cluster. Returns the count removed. */
	pruneVolumeHelpers(): Promise<number>;
}

const disposableContainerLabel = "homelab-paas.disposable";
const protectedDockerLabel = "homelab-paas.protected";

export class DockerServiceError extends Error {
	override readonly name = "DockerServiceError";
	constructor(public readonly kind: "ownership" | "invalid-identity" | "infrastructure" | "not-found") {
		super(`Docker service operation failed (${kind})`);
	}
}

/** Platform conventions and scoped Docker helpers; rollout decisions belong to reconcilers. */
export class DockerService
	implements
		IDockerService,
		IDockerInfrastructure,
		IDockerControlPlaneReplacement,
		IClusterWorkloads,
		IDockerVolumeHelperCleanup
{
	constructor(
		private readonly client: IDockerClient,
		private readonly config: IPaasConfig,
		private readonly scraperNetworking?: { reconcile(): Promise<void> },
		private readonly hostPaths?: IHostPathResolver,
		private readonly metricsDiscoveryToken?: string,
		private readonly now: () => number = Date.now,
	) {}

	async pruneVolumeHelpers(): Promise<number> {
		const clusterId = this.config.getClusterId();
		const cutoff = this.now() - 6 * 60 * 60 * 1000;
		const candidates = await this.client.listContainers({
			all: true,
			labels: { [disposableContainerLabel]: clusterId },
		});
		let removed = 0;
		for (const { id, state } of candidates) {
			if (state !== "created" && state !== "exited" && state !== "dead") continue;
			const helper = await this.client.inspectContainer(id);
			if (
				helper?.id !== id
				|| helper.running
				|| helper.paused
				|| !(Date.parse(helper.createdAt ?? "") <= cutoff)
				|| helper.labels[disposableContainerLabel] !== clusterId
				|| helper.labels["homelab-paas.cluster"] !== clusterId
				|| helper.labels["homelab-paas.role"] !== "volume-init"
				|| !helper.labels["homelab-paas.owner-service"]
				|| Object.hasOwn(helper.labels, "homelab-paas.service")
				|| helper.labels[protectedDockerLabel] === "true"
			)
				continue;
			try {
				await this.client.removeContainer(id);
				removed++;
			} catch (error) {
				if (!(error instanceof DockerClientError && (error.kind === "not-found" || error.kind === "conflict")))
					throw error;
			}
		}
		return removed;
	}

	async listClusterWorkloads({ metricsOnly = false }: { metricsOnly?: boolean } = {}): Promise<ClusterWorkload[]> {
		const clusterId = this.config.getClusterId();
		const containers = await this.client.listContainers({
			all: !metricsOnly,
			labels: {
				"homelab-paas.cluster": clusterId,
				...(metricsOnly ? { "homelab-paas.metrics.scrape": "true" } : {}),
			},
		});
		return containers.flatMap(({ id, state, labels }) => {
			const serviceId = labels["homelab-paas.service"];
			if (
				labels["homelab-paas.cluster"] !== clusterId
				|| labels["homelab-paas.role"]
				|| !serviceId
				|| !labels["homelab-paas.resource"]
				|| !labels["homelab-paas.revision"]
				|| !labels["homelab-paas.spec"]
				|| (metricsOnly && (state !== "running" || labels["homelab-paas.metrics.scrape"] !== "true"))
			)
				return [];
			return [{ id, serviceId }];
		});
	}

	private labels(serviceId: string): Labels {
		return { "homelab-paas.cluster": this.config.getClusterId(), "homelab-paas.service": serviceId };
	}

	private networkName(serviceId: string): string {
		return `paas-${this.config.getClusterId()}-${serviceId}`;
	}

	private assertOwnership(serviceId: string, labels: Labels): void {
		if (Object.entries(this.labels(serviceId)).some(([key, value]) => labels[key] !== value)) {
			throw new DockerServiceError("ownership");
		}
	}

	async listServiceContainers(serviceId: string, resourceId?: string): Promise<ServiceContainer[]> {
		const labels = this.labels(serviceId);
		if (resourceId !== undefined) labels["homelab-paas.resource"] = resourceId;
		const containers = await this.client.listContainers({ all: true, labels });
		return containers.map((container) => {
			this.assertOwnership(serviceId, container.labels);
			const resource = container.labels["homelab-paas.resource"];
			const revision = container.labels["homelab-paas.revision"];
			const spec = container.labels["homelab-paas.spec"];
			if (!resource || !revision || !spec || (resourceId !== undefined && resource !== resourceId)) {
				throw new DockerServiceError("invalid-identity");
			}
			return {
				id: container.id,
				imageId: container.imageId,
				state: container.state,
				resourceId: resource,
				revision,
				spec,
			};
		});
	}

	async inspectServiceContainer(serviceId: string, containerId: string): Promise<DockerContainerDetails | null> {
		const container = await this.client.inspectContainer(containerId);
		if (container) this.assertOwnership(serviceId, container.labels);
		return container;
	}

	async inspectControlPlaneContainer(): Promise<DockerContainerDetails> {
		return this.inspectInfrastructureContainer("control-plane");
	}

	controlPlaneUpdaterName(): string {
		return `paas-${this.config.getClusterId()}-control-plane-updater`;
	}

	async createControlPlaneUpdater(
		options: Omit<CreateControlPlaneUpdaterOptions, "name" | "labels">,
	): Promise<string> {
		return this.client.createControlPlaneUpdater({
			...options,
			name: this.controlPlaneUpdaterName(),
			labels: {
				"homelab-paas.cluster": this.config.getClusterId(),
				"homelab-paas.role": "control-plane-updater",
			},
		});
	}

	async createControlPlaneReplacement(
		previous: DockerControlPlaneContainer,
		oldImage: DockerControlPlaneImage,
		image: string,
		explicit: DockerControlPlaneConfig = {},
	): Promise<string> {
		const identity = { "homelab-paas.cluster": this.config.getClusterId(), "homelab-paas.role": "control-plane" };
		if (
			previous.imageId !== oldImage.id
			|| Object.entries(identity).some(([key, value]) => previous.config.labels?.[key] !== value)
		) {
			throw new DockerServiceError("invalid-identity");
		}
		return this.client.createControlPlaneReplacement({
			name: previous.name,
			image,
			host: previous.host,
			networks: previous.networks,
			overrides: this.controlPlaneOverrides(previous.config, oldImage.config, explicit, identity),
		});
	}

	async inspectEnvoyContainer(): Promise<DockerContainerDetails> {
		return this.inspectInfrastructureContainer("envoy");
	}

	async inspectServiceNetwork(serviceId: string): Promise<DockerNetwork | null> {
		const network = await this.client.inspectNetwork(this.networkName(serviceId));
		if (network) this.assertOwnership(serviceId, network.labels);
		return network;
	}

	async readServiceContainerLogs(serviceId: string, containerId: string): Promise<string> {
		const container = await this.inspectServiceContainer(serviceId, containerId);
		if (!container) throw new DockerServiceError("not-found");
		return this.config.createLogRedactor().push(await this.client.readContainerLogs(containerId), true);
	}

	async prepareServiceNetwork(serviceId: string): Promise<void> {
		const network = await this.inspectServiceNetwork(serviceId);
		const peers: { id: string; role: string }[] = [];
		for (const role of ["control-plane", "envoy"]) {
			const containers = await this.client.listContainers({
				all: true,
				labels: { "homelab-paas.cluster": this.config.getClusterId(), "homelab-paas.role": role },
			});
			const peer = containers.at(0);
			if (
				containers.length !== 1
				|| !peer
				|| peer.labels["homelab-paas.cluster"] !== this.config.getClusterId()
				|| peer.labels["homelab-paas.role"] !== role
			) {
				throw new DockerServiceError("infrastructure");
			}
			peers.push({ id: peer.id, role });
		}
		const networkId =
			network?.id
			?? (await this.client.createNetwork({
				name: this.networkName(serviceId),
				driver: "bridge",
				labels: this.labels(serviceId),
			}));
		for (const peer of peers) {
			const attached = network?.containerIds.includes(peer.id);
			if (peer.role === "control-plane") {
				if (attached) {
					const details = await this.client.inspectContainer(peer.id);
					if (details?.networks[this.networkName(serviceId)]?.aliases.includes("control-plane.paas.internal"))
						continue;
					await this.client.disconnectNetwork(networkId, peer.id);
				}
				await this.client.connectNetwork(networkId, peer.id, ["control-plane.paas.internal"]);
			} else if (!attached) await this.client.connectNetwork(networkId, peer.id);
		}
		void this.scraperNetworking?.reconcile();
	}

	async inspectServiceInfrastructure(serviceId: string): Promise<boolean> {
		const network = await this.inspectServiceNetwork(serviceId);
		if (!network || network.driver !== "bridge") return false;
		for (const role of ["control-plane", "envoy"]) {
			const labels = { "homelab-paas.cluster": this.config.getClusterId(), "homelab-paas.role": role };
			const peers = await this.client.listContainers({ all: true, labels });
			const peer = peers.at(0);
			if (
				peers.length !== 1
				|| !peer
				|| Object.entries(labels).some(([key, value]) => peer.labels[key] !== value)
			)
				return false;
			const details = await this.client.inspectContainer(peer.id);
			if (
				!details?.running
				|| details.id !== peer.id
				|| Object.entries(labels).some(([key, value]) => details.labels[key] !== value)
				|| !network.containerIds.includes(peer.id)
				|| !details.networks[network.name]?.address
			)
				return false;
			if (
				role === "control-plane"
				&& !details.networks[network.name]?.aliases.includes("control-plane.paas.internal")
			)
				return false;
		}
		return true;
	}

	async resolveImage(reference: string): Promise<string> {
		if (/^sha256:[a-f0-9]{64}$/.test(reference)) {
			const image = await this.client.inspectImage(reference);
			if (!image) throw new DockerServiceError("not-found");
			return image.id;
		}
		if (reference.endsWith(":local")) {
			const local = await this.client.inspectImage(reference);
			if (local) return local.id;
		}
		await this.client.pullImage(reference);
		const image = await this.client.inspectImage(reference);
		if (!image) throw new DockerServiceError("not-found");
		return image.id;
	}

	async createResourceContainer(options: CreateResourceContainerOptions): Promise<string> {
		const env = options.metricsScraper ? this.scraperEnvironment(options.env) : options.env;
		const dashboardSource = await this.resolveDashboardSource(options.volumes);
		const telemetrySource = await this.resolveTelemetrySource(options);
		const volumes =
			options.volumes
			&& (await Promise.all(
				options.volumes.map(async ({ name, ...volume }) => {
					let hostPath = volume.hostPath;
					if (hostPath === undefined) {
						const path = posix.join(
							servicesDirectory,
							options.serviceId,
							"volumes",
							...(name === undefined ? [options.resourceId, volume.mountPath.slice(1)] : [`_${name}`]),
						);
						hostPath = await this.hostPaths?.resolve(path);
					} else if (hostPath === dashboardDirectory) {
						hostPath = dashboardSource;
					} else if (hostPath === telemetryClientDirectory) {
						hostPath = telemetrySource;
					}
					if (hostPath === undefined) throw new DockerServiceError("infrastructure");
					return { ...volume, hostPath };
				}),
			));
		const ownershipGroups = new Map<string, Set<string>>();
		for (const { hostPath, readOnly, ownership } of volumes ?? []) {
			if (readOnly || ownership === false) continue;
			const owner = ownership ? `${ownership.uid}:${ownership.gid}` : "1000:1000";
			const paths = ownershipGroups.get(owner) ?? new Set<string>();
			paths.add(hostPath);
			ownershipGroups.set(owner, paths);
		}
		if (ownershipGroups.size) {
			const labels = { "homelab-paas.cluster": this.config.getClusterId(), "homelab-paas.role": "control-plane" };
			const controllers = await this.client.listContainers({ all: false, labels });
			const controller = controllers.at(0);
			if (
				controllers.length !== 1
				|| !controller
				|| Object.entries(labels).some(([key, value]) => controller.labels[key] !== value)
			)
				throw new DockerServiceError("infrastructure");
			for (const [owner, paths] of ownershipGroups) {
				await this.client.prepareVolumeOwnership(
					controller.imageId,
					[...paths],
					{
						"homelab-paas.cluster": this.config.getClusterId(),
						[disposableContainerLabel]: this.config.getClusterId(),
						"homelab-paas.owner-service": options.serviceId,
						"homelab-paas.role": "volume-init",
					},
					owner,
				);
			}
		}
		return this.client.createContainer({
			name: `paas-${this.config.getClusterId()}-${options.serviceId}-${options.resourceId}-${options.spec.slice(0, 12)}${options.instanceId ? `-${options.instanceId}` : ""}`,
			image: options.imageId,
			command: options.command,
			env,
			exposedPorts: options.metrics ? [`${options.metrics.port}/tcp`] : undefined,
			volumes,
			devices: options.devices,
			supplementaryGroups: options.supplementaryGroups,
			privileged: options.privileged,
			selinuxLabeling: options.selinuxLabeling,
			hostPorts: options.hostPorts,
			limits: options.limits,
			labels: {
				...this.labels(options.serviceId),
				"homelab-paas.resource": options.resourceId,
				"homelab-paas.revision": options.revision,
				"homelab-paas.spec": options.spec,
				...(options.metrics
					? {
							"homelab-paas.metrics.scrape": "true",
							"homelab-paas.metrics.port": String(options.metrics.port),
							"homelab-paas.metrics.path": options.metrics.path ?? "/metrics",
						}
					: {}),
				...(options.metricsScraper ? { "homelab-paas.metrics-scraper": "true" } : {}),
			},
			network: this.networkName(options.serviceId),
			aliases: [options.resourceId],
			restartPolicy: "unless-stopped",
		});
	}

	private scraperEnvironment(env?: Record<string, string>): Record<string, string> {
		if (!this.metricsDiscoveryToken) throw new DockerServiceError("infrastructure");
		return {
			...env,
			PAAS_CLUSTER_ID: this.config.getClusterId(),
			PAAS_METRICS_DISCOVERY_TOKEN: this.metricsDiscoveryToken,
		};
	}

	private async resolveTelemetrySource(options: CreateResourceContainerOptions): Promise<string | undefined> {
		const mounts = options.volumes?.filter(({ hostPath }) => hostPath === telemetryClientDirectory) ?? [];
		if (!mounts.length) return undefined;
		if (
			options.serviceId !== telemetryServiceId
			|| options.resourceId !== telemetryResourceId
			|| mounts.length !== 1
			|| mounts.at(0)?.readOnly !== true
		)
			throw new DockerServiceError("infrastructure");
		const source = await this.hostPaths?.resolve(telemetryClientDirectory);
		if (!source) throw new DockerServiceError("infrastructure");
		return source;
	}

	/** Reserved dashboard sources must be read-only and resolve through the control-plane bind; failure rejects with an infrastructure error. */
	private async resolveDashboardSource(volumes: ResourceVolume[] | undefined): Promise<string | undefined> {
		if (!volumes?.some((volume) => volume.hostPath === dashboardDirectory)) return undefined;
		const writable = volumes.some((volume) => volume.hostPath === dashboardDirectory && volume.readOnly !== true);
		if (writable) throw new DockerServiceError("infrastructure");
		const resolved = await this.hostPaths?.resolve(dashboardDirectory);
		if (resolved === undefined) throw new DockerServiceError("infrastructure");
		return resolved;
	}

	async startServiceContainer(serviceId: string, containerId: string): Promise<void> {
		const container = await this.inspectServiceContainer(serviceId, containerId);
		if (!container) throw new DockerServiceError("not-found");
		await this.client.startContainer(container.id);
		if (container.labels["homelab-paas.metrics-scraper"] === "true") void this.scraperNetworking?.reconcile();
	}

	async stopServiceContainer(serviceId: string, containerId: string, timeoutSeconds: number): Promise<void> {
		const container = await this.inspectServiceContainer(serviceId, containerId);
		if (!container) return;
		try {
			await this.client.stopContainer(container.id, timeoutSeconds);
		} catch (error) {
			if (!(error instanceof DockerClientError && error.kind === "not-found")) throw error;
		}
	}

	async removeServiceContainer(serviceId: string, containerId: string, preserveImageId?: string): Promise<void> {
		const container = await this.inspectServiceContainer(serviceId, containerId);
		if (!container) return;
		try {
			await this.client.removeContainer(container.id);
		} catch (error) {
			if (!(error instanceof DockerClientError && error.kind === "not-found")) throw error;
		}
		if (container.imageId === preserveImageId || container.labels[protectedDockerLabel] === "true") return;
		const remaining = await this.client.listContainers({ all: true });
		if (remaining.some(({ imageId }) => imageId === container.imageId)) return;
		const image = await this.client.inspectImage(container.imageId);
		if (image?.id !== container.imageId || !image.metadata) return;
		const { labels, tags, digests } = image.metadata;
		const cluster = labels["homelab-paas.cluster"];
		if (
			labels[protectedDockerLabel] === "true"
			|| (cluster !== undefined && cluster !== this.config.getClusterId())
			|| tags.length > 1
			|| digests.length > 1
		)
			return;
		const tag = tags.at(0);
		const digest = digests.at(0);
		if (tag && digest && tag.slice(0, tag.lastIndexOf(":")) !== digest.slice(0, digest.indexOf("@"))) return;
		try {
			await this.client.removeImage(container.imageId);
		} catch (error) {
			if (!(error instanceof DockerClientError && ["not-found", "conflict"].includes(error.kind))) throw error;
		}
	}

	private async inspectInfrastructureContainer(role: "control-plane" | "envoy"): Promise<DockerContainerDetails> {
		const labels = { "homelab-paas.cluster": this.config.getClusterId(), "homelab-paas.role": role };
		const candidates = await this.client.listContainers({ all: false, labels });
		const candidate = candidates.at(0);
		if (
			candidates.length !== 1
			|| !candidate
			|| Object.entries(labels).some(([key, value]) => candidate.labels[key] !== value)
		)
			throw new DockerServiceError("infrastructure");
		const container = await this.client.inspectContainer(candidate.id);
		if (
			!container
			|| container.id !== candidate.id
			|| !container.running
			|| Object.entries(labels).some(([key, value]) => container.labels[key] !== value)
		)
			throw new DockerServiceError("infrastructure");
		return container;
	}

	private controlPlaneOverrides(
		effective: DockerControlPlaneConfig,
		defaults: DockerControlPlaneConfig,
		explicit: DockerControlPlaneConfig,
		identity: Labels,
	): DockerControlPlaneConfig {
		const env = this.changedSettings(effective.env, defaults.env, explicit.env);
		for (const key of Object.keys(defaults.env ?? {})) {
			if (!Object.hasOwn(effective.env ?? {}, key) && !Object.hasOwn(explicit.env ?? {}, key)) {
				env[key] = undefined;
			}
		}
		delete env["BUILD_SHA"];
		delete env["BUILD_VERSION"];

		const labels = { ...this.changedSettings(effective.labels, defaults.labels, explicit.labels), ...identity };
		delete labels["homelab-paas.revision"];

		const healthcheck = this.changedSettings<DockerHealthcheck>(
			effective.healthcheck,
			defaults.healthcheck,
			explicit.healthcheck,
		);
		const {
			env: _env,
			labels: _labels,
			healthcheck: _healthcheck,
			...settings
		} = this.changedSettings(effective, defaults, explicit);
		return {
			...settings,
			env,
			labels,
			...(Object.keys(healthcheck).length > 0 ? { healthcheck } : {}),
		};
	}

	private changedSettings<T extends object>(effective?: T, defaults?: T, explicit?: T): T {
		return {
			...Object.fromEntries(
				Object.entries(effective ?? {}).filter(
					([key, value]) => !isDeepStrictEqual(value, defaults?.[key as keyof T]),
				),
			),
			...explicit,
		} as T;
	}
}
