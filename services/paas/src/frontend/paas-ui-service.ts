import type {
	ServiceDescriptor,
	UiCluster,
	UiLogs,
	UiResource,
	UiService,
	UiServiceSummary,
	UiServiceEvent,
	UiEditableConfig,
	UiConfigUpdate,
	UiRevisionMetadata,
	UiIngressHost,
} from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../config/paas-config.ts";
import type { IDockerLogService } from "../docker/docker-log-service.ts";
import type { IGitRevisionService } from "../git/git-service.ts";
import type { IResourceHealthReader } from "../health/resource-health-service.ts";
import type { IResourceRoutingPolicy } from "../reconciler/networking/resource-routing-policy.ts";
import type { Endpoint } from "../reconciler/networking/types.ts";
import type { IServiceEventStore } from "../reconciler/service-event-store.ts";
import type { DescriptorDecoder, IReconciliationStateStore } from "../reconciler/types.ts";
import type { IResourceStatusService } from "../status/resource-status-service.ts";
import { createLogger } from "../util/logger.ts";
import { stringifyYaml } from "../util/yaml.ts";
import type { UiDocker } from "./types.ts";

export interface IPaasUiService {
	/** Read-only snapshots. Throws PaasUiError; configuration and known secrets are redacted. */
	getCluster(): Promise<UiCluster>;
	/** Delegates validation, persistence and safe response generation to the configuration service. */
	updateConfig(update: UiConfigUpdate): Promise<UiEditableConfig>;
	listServices(): Promise<UiServiceSummary[]>;
	getService(serviceId: string, tolerateDockerFailure?: boolean): Promise<UiService>;
	/** Safe service events, newest first, independent of descriptor/Docker availability. */
	getEvents(serviceId: string): Promise<UiServiceEvent[]>;
	getResource(serviceId: string, resourceId: string, snapshot?: UiService): Promise<UiResource>;
	/** Only a container belonging to the requested resource may be read. Last 200 lines. */
	getLogs(serviceId: string, resourceId: string, containerId: string): Promise<UiLogs>;
}

export interface IPaasUiLogService {
	/** Safe replacement tails for the cluster's control plane. Throws PaasUiError on unavailable infrastructure. */
	followControlPlaneLogs(receive: (logs: UiLogs) => void, signal: AbortSignal): Promise<void>;
	/** Safe replacement tails for the cluster's Envoy. Throws PaasUiError on unavailable infrastructure. */
	followIngressLogs(receive: (logs: UiLogs) => void, signal: AbortSignal): Promise<void>;
	followLogs(
		serviceId: string,
		resourceId: string,
		containerId: string,
		receive: (logs: UiLogs) => void,
		signal: AbortSignal,
	): Promise<void>;
}

export class PaasUiError extends Error {
	constructor(
		public readonly kind: "not-found" | "unavailable",
		options?: ErrorOptions,
	) {
		super(
			kind === "not-found" ? "Requested item was not found" : "Cluster data is unavailable; retry shortly",
			options,
		);
	}
}

export class PaasUiService implements IPaasUiService, IPaasUiLogService {
	private readonly log = createLogger(PaasUiService.name);
	constructor(
		private readonly routing: IResourceRoutingPolicy,
		private readonly status: IResourceStatusService,
		private readonly config: IPaasConfig,
		private readonly git: IGitRevisionService,
		private readonly decode: DescriptorDecoder,
		private readonly docker: UiDocker,
		private readonly state: IReconciliationStateStore,
		private readonly events: IServiceEventStore,
		private readonly health: IResourceHealthReader,
		private readonly logs?: IDockerLogService,
		private readonly confirmedIngress?: () => Readonly<Record<string, Endpoint>> | undefined,
	) {}

	observeIngress(serviceId: string, resource: UiResource): UiResource {
		if (!resource.ingressHosts || !this.confirmedIngress) return resource;
		const routes = this.confirmedIngress();
		const { baseDomain, httpsPort } = this.config.getIngressConfig();
		const identity = `${resource.resourceId}.${serviceId}`;
		const endpoint = routes?.[identity];
		const alias = endpoint?.primary === true;
		const hosts: UiIngressHost[] = resource.ingressHosts.filter((host) => host.kind !== "primary" || host.desired);
		if (alias && !hosts.some(({ kind }) => kind === "primary"))
			hosts.push({ kind: "primary", hostname: `${serviceId}.${baseDomain}` });
		const ingressHosts = hosts.map((host): UiIngressHost => {
			const active =
				endpoint && (host.kind === "resource" || alias)
					? {
							network: endpoint.network,
							auth: endpoint.auth,
							url:
								endpoint.network === "tailscale"
									? `https://${host.hostname}:8443`
									: this.ingressUrl(host.kind === "primary" ? serviceId : identity),
						}
					: undefined;
			return { ...host, active: endpoint?.network === "tailscale" && !httpsPort ? undefined : active };
		});
		return {
			...resource,
			ingressHosts,
			url: ingressHosts.find(({ kind }) => kind === "resource")?.active?.url,
			primaryUrl: ingressHosts.find(({ kind }) => kind === "primary")?.active?.url,
		};
	}

