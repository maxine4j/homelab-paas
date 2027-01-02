import type { ResourceDevice, ResourceHostPort, ResourceLimits } from "@homelab-paas/shared-contracts";
import { z } from "zod";

import { DockerLogDecoder } from "./docker-log-decoder.ts";
import type { IDockerTransport } from "./docker-transport.ts";
import { DockerClientError } from "./errors.ts";
export { DockerClientError } from "./errors.ts";
import type {
	CreateControlPlaneReplacementOptions,
	CreateControlPlaneUpdaterOptions,
	DockerContainer,
	DockerContainerDetails,
	DockerControlPlaneConfig,
	DockerControlPlaneContainer,
	DockerControlPlaneHostConfig,
	DockerControlPlaneImage,
	DockerHealthcheck,
	DockerNetwork,
	DockerVolume,
	Labels,
} from "./types.ts";

export interface CreateContainerOptions {
	name: string;
	image: string;
	command?: string[];
	entrypoint?: string[];
	capDrop?: string[];
	noNewPrivileges?: boolean;
	tmpfs?: Record<string, string>;
	disableLogs?: boolean;
	env?: Record<string, string>;
	healthcheck?: DockerHealthcheck;
	volumes?: DockerVolume[];
	devices?: ResourceDevice[];
	supplementaryGroups?: number[];
	privileged?: boolean;
	selinuxLabeling?: boolean;
	hostPorts?: ResourceHostPort[];
	exposedPorts?: string[];
	limits?: ResourceLimits;
	labels?: Labels;
	network?: string;
	gatewayPriority?: number;
	aliases?: string[];
	restartPolicy?: "no" | "always" | "unless-stopped" | "on-failure";
}

/** Operations reject with DockerClientError. Inspections return null when absent.
 * Start/stop accept already started/stopped containers. Other missing targets
 * reject with not-found; callers decide whether absence is acceptable.
 */
export interface IDockerClient {
	createNetwork(options: {
		name: string;
		driver: string;
		labels?: Labels;
		internal?: boolean;
		options?: Record<string, string>;
	}): Promise<string>;
	inspectNetwork(id: string): Promise<DockerNetwork | null>;
	connectNetwork(networkId: string, containerId: string, aliases?: string[]): Promise<void>;
	disconnectNetwork(networkId: string, containerId: string): Promise<void>;
	removeNetwork(id: string): Promise<void>;
	listContainers(options?: { all?: boolean; labels?: Labels }): Promise<DockerContainer[]>;
	inspectContainer(id: string, timeoutMs?: number): Promise<DockerContainerDetails | null>;
	/** Private inspection for the updater. The optional deadline applies to this request only. */
	inspectControlPlane(id: string, timeoutMs?: number): Promise<DockerControlPlaneContainer | null>;
	inspectControlPlaneImage(reference: string): Promise<DockerControlPlaneImage | null>;
	/** Creates a stopped replacement. Omitted overrides inherit from the selected image. */
	createControlPlaneReplacement(options: CreateControlPlaneReplacementOptions): Promise<string>;
	/** Reserves the helper name by creating a stopped container. Start it independently. */
	createControlPlaneUpdater(options: CreateControlPlaneUpdaterOptions): Promise<string>;
	renameContainer(id: string, name: string): Promise<void>;
	/** Returns a completed tail; live follows use IDockerLogClient. */
	readContainerLogs(id: string): Promise<string>;
	/** Nonrecursively assigns source roots to owner (default 1000:1000) using a short-lived helper.
	 * The caller supplies a trusted control-plane image, writable source paths and validated numeric UID:GID.
	 * Rejects on helper failure; cleanup is attempted even after start/wait failure.
	 */
	prepareVolumeOwnership(image: string, hostPaths: string[], labels: Labels, owner?: string): Promise<void>;
	/** Bind mounts use shared SELinux labels; Docker creates missing source directories on start. */
	createContainer(options: CreateContainerOptions): Promise<string>;
	startContainer(id: string): Promise<void>;
	unpauseContainer(id: string): Promise<void>;
	/** Allows the full graceful termination timeout plus five seconds for the Engine response. */
	stopContainer(id: string, timeoutSeconds: number): Promise<void>;
	removeContainer(id: string): Promise<void>;
	/** Removes by immutable ID, including all tags. Caller must freshly verify no containers use it.
	 * Running-container conflicts still reject; stopped-container references do not prevent removal.
	 */
	removeImage(id: string): Promise<void>;
	inspectImage(reference: string): Promise<{ id: string } | null>;
	pullImage(reference: string): Promise<void>;
}

