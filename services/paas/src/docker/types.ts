import type { ResourceVolume } from "@homelab-paas/shared-contracts";

/** Docker receives resolved absolute sources, never descriptor storage selectors. */
export type DockerVolume = Omit<ResourceVolume, "hostPath" | "name"> & { hostPath: string };

export type Labels = Record<string, string>;

export interface DockerImage {
	id: string;
	/** Present when Docker reports the configuration and both kinds of repository reference. */
	metadata?: { labels: Labels; tags: string[]; digests: string[] };
}

/** Raw Docker nanosecond durations. Omitted fields inherit the selected image's settings. */
export interface DockerHealthcheck {
	test?: string[];
	interval?: number;
	timeout?: number;
	startPeriod?: number;
	startInterval?: number;
	retries?: number;
}

/** Private update inputs. Environment and other runtime settings may contain secrets. */
export interface DockerControlPlaneConfig {
	command?: string[];
	entrypoint?: string[];
	env?: Record<string, string | undefined>;
	labels?: Labels;
	healthcheck?: DockerHealthcheck;
	user?: string;
	workingDirectory?: string;
	stopSignal?: string;
	stopTimeout?: number;
}

export interface DockerControlPlaneHostConfig {
	/** Docker short bind syntax, including SELinux and propagation flags. */
	binds?: string[];
	mounts?: {
		source: string;
		target: string;
		readOnly?: boolean;
		consistency?: string;
		propagation?: string;
		createMountpoint?: boolean;
		nonRecursive?: boolean;
		readOnlyNonRecursive?: boolean;
		readOnlyForceRecursive?: boolean;
	}[];
	init?: boolean;
	securityOptions?: string[];
	restartPolicy?: { name: "" | "no" | "always" | "unless-stopped" | "on-failure"; maximumRetryCount: number };
	networkMode?: string;
	nanoCpus?: number;
	memoryBytes?: number;
	readOnlyRoot?: boolean;
	privileged?: boolean;
}

export interface DockerControlPlaneEndpoint {
	id: string;
	aliases: string[];
	ipam?: { ipv4Address?: string; ipv6Address?: string; linkLocalIps?: string[] };
	gatewayPriority?: number;
}

export interface DockerControlPlaneContainer {
	id: string;
	name: string;
	imageId: string;
	imageReference: string;
	running: boolean;
	/** Docker RFC3339 timestamps with original fractional precision. */
	startedAt: string;
	health?: {
		status: "none" | "starting" | "healthy" | "unhealthy";
		probes: { completedAt: string; exitCode: number }[];
	};
	config: DockerControlPlaneConfig;
	host: DockerControlPlaneHostConfig;
	networks: Record<string, DockerControlPlaneEndpoint>;
}

export interface DockerControlPlaneImage {
	id: string;
	config: DockerControlPlaneConfig;
}

export interface CreateControlPlaneReplacementOptions {
	name: string;
	/** Pre-pulled immutable image ID or registry digest. */
	image: string;
	overrides: DockerControlPlaneConfig;
	host: DockerControlPlaneHostConfig;
	networks: Record<string, DockerControlPlaneEndpoint>;
}

export interface CreateControlPlaneUpdaterOptions {
	name: string;
	imageId: string;
	entrypoint: string[];
	args: string[];
	host: DockerControlPlaneHostConfig;
	labels: Labels;
}

export interface ClusterWorkload {
	id: string;
	serviceId: string;
}

/** Invalidation hint only; consumers must freshly inspect before repairing. */
export interface DockerEvent {
	type: "container" | "network";
	action: string;
	id: string;
	attributes: Labels;
}

export interface DockerContainer {
	id: string;
	names: string[];
	imageId: string;
	state: string;
	labels: Labels;
}

export interface DockerContainerDetails {
	createdAt?: string;
	startedAt?: string;
	healthStatus?: "none" | "starting" | "healthy" | "unhealthy";
	/** Fresh live mutable Engine settings, independent of specification labels. */
	limits?: { nanoCpus: number; memoryBytes: number };
	/** Internal mount metadata; never return wholesale in UI snapshots. */
	mounts?: { type: string; source: string; destination: string; readOnly?: boolean }[];
	/** Configured host port publications, keyed by container port and protocol. */
	portBindings?: Record<string, { address: string; port: string }[]>;
	paused?: boolean;
	restartPolicy?: string;
	/** Internal only; never serialize environment in status responses. */
	env?: Record<string, string>;
	id: string;
	imageId: string;
	running: boolean;
	labels: Labels;
	networks: Record<string, { address: string; aliases: string[] }>;
}

export interface HostPathDocker {
	listContainers(options: { all: boolean; labels: Labels }): Promise<DockerContainer[]>;
	inspectContainer(id: string): Promise<DockerContainerDetails | null>;
}

export interface DockerNetwork {
	id: string;
	name: string;
	driver: string;
	labels: Labels;
	containerIds: string[];
	internal?: boolean;
	options?: Record<string, string>;
}

export interface ServiceContainer {
	id: string;
	resourceId: string;
	revision: string;
	spec: string;
	imageId: string;
	state: string;
}

export interface TelemetryCertificatePair {
	cert: string;
	key: string;
}

export interface DockerTelemetryCredentials extends TelemetryCertificatePair {
	ca: string;
	clientFingerprint: string;
}