	observeServiceIngress(service: UiService): UiService {
		if (!this.confirmedIngress) return service;
		const resources = service.resources.map((resource) => this.observeIngress(service.serviceId, resource));
		return { ...service, resources, primaryUrl: resources.find((resource) => resource.primaryUrl)?.primaryUrl };
	}

	async followControlPlaneLogs(receive: (logs: UiLogs) => void, signal: AbortSignal): Promise<void> {
		try {
			if (!this.logs) throw new PaasUiError("unavailable");
			await this.logs.followControlPlane(
				(containerId, content) => receive({ containerId, content, tail: 200 }),
				signal,
			);
		} catch (cause) {
			if (signal.aborted) return;
			throw new PaasUiError("unavailable", { cause });
		}
	}

	async followIngressLogs(receive: (logs: UiLogs) => void, signal: AbortSignal): Promise<void> {
		try {
			if (!this.logs) throw new PaasUiError("unavailable");
			await this.logs.followIngress(
				(containerId, content) => receive({ containerId, content, tail: 200 }),
				signal,
			);
		} catch (cause) {
			if (signal.aborted) return;
			throw new PaasUiError("unavailable", { cause });
		}
	}

	async followLogs(
		serviceId: string,
		resourceId: string,
		containerId: string,
		receive: (logs: UiLogs) => void,
		signal: AbortSignal,
	): Promise<void> {
		this.assertService(serviceId);
		try {
			const containers = await this.docker.listServiceContainers(serviceId, resourceId);
			if (!containers.some((container) => container.id === containerId && container.resourceId === resourceId))
				throw new PaasUiError("not-found");
			if (!this.logs) throw new PaasUiError("unavailable");
			await this.logs.follow(
				serviceId,
				containerId,
				(content) => receive({ containerId, content, tail: 200 }),
				signal,
			);
		} catch (cause) {
			if (signal.aborted) return;
			if (cause instanceof PaasUiError) throw cause;
			throw new PaasUiError("unavailable", { cause });
		}
	}

	async getCluster(): Promise<UiCluster> {
		return {
			clusterId: this.config.getClusterId(),
			...this.config.getEditableConfig(),
		};
	}

	async getEvents(serviceId: string): Promise<UiServiceEvent[]> {
		this.assertService(serviceId);
		try {
			return (await this.events.list(serviceId)).map((event) => this.presentEvent(event));
		} catch (cause) {
			throw new PaasUiError("unavailable", { cause });
		}
	}

	async updateConfig(update: UiConfigUpdate): Promise<UiEditableConfig> {
		return this.config.updateConfig(update);
	}

	async listServices(): Promise<UiServiceSummary[]> {
		try {
			return await Promise.all(
				Object.keys(this.config.getServices())
					.sort()
					.map(async (serviceId) => {
						const snapshot = await this.serviceSnapshot(serviceId, true, true);
						return {
							serviceId,
							sync: snapshot.sync,
							health: snapshot.health,
							description: snapshot.description,
							primaryUrl: snapshot.primaryUrl,
							desiredRevision: snapshot.desiredRevision,
							activeRevision: snapshot.activeRevision,
							activeRevisionMetadata: snapshot.activeRevisionMetadata,
							desiredRevisionMetadata: snapshot.desiredRevisionMetadata,
							failures: snapshot.failures,
							retryAt: snapshot.retryAt,
						};
					}),
			);
		} catch (cause) {
			throw new PaasUiError("unavailable", { cause });
		}
	}

	getService(serviceId: string, tolerateDockerFailure = false): Promise<UiService> {
		return this.serviceSnapshot(serviceId, true, tolerateDockerFailure);
	}

	async getResource(serviceId: string, resourceId: string, snapshot?: UiService): Promise<UiResource> {
		this.assertService(serviceId);
		if (snapshot && snapshot.serviceId !== serviceId) throw new PaasUiError("not-found");
		const resource = (snapshot ?? (await this.serviceSnapshot(serviceId, false))).resources.find(
			(resource) => resource.resourceId === resourceId,
		);
		if (!resource) throw new PaasUiError("not-found");
		try {
			const containers = await Promise.all(
				resource.containers.map(async (container) => {
					const details = await this.docker.inspectServiceContainer(serviceId, container.id);
					return {
						...container,
						state: details ? container.state : "missing",
						running: details?.running,
						networks: details?.networks,
					};
				}),
			);
			const health =
				resource.type === "static" || resource.type === "dashboard" || resource.health === "Paused"
					? resource.health
					: this.health.refineStatus(resource.health, containers);
			const sync =
				resource.sync !== "Unknown"
				&& (health === "Missing" || containers.some(({ state }) => state === "missing"))
					? "OutOfSync"
					: resource.sync;
			return { ...resource, sync, health, containers };
		} catch (cause) {
			throw new PaasUiError("unavailable", { cause });
		}
	}