export interface IDockerPruneClient {
	/** Host-wide equivalent of system prune --all, excluding volumes. Returns reclaimed bytes.
	 * Rejects with DockerClientError; earlier deletions remain if a later prune fails.
	 */
	pruneUnused(): Promise<number>;
}

/** Docker Engine adapter; naming, ownership and deployment policy belong to callers. */
export class DockerClient implements IDockerClient, IDockerPruneClient {
	constructor(
		private readonly transport: IDockerTransport,
		private readonly elapsedNow: () => number = () => performance.now(),
	) {}

	async listNetworks(): Promise<DockerNetwork[]> {
		const response = await this.request("GET", "/networks", undefined, [200]);
		return decode(z.array(network), response.body).map((data) => ({
			id: data.Id,
			name: data.Name,
			driver: data.Driver,
			labels: data.Labels,
			containerIds: Object.keys(data.Containers ?? {}),
		}));
	}

	private async request(
		method: string,
		path: string,
		body: unknown,
		statuses: number[],
		timeoutMs?: number,
	): Promise<{ status: number; body: string; bytes?: Uint8Array }> {
		let response: { status: number; body: string; bytes?: Uint8Array };
		try {
			response = await this.transport.request(method, path, body, timeoutMs);
		} catch (cause) {
			throw new DockerClientError("unavailable", { cause });
		}
		if (!statuses.includes(response.status)) {
			throw new DockerClientError(
				response.status === 404 ? "not-found" : response.status === 409 ? "conflict" : "unavailable",
				{ cause: new Error(`Docker ${method} ${path} failed: HTTP ${response.status}: ${response.body}`) },
			);
		}
		return response;
	}

	async createNetwork(options: {
		name: string;
		driver: string;
		labels?: Labels;
		internal?: boolean;
		options?: Record<string, string>;
	}): Promise<string> {
		const response = await this.request(
			"POST",
			"/networks/create",
			{
				Name: options.name,
				Driver: options.driver,
				Labels: options.labels,
				Internal: options.internal,
				Options: options.options,
			},
			[201],
		);
		return decode(identity, response.body).Id;
	}

	async exec(
		id: string,
		command: string[],
		stdin?: string,
		timeoutMs?: number,
	): Promise<{ exitCode: number; output: string }> {
		const started = this.elapsedNow();
		const budget = (limit: number): number => {
			if (timeoutMs === undefined) return limit;
			const remaining = Math.min(limit, Math.floor(timeoutMs - (this.elapsedNow() - started)));
			if (remaining <= 0) throw new Error("Docker exec deadline expired");
			return remaining;
		};
		try {
			if (!this.transport.execStream) throw new Error("Docker exec transport is unavailable");
			const created = await this.request(
				"POST",
				`/containers/${encodeURIComponent(id)}/exec`,
				{
					Cmd: command,
					AttachStdin: stdin !== undefined,
					AttachStdout: true,
					AttachStderr: false,
					Tty: false,
				},
				[201],
				budget(4000),
			);
			const path = `/exec/${encodeURIComponent(decode(identity, created.body).Id)}`;
			const bytes = await this.transport.execStream(`${path}/start`, stdin, budget(25_000));
			const result = await this.request("GET", `${path}/json`, undefined, [200], budget(4000));
			const { ExitCode } = decode(
				z.object({ Running: z.literal(false), ExitCode: z.number().int() }),
				result.body,
			);
			const decoder = new DockerLogDecoder(1024 * 1024);
			return { exitCode: ExitCode, output: stdin === undefined ? decoder.push(bytes) + decoder.end() : "" };
		} catch {
			throw new DockerClientError("unavailable");
		}
	}

	async readContainerLogs(id: string): Promise<string> {
		const response = await this.request(
			"GET",
			`/containers/${encodeURIComponent(id)}/logs?stdout=true&stderr=true&timestamps=true&tail=200&follow=false`,
			undefined,
			[200],
		);
		if (!response.bytes) throw new DockerClientError("invalid-response");
		const decoder = new DockerLogDecoder(16 * 1024 * 1024);
		return decoder.push(response.bytes) + decoder.end();
	}

	async inspectNetwork(id: string): Promise<DockerNetwork | null> {
		const response = await this.request("GET", `/networks/${encodeURIComponent(id)}`, undefined, [200, 404]);
		if (response.status === 404) return null;
		const data = decode(network, response.body);
		return {
			id: data.Id,
			name: data.Name,
			driver: data.Driver,
			labels: data.Labels,
			containerIds: Object.keys(data.Containers ?? {}),
			...(data.Internal === undefined ? {} : { internal: data.Internal }),
			...(data.Options == null ? {} : { options: data.Options }),
		};
	}

	async connectNetwork(networkId: string, containerId: string, aliases?: string[]): Promise<void> {
		await this.request(
			"POST",
			`/networks/${encodeURIComponent(networkId)}/connect`,
			{ Container: containerId, EndpointConfig: { Aliases: aliases } },
			[200],
		);
	}

	async disconnectNetwork(networkId: string, containerId: string): Promise<void> {
		await this.request(
			"POST",
			`/networks/${encodeURIComponent(networkId)}/disconnect`,
			{ Container: containerId },
			[200],
		);
	}

	async removeNetwork(id: string): Promise<void> {
		await this.request("DELETE", `/networks/${encodeURIComponent(id)}`, undefined, [204]);
	}

	async listContainers(options: { all?: boolean; labels?: Labels } = {}): Promise<DockerContainer[]> {
		let path = `/containers/json?all=${options.all ?? false}`;
		if (options.labels) {
			const filters = { label: Object.entries(options.labels).map(([key, value]) => `${key}=${value}`) };
			path += `&filters=${encodeURIComponent(JSON.stringify(filters))}`;
		}
		const response = await this.request("GET", path, undefined, [200]);
		return decode(containers, response.body).map((data) => ({
			id: data.Id,
			names: data.Names,
			imageId: data.ImageID,
			state: data.State,
			labels: data.Labels,
		}));
	}

	async inspectContainer(id: string, timeoutMs?: number): Promise<DockerContainerDetails | null> {
		const response = await this.request(
			"GET",
			`/containers/${encodeURIComponent(id)}/json`,
			undefined,
			[200, 404],
			timeoutMs,
		);
		if (response.status === 404) return null;
		const data = decode(container, response.body);
		return {
			id: data.Id,
			imageId: data.Image,
			...(data.HostConfig
				? { limits: { nanoCpus: data.HostConfig.NanoCpus, memoryBytes: data.HostConfig.Memory } }
				: {}),
			...(data.HostConfig?.PortBindings
				? {
						portBindings: Object.fromEntries(
							Object.entries(data.HostConfig.PortBindings).map(([key, bindings]) => [
								key,
								(bindings ?? []).map(({ HostIp, HostPort }) => ({ address: HostIp, port: HostPort })),
							]),
						),
					}
				: {}),
			...(data.HostConfig?.RestartPolicy?.Name !== undefined
				? { restartPolicy: data.HostConfig.RestartPolicy.Name }
				: {}),
			...(data.Mounts
				? {
						mounts: data.Mounts.map((mount) => ({
							type: mount.Type,
							source: mount.Source,
							destination: mount.Destination,
							...(mount.RW !== undefined ? { readOnly: !mount.RW } : {}),
						})),
					}
				: {}),
			running: data.State.Running,
			...(data.State.Paused !== undefined ? { paused: data.State.Paused } : {}),
			...(data.State.Health ? { healthStatus: data.State.Health.Status } : {}),
			...(data.State.StartedAt ? { startedAt: data.State.StartedAt } : {}),
			labels: data.Config.Labels,
			...(data.Config.Env
				? {
						env: Object.fromEntries(
							data.Config.Env.map((entry) => {
								const index = entry.indexOf("=");
								return [entry.slice(0, index), entry.slice(index + 1)];
							}),
						),
					}
				: {}),
			networks: Object.fromEntries(
				Object.entries(data.NetworkSettings.Networks).map(([name, endpoint]) => [
					name,
					{ address: endpoint.IPAddress, aliases: endpoint.Aliases ?? [] },
				]),
			),
		};
	}