	async getLogs(serviceId: string, resourceId: string, containerId: string): Promise<UiLogs> {
		this.assertService(serviceId);
		try {
			const containers = await this.docker.listServiceContainers(serviceId, resourceId);
			if (!containers.some((container) => container.id === containerId && container.resourceId === resourceId))
				throw new PaasUiError("not-found");
			const content = await this.docker.readServiceContainerLogs(serviceId, containerId);
			return { containerId, content, tail: 200 };
		} catch (error) {
			if (error instanceof PaasUiError) throw error;
			throw new PaasUiError("unavailable", { cause: error });
		}
	}

	private async serviceSnapshot(
		serviceId: string,
		includeRevisionMetadata: boolean,
		tolerateDockerFailure = false,
	): Promise<UiService> {
		this.assertService(serviceId);
		try {
			let dockerAvailable = true;
			const [state, containers, file] = await Promise.all([
				this.state.read(serviceId),
				this.docker.listServiceContainers(serviceId).catch((err: unknown) => {
					if (!tolerateDockerFailure) throw err;
					this.log.error({ err, serviceId }, "Cannot observe management service containers");
					dockerAvailable = false;
					return [];
				}),
				this.descriptor(serviceId),
			]);
			const resources = file?.descriptor.resources ?? {};
			const primary = this.routing.primaryResource(resources);
			const internetResources = new Set(
				Object.entries(resources).flatMap(([id, resource]) =>
					(resource.type === "web" || resource.type === "static") && resource.ingress?.network !== "tailscale"
						? [id]
						: [],
				),
			);
			const secrets = this.secrets(file?.descriptor);
			const metadata = includeRevisionMetadata
				? await this.revisionMetadata(
						serviceId,
						[
							state?.activeRevision,
							file?.revision ?? (tolerateDockerFailure ? state?.desiredRevision : undefined),
						],
						secrets,
					)
				: new Map<string, UiRevisionMetadata>();
			const ids = [
				...new Set([...Object.keys(resources), ...containers.map((container) => container.resourceId)]),
			].sort();
			const observedResources = await Promise.all(
				ids.map(async (resourceId): Promise<UiResource> => ({
					resourceId,
					sync: dockerAvailable
						? await this.status.getSync({
								serviceId,
								resourceId,
								revision: file?.revision,
								descriptorAvailable: Boolean(file),
								resource:
									resources[resourceId]?.type === "web"
										? {
												...resources[resourceId],
												primary: resourceId === primary,
											}
										: resources[resourceId],
								containers: containers.filter((container) => container.resourceId === resourceId),
							})
						: "Unknown",
					health: state?.paused
						? "Paused"
						: dockerAvailable
							? this.health.getStatus(
									serviceId,
									resourceId,
									containers.filter((container) => container.resourceId === resourceId),
								)
							: "Unknown",
					url: internetResources.has(resourceId) ? this.ingressUrl(`${resourceId}.${serviceId}`) : undefined,
					primaryUrl:
						resourceId === primary && internetResources.has(resourceId)
							? this.ingressUrl(serviceId)
							: undefined,
					type: resources[resourceId]?.type ?? "unknown",
					config: resources[resourceId] ? this.config.sanitize(resources[resourceId]) : undefined,
					configYaml: resources[resourceId]
						? stringifyYaml(this.config.sanitize(resources[resourceId]))
						: undefined,
					containers: containers
						.filter((container) => container.resourceId === resourceId)
						.map((container) => ({
							id: container.id,
							resourceId: container.resourceId,
							imageId: container.imageId,
							state: container.state,
							revision: container.revision,
						})),
				})),
			);

			if (this.confirmedIngress) {
				const { baseDomain } = this.config.getIngressConfig();
				for (const observed of observedResources) {
					const resource = resources[observed.resourceId];
					if (resource?.type !== "web" && resource?.type !== "static") continue;
					const desired = {
						network: resource.ingress?.network ?? "internet",
						auth: resource.ingress?.auth ?? true,
					} as const;
					observed.ingressHosts = [
						{ kind: "resource", hostname: `${observed.resourceId}.${serviceId}.${baseDomain}`, desired },
					];
					if (observed.resourceId === primary)
						observed.ingressHosts.push({
							kind: "primary",
							hostname: `${serviceId}.${baseDomain}`,
							desired,
						});
				}
			}
			return this.observeServiceIngress({
				serviceId,
				...this.status.aggregate(observedResources),
				...(state?.paused
					? {
							health: "Paused" as const,
							...(file && file.revision !== state.activeRevision ? { sync: "OutOfSync" as const } : {}),
						}
					: {}),
				description:
					file?.descriptor.metadata.description === undefined
						? undefined
						: this.config.redact(file.descriptor.metadata.description, secrets),
				primaryUrl:
					primary !== undefined && internetResources.has(primary) ? this.ingressUrl(serviceId) : undefined,
				desiredRevision: file?.revision ?? state?.desiredRevision,
				activeRevision: state?.activeRevision,
				failures: state?.failures,
				retryAt: state?.retryAt,
				source: this.config.sanitize(this.config.getServices()[serviceId], secrets),
				descriptorRevision: file?.revision,
				activeRevisionMetadata: state?.activeRevision ? metadata.get(state.activeRevision) : undefined,
				descriptorRevisionMetadata: file ? metadata.get(file.revision) : undefined,
				desiredRevisionMetadata: metadata.get(file?.revision ?? state?.desiredRevision ?? ""),
				descriptorStatus: file ? "available" : "unavailable",
				descriptor: file ? this.config.sanitize(file.descriptor) : undefined,
				descriptorYaml: file ? stringifyYaml(this.config.sanitize(file.descriptor)) : undefined,
				resources: observedResources,
			});
		} catch (error) {
			if (error instanceof PaasUiError) throw error;
			throw new PaasUiError("unavailable", { cause: error });
		}
	}