	async inspectControlPlane(id: string, timeoutMs?: number): Promise<DockerControlPlaneContainer | null> {
		const response = await this.request(
			"GET",
			`/containers/${encodeURIComponent(id)}/json`,
			undefined,
			[200, 404],
			timeoutMs,
		);
		if (response.status === 404) return null;
		const data = decode(controlPlaneContainer, response.body);
		const health = data.State.Health;
		return {
			id: data.Id,
			name: data.Name.slice(1),
			imageId: data.Image,
			imageReference: data.Config.Image,
			running: data.State.Running,
			startedAt: data.State.StartedAt,
			health: health
				? {
						status: health.Status,
						probes: (health.Log ?? []).map((probe) => ({
							completedAt: probe.End,
							exitCode: probe.ExitCode,
						})),
					}
				: undefined,
			config: this.readControlPlaneConfig(data.Config),
			host: this.readControlPlaneHost(data.HostConfig),
			networks: Object.fromEntries(
				Object.entries(data.NetworkSettings.Networks).map(([name, endpoint]) => [
					name,
					{
						id: endpoint.NetworkID,
						aliases: endpoint.Aliases ?? [],
						ipam: endpoint.IPAMConfig
							? {
									ipv4Address: endpoint.IPAMConfig.IPv4Address,
									ipv6Address: endpoint.IPAMConfig.IPv6Address,
									linkLocalIps: endpoint.IPAMConfig.LinkLocalIPs,
								}
							: undefined,
						gatewayPriority: endpoint.GwPriority,
					},
				]),
			),
		};
	}

	async inspectControlPlaneImage(reference: string): Promise<DockerControlPlaneImage | null> {
		const response = await this.request(
			"GET",
			`/images/${encodeURIComponent(reference)}/json`,
			undefined,
			[200, 404],
		);
		if (response.status === 404) return null;
		const data = decode(controlPlaneImage, response.body);
		return { id: data.Id, config: this.readControlPlaneConfig(data.Config) };
	}

	async createControlPlaneReplacement(options: CreateControlPlaneReplacementOptions): Promise<string> {
		const config = options.overrides;
		const response = await this.request(
			"POST",
			`/containers/create?name=${encodeURIComponent(options.name)}`,
			{
				Image: options.image,
				Entrypoint: config.entrypoint,
				Cmd: config.command,
				Env:
					config.env
					&& Object.entries(config.env).map(([key, value]) =>
						value === undefined ? key : `${key}=${value}`,
					),
				Labels: config.labels,
				Healthcheck: config.healthcheck && this.writeHealthcheck(config.healthcheck),
				User: config.user,
				WorkingDir: config.workingDirectory,
				StopSignal: config.stopSignal,
				StopTimeout: config.stopTimeout,
				HostConfig: { ...this.writeControlPlaneHost(options.host), AutoRemove: false },
				NetworkingConfig: {
					EndpointsConfig: Object.fromEntries(
						Object.entries(options.networks).map(([name, endpoint]) => [
							name,
							{
								Aliases: endpoint.aliases,
								IPAMConfig: endpoint.ipam
									? {
											IPv4Address: endpoint.ipam.ipv4Address,
											IPv6Address: endpoint.ipam.ipv6Address,
											LinkLocalIPs: endpoint.ipam.linkLocalIps,
										}
									: undefined,
								GwPriority: endpoint.gatewayPriority,
							},
						]),
					),
				},
			},
			[201],
		);
		return decode(identity, response.body).Id;
	}

	async createControlPlaneUpdater(options: CreateControlPlaneUpdaterOptions): Promise<string> {
		const response = await this.request(
			"POST",
			`/containers/create?name=${encodeURIComponent(options.name)}`,
			{
				Image: options.imageId,
				Entrypoint: options.entrypoint,
				Cmd: options.args,
				Labels: options.labels,
				Healthcheck: { Test: ["NONE"] },
				HostConfig: {
					...this.writeControlPlaneHost(options.host),
					NetworkMode: "none",
					AutoRemove: true,
					RestartPolicy: { Name: "no" },
				},
			},
			[201],
		);
		return decode(identity, response.body).Id;
	}

	async renameContainer(id: string, name: string): Promise<void> {
		await this.request(
			"POST",
			`/containers/${encodeURIComponent(id)}/rename?name=${encodeURIComponent(name)}`,
			undefined,
			[204],
		);
	}

	async createContainer(options: CreateContainerOptions): Promise<string> {
		const portBindings: Record<string, { HostIp: string; HostPort: string }[]> = {};
		for (const binding of options.hostPorts ?? []) {
			const key = `${binding.containerPort}/${binding.protocol}`;
			(portBindings[key] ??= []).push({ HostIp: binding.bindAddress, HostPort: String(binding.hostPort) });
		}
		const response = await this.request(
			"POST",
			`/containers/create?name=${encodeURIComponent(options.name)}`,
			{
				Image: options.image,
				Cmd: options.command,
				Entrypoint: options.entrypoint,
				Healthcheck: options.healthcheck ? this.writeHealthcheck(options.healthcheck) : undefined,
				Env: options.env ? Object.entries(options.env).map(([key, value]) => `${key}=${value}`) : undefined,
				Labels: options.labels,
				ExposedPorts:
					options.hostPorts?.length || options.exposedPorts?.length
						? Object.fromEntries(
								[...Object.keys(portBindings), ...(options.exposedPorts ?? [])].map((key) => [key, {}]),
							)
						: undefined,
				HostConfig: {
					...(options.privileged === true ? { Privileged: true } : {}),
					SecurityOpt: options.noNewPrivileges
						? ["no-new-privileges"]
						: options.selinuxLabeling === false
							? ["label=disable"]
							: undefined,
					CapDrop: options.capDrop,
					Tmpfs: options.tmpfs,
					LogConfig: options.disableLogs ? { Type: "none" } : undefined,
					Devices: options.devices?.map(({ hostPath, mountPath, permissions }) => ({
						PathOnHost: hostPath,
						PathInContainer: mountPath,
						CgroupPermissions: permissions ?? "rwm",
					})),
					GroupAdd: options.supplementaryGroups?.map(String),
					PortBindings: options.hostPorts?.length ? portBindings : undefined,
					Binds: options.volumes?.map(
						({ hostPath, mountPath, readOnly }) => `${hostPath}:${mountPath}:${readOnly ? "ro" : "rw"},z`,
					),
					NanoCpus: options.limits?.cpus === undefined ? undefined : Math.round(options.limits.cpus * 1e9),
					Memory: options.limits?.memoryMiB === undefined ? undefined : options.limits.memoryMiB * 1048576,
					NetworkMode: options.network,
					RestartPolicy: options.restartPolicy ? { Name: options.restartPolicy } : undefined,
				},
				NetworkingConfig: options.network
					? {
							EndpointsConfig: {
								[options.network]: { Aliases: options.aliases, GwPriority: options.gatewayPriority },
							},
						}
					: undefined,
			},
			[201],
		);
		return decode(identity, response.body).Id;
	}

	async prepareVolumeOwnership(
		image: string,
		hostPaths: string[],
		labels: Labels,
		owner = "1000:1000",
	): Promise<void> {
		if (!hostPaths.length) return;
		const response = await this.request(
			"POST",
			"/containers/create",
			{
				Image: image,
				User: "0:0",
				Entrypoint: ["chown"],
				Cmd: ["-h", owner, ...hostPaths.map((_path, index) => `/volumes/${index}`)],
				Labels: labels,
				HostConfig: {
					Binds: hostPaths.map((hostPath, index) => `${hostPath}:/volumes/${index}:rw,z`),
					NetworkMode: "none",
					ReadonlyRootfs: true,
					CapDrop: ["ALL"],
					CapAdd: ["CHOWN", "DAC_OVERRIDE"],
					SecurityOpt: ["no-new-privileges:true"],
				},
			},
			[201],
		);
		const id = decode(identity, response.body).Id;
		let failure: unknown;
		try {
			await this.startContainer(id);
			const completion = await this.request(
				"POST",
				`/containers/${encodeURIComponent(id)}/wait?condition=not-running`,
				undefined,
				[200],
				30000,
			);
			const result = decode(
				z.object({ StatusCode: z.number().int(), Error: z.object({ Message: z.string() }).optional() }),
				completion.body,
			);
			if (result.StatusCode !== 0 || result.Error?.Message) {
				let diagnostics: string;
				try {
					diagnostics = await this.readContainerLogs(id);
				} catch (cause) {
					throw new DockerClientError("unavailable", {
						cause: new Error(
							`Volume ownership helper failed: exit ${result.StatusCode}; could not read helper diagnostics`,
							{ cause },
						),
					});
				}
				throw new DockerClientError("unavailable", {
					cause: new Error(
						`Volume ownership helper failed: exit ${result.StatusCode}: ${result.Error?.Message ?? ""}\n${diagnostics}`,
					),
				});
			}
		} catch (cause) {
			failure = cause;
		}
		try {
			await this.request("DELETE", `/containers/${encodeURIComponent(id)}?force=true`, undefined, [204, 404]);
		} catch (cause) {
			throw failure
				? new DockerClientError("unavailable", {
						cause: new AggregateError([failure, cause], "Volume helper execution and cleanup failed"),
					})
				: cause;
		}
		if (failure) throw failure;
	}