	private presentEvent(event: UiServiceEvent): UiServiceEvent {
		if (!event.diagnostics) return event;
		try {
			const diagnostic: unknown = JSON.parse(event.diagnostics);
			if (!diagnostic || typeof diagnostic !== "object" || Array.isArray(diagnostic)) return event;
			if (!("context" in diagnostic) || "contextYaml" in diagnostic) return event;
			const { context, ...details } = diagnostic;
			const yaml = stringifyYaml(context);
			const serialize = (length: number): string =>
				JSON.stringify({
					...details,
					contextYaml: length === yaml.length ? yaml : `${yaml.slice(0, length)}\n[truncated]`,
				});
			if (Buffer.byteLength(JSON.stringify(serialize(0))) > 32768) return event;
			let start = 0;
			let end = yaml.length;
			while (start < end) {
				const middle = Math.ceil((start + end) / 2);
				if (Buffer.byteLength(JSON.stringify(serialize(middle))) <= 32768) start = middle;
				else end = middle - 1;
			}
			return { ...event, diagnostics: serialize(start) };
		} catch {
			return event;
		}
	}

	private assertService(serviceId: string): void {
		if (!Object.hasOwn(this.config.getServices(), serviceId)) throw new PaasUiError("not-found");
	}

	private ingressUrl(identity: string): string {
		const { baseDomain, httpPort, httpsPort } = this.config.getIngressConfig();
		const secure = httpsPort !== undefined;
		const port = httpsPort ?? httpPort;
		return `${secure ? "https" : "http"}://${identity}.${baseDomain}${port === (secure ? 443 : 80) ? "" : `:${port}`}`;
	}

	private async descriptor(
		serviceId: string,
	): Promise<{ revision: string; descriptor: ServiceDescriptor } | undefined> {
		try {
			const file = await this.git.fetchFile(serviceId, this.config.getServices()[serviceId]!);
			return {
				revision: file.revision,
				descriptor: this.decode(
					file.content,
					serviceId,
					file.revision,
					this.config.getIngressConfig().baseDomain,
				),
			};
		} catch (err) {
			this.log.error({ err, serviceId }, "Cannot load management UI descriptor");
			return undefined;
		}
	}

	private async revisionMetadata(
		serviceId: string,
		revisions: (string | undefined)[],
		secrets: string[],
	): Promise<Map<string, UiRevisionMetadata>> {
		const metadata = new Map<string, UiRevisionMetadata>();
		for (const revision of new Set(revisions)) {
			if (!revision) continue;
			try {
				const commit = await this.git.readCommit(serviceId, this.config.getServices()[serviceId]!, revision);
				metadata.set(revision, {
					authorName: this.config.redact(commit.authorName, secrets),
					authoredAt: commit.authoredAt,
					message: this.config.redact(commit.message, secrets),
				});
			} catch (err) {
				this.log.error({ err, serviceId, revision }, "Cannot load management UI revision metadata");
			}
		}
		return metadata;
	}

	private secrets(descriptor?: ServiceDescriptor): string[] {
		const secrets: string[] = [];
		for (const resource of Object.values(descriptor?.resources ?? {})) {
			if ("env" in resource)
				for (const entry of resource.env ?? []) if ("value" in entry) secrets.push(entry.value);
		}
		return secrets.filter((value): value is string => Boolean(value)).sort((a, b) => b.length - a.length);
	}
}