	async startContainer(id: string): Promise<void> {
		await this.request("POST", `/containers/${encodeURIComponent(id)}/start`, undefined, [204, 304]);
	}

	async unpauseContainer(id: string): Promise<void> {
		await this.request("POST", `/containers/${encodeURIComponent(id)}/unpause`, undefined, [204]);
	}

	async stopContainer(id: string, timeoutSeconds: number): Promise<void> {
		await this.request(
			"POST",
			`/containers/${encodeURIComponent(id)}/stop?t=${encodeURIComponent(timeoutSeconds)}`,
			undefined,
			[204, 304],
			(timeoutSeconds + 5) * 1000,
		);
	}

	async removeContainer(id: string): Promise<void> {
		await this.request("DELETE", `/containers/${encodeURIComponent(id)}`, undefined, [204]);
	}

	async removeImage(id: string): Promise<void> {
		await this.request("DELETE", `/images/${encodeURIComponent(id)}?force=true`, undefined, [200]);
	}

	async inspectImage(reference: string): Promise<{ id: string } | null> {
		const response = await this.request(
			"GET",
			`/images/${encodeURIComponent(reference)}/json`,
			undefined,
			[200, 404],
		);
		return response.status === 404 ? null : { id: decode(identity, response.body).Id };
	}

	async pullImage(reference: string): Promise<void> {
		const response = await this.request(
			"POST",
			`/images/create?fromImage=${encodeURIComponent(reference)}`,
			undefined,
			[200],
		);
		for (const line of response.body.split("\n").filter((value) => value.trim())) {
			const event = decode(pullEvent, line);
			if (event.error !== undefined || event.errorDetail !== undefined) {
				const detail = event.errorDetail?.message;
				throw new DockerClientError("unavailable", {
					cause: new Error(
						`Docker image pull failed: ${event.error ?? detail ?? "unspecified Docker error"}`,
						{
							cause:
								event.error !== undefined && detail !== undefined && detail !== event.error
									? new Error(detail)
									: undefined,
						},
					),
				});
			}
		}
	}

	async pruneUnused(): Promise<number> {
		let reclaimedBytes = 0;
		const imageFilters = encodeURIComponent(JSON.stringify({ dangling: ["false"] }));
		for (const path of [
			"/containers/prune",
			"/networks/prune",
			`/images/prune?filters=${imageFilters}`,
			"/build/prune?all=true",
		]) {
			const response = await this.request("POST", path, undefined, [200]);
			if (path === "/networks/prune") {
				decode(z.object({ NetworksDeleted: z.array(z.string()).nullable() }), response.body);
			} else {
				reclaimedBytes += decode(
					z.object({ SpaceReclaimed: z.number().int().nonnegative() }),
					response.body,
				).SpaceReclaimed;
			}
		}
		return reclaimedBytes;
	}

	private readControlPlaneConfig(config: z.infer<typeof controlPlaneConfig>): DockerControlPlaneConfig {
		const health = config.Healthcheck;
		return {
			command: config.Cmd ?? undefined,
			entrypoint: config.Entrypoint ?? undefined,
			env: Object.fromEntries(
				(config.Env ?? []).map((entry) => {
					const index = entry.indexOf("=");
					return index < 0 ? [entry, undefined] : [entry.slice(0, index), entry.slice(index + 1)];
				}),
			),
			labels: config.Labels ?? {},
			healthcheck: health
				? {
						test: health.Test ?? undefined,
						interval: health.Interval,
						timeout: health.Timeout,
						startPeriod: health.StartPeriod,
						startInterval: health.StartInterval,
						retries: health.Retries,
					}
				: undefined,
			user: config.User || undefined,
			workingDirectory: config.WorkingDir || undefined,
			stopSignal: config.StopSignal || undefined,
			stopTimeout: config.StopTimeout ?? undefined,
		};
	}

	private readControlPlaneHost(host: z.infer<typeof controlPlaneHost>): DockerControlPlaneHostConfig {
		return {
			binds: host.Binds ?? undefined,
			mounts: host.Mounts?.map((mount) => ({
				source: mount.Source,
				target: mount.Target,
				readOnly: mount.ReadOnly,
				consistency: mount.Consistency,
				propagation: mount.BindOptions?.Propagation,
				createMountpoint: mount.BindOptions?.CreateMountpoint,
				nonRecursive: mount.BindOptions?.NonRecursive,
				readOnlyNonRecursive: mount.BindOptions?.ReadOnlyNonRecursive,
				readOnlyForceRecursive: mount.BindOptions?.ReadOnlyForceRecursive,
			})),
			init: host.Init ?? undefined,
			securityOptions: host.SecurityOpt ?? undefined,
			restartPolicy: host.RestartPolicy
				? {
						name: host.RestartPolicy.Name,
						maximumRetryCount: host.RestartPolicy.MaximumRetryCount,
					}
				: undefined,
			networkMode: host.NetworkMode,
			nanoCpus: host.NanoCpus,
			memoryBytes: host.Memory,
			readOnlyRoot: host.ReadonlyRootfs,
			privileged: host.Privileged,
		};
	}

	private writeControlPlaneHost(host: DockerControlPlaneHostConfig): object {
		return {
			Binds: host.binds,
			Mounts: host.mounts?.map((mount) => ({
				Type: "bind",
				Source: mount.source,
				Target: mount.target,
				ReadOnly: mount.readOnly,
				Consistency: mount.consistency,
				BindOptions: {
					Propagation: mount.propagation,
					CreateMountpoint: mount.createMountpoint,
					NonRecursive: mount.nonRecursive,
					ReadOnlyNonRecursive: mount.readOnlyNonRecursive,
					ReadOnlyForceRecursive: mount.readOnlyForceRecursive,
				},
			})),
			Init: host.init,
			SecurityOpt: host.securityOptions,
			RestartPolicy: host.restartPolicy
				? {
						Name: host.restartPolicy.name,
						MaximumRetryCount: host.restartPolicy.maximumRetryCount,
					}
				: undefined,
			NetworkMode: host.networkMode,
			NanoCpus: host.nanoCpus,
			Memory: host.memoryBytes,
			ReadonlyRootfs: host.readOnlyRoot,
			Privileged: host.privileged,
		};
	}

	private writeHealthcheck(health: DockerHealthcheck): object {
		return {
			Test: health.test,
			Interval: health.interval,
			Timeout: health.timeout,
			StartPeriod: health.startPeriod,
			StartInterval: health.startInterval,
			Retries: health.retries,
		};
	}
}

const identity = z.object({ Id: z.string().min(1) });
const labels = z
	.record(z.string(), z.string())
	.nullable()
	.transform((value) => value ?? {});
const containers = z.array(
	z.object({
		Id: z.string().min(1),
		Names: z.array(z.string()),
		ImageID: z.string().min(1),
		State: z.string(),
		Labels: labels,
	}),
);
const network = z.object({
	Id: z.string().min(1),
	Name: z.string(),
	Driver: z.string(),
	Internal: z.boolean().optional(),
	Options: z.record(z.string(), z.string()).nullish(),
	Labels: labels,
	Containers: z.record(z.string(), z.object({})).nullish(),
});
const container = z.object({
	Id: z.string().min(1),
	Image: z.string().min(1),
	State: z.object({
		Running: z.boolean(),
		Paused: z.boolean().optional(),
		StartedAt: z.string().optional(),
		Health: z.object({ Status: z.enum(["none", "starting", "healthy", "unhealthy"]) }).nullish(),
	}),
	HostConfig: z.object({
		NanoCpus: z.number().nonnegative(),
		Memory: z.number().nonnegative(),
		PortBindings: z
			.record(z.string(), z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable())
			.nullish(),
		RestartPolicy: z.object({ Name: z.string() }).nullish(),
	}),
	Config: z.object({ Labels: labels, Env: z.array(z.string().includes("=")).nullish() }),
	Mounts: z
		.array(
			z.object({
				Type: z.string(),
				Source: z.string().default(""),
				Destination: z.string().startsWith("/"),
				RW: z.boolean().optional(),
			}),
		)
		.optional(),
	NetworkSettings: z.object({
		Networks: z.record(
			z.string(),
			z.object({
				IPAddress: z.string(),
				Aliases: z.array(z.string()).nullable(),
			}),
		),
	}),
});
const pullEvent = z.object({
	error: z.string().optional(),
	errorDetail: z.object({ message: z.string().optional() }).optional(),
});

const immutableImageId = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const timestamp = z.iso.datetime({ offset: true });
const nonnegativeInteger = z.number().int().nonnegative();
const strings = z.array(z.string());
const healthcheckTest = strings.refine((test) => {
	const kind = test.at(0);
	return (
		test.length === 0
		|| (kind === "NONE" && test.length === 1)
		|| (kind === "CMD" && test.length >= 2 && test.at(1) !== "")
		|| (kind === "CMD-SHELL" && test.length === 2 && test.at(1) !== "")
	);
});
const controlPlaneConfig = z.object({
	Cmd: strings.nullish(),
	Entrypoint: strings.nullish(),
	Env: z.array(z.string().regex(/^[^=\0]+(?:=[\s\S]*)?$/)).nullish(),
	Labels: labels.optional(),
	User: z.string().optional(),
	WorkingDir: z.string().optional(),
	StopSignal: z.string().optional(),
	StopTimeout: z.number().int().nullish(),
	Healthcheck: z
		.object({
			Test: healthcheckTest.nullish(),
			Interval: nonnegativeInteger.optional(),
			Timeout: nonnegativeInteger.optional(),
			StartPeriod: nonnegativeInteger.optional(),
			StartInterval: nonnegativeInteger.optional(),
			Retries: nonnegativeInteger.optional(),
		})
		.nullish(),
});
const controlPlaneHost = z.object({
	Binds: z.array(z.string().regex(/^\/[^:]+:\/[^:]+(?::[^:]+)?$/)).nullish(),
	Mounts: z
		.array(
			z.object({
				Type: z.literal("bind"),
				Source: z.string().startsWith("/"),
				Target: z.string().startsWith("/"),
				ReadOnly: z.boolean().optional(),
				Consistency: z.string().optional(),
				BindOptions: z
					.object({
						Propagation: z.string().optional(),
						CreateMountpoint: z.boolean().optional(),
						NonRecursive: z.boolean().optional(),
						ReadOnlyNonRecursive: z.boolean().optional(),
						ReadOnlyForceRecursive: z.boolean().optional(),
					})
					.nullish(),
			}),
		)
		.nullish(),
	Init: z.boolean().nullish(),
	SecurityOpt: strings.nullish(),
	RestartPolicy: z
		.object({
			Name: z.enum(["", "no", "always", "unless-stopped", "on-failure"]),
			MaximumRetryCount: nonnegativeInteger,
		})
		.optional(),
	NetworkMode: z.string().optional(),
	NanoCpus: nonnegativeInteger.optional(),
	Memory: nonnegativeInteger.optional(),
	ReadonlyRootfs: z.boolean().optional(),
	Privileged: z.boolean().optional(),
});
const controlPlaneContainer = z.object({
	Id: z.string().regex(/^[0-9a-f]{64}$/),
	Name: z.string().regex(/^\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
	Image: immutableImageId,
	Config: controlPlaneConfig.extend({ Image: z.string().min(1), Labels: labels }),
	HostConfig: controlPlaneHost,
	State: z.object({
		Running: z.boolean(),
		StartedAt: timestamp,
		Health: z
			.object({
				Status: z.enum(["none", "starting", "healthy", "unhealthy"]),
				Log: z.array(z.object({ End: timestamp, ExitCode: z.number().int() })).nullable(),
			})
			.nullish(),
	}),
	NetworkSettings: z.object({
		Networks: z.record(
			z.string(),
			z.object({
				NetworkID: z.string(),
				Aliases: strings.nullish(),
				IPAMConfig: z
					.object({
						IPv4Address: z.string().optional(),
						IPv6Address: z.string().optional(),
						LinkLocalIPs: strings.optional(),
					})
					.nullish(),
				GwPriority: z.number().int().optional(),
			}),
		),
	}),
});
const controlPlaneImage = z.object({ Id: immutableImageId, Config: controlPlaneConfig });

function decode<T>(schema: z.ZodType<T>, body: string): T {
	try {
		return schema.parse(JSON.parse(body));
	} catch (cause) {
		throw new DockerClientError("invalid-response", { cause });
	}
}
