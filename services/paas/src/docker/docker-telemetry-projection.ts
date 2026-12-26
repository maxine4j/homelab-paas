type JsonObject = Record<string, unknown>;

// Node 24 supports source text and raw JSON for lossless Docker uint64 counters.
const telemetryJson = JSON as JSON & {
	rawJSON(source: string): object;
	isRawJSON(value: unknown): boolean;
};

const object = (value: unknown): JsonObject =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};

const scalars = (value: unknown, keys: readonly string[]): JsonObject => {
	const source = object(value);
	return Object.fromEntries(
		keys.flatMap((key) => {
			const field = source[key];
			return typeof field === "string"
				|| typeof field === "number"
				|| typeof field === "boolean"
				|| telemetryJson.isRawJSON(field)
				? [[key, field]]
				: [];
		}),
	);
};

export const parseTelemetryJson = (body: string): unknown =>
	JSON.parse(body, (_key, value: unknown, context?: { source?: string }) => {
		const source = context?.source;
		return typeof value === "number" && !Number.isSafeInteger(value) && source && /^\d+$/.test(source)
			? telemetryJson.rawJSON(source)
			: value;
	});

const storageFields =
	/^(?:pool name|pool blocksize|base device size|(?:data|metadata) space (?:used|total|available)|thin pool minimum free space)$/i;

export const projectTelemetryInfo = (value: unknown): JsonObject => {
	const info = object(value);
	return {
		...scalars(info, [
			"Name",
			"ServerVersion",
			"InitBinary",
			"NCPU",
			"NFd",
			"Containers",
			"ContainersRunning",
			"ContainersStopped",
			"ContainersPaused",
			"Images",
			"NGoroutines",
			"NEventsListener",
			"MemTotal",
		]),
		DriverStatus: Array.isArray(info["DriverStatus"])
			? info["DriverStatus"].filter(
					(row: unknown) =>
						Array.isArray(row)
						&& row.length === 2
						&& typeof row.at(0) === "string"
						&& storageFields.test(row.at(0))
						&& typeof row.at(1) === "string",
				)
			: [],
	};
};

export const projectTelemetryInventory = (value: unknown): JsonObject[] => {
	if (!Array.isArray(value)) throw new Error("Invalid Docker telemetry inventory");
	return value.map((item: unknown) => {
		const container = object(item);
		const names = container["Names"];
		return {
			...scalars(container, ["Id", "Image", "State"]),
			Names: Array.isArray(names) ? names.filter((name: unknown) => typeof name === "string") : [],
			Labels: scalars(container["Labels"], [
				"homelab-paas.cluster",
				"homelab-paas.service",
				"homelab-paas.resource",
				"homelab-paas.revision",
				"homelab-paas.role",
			]),
		};
	});
};

export const projectTelemetryInspect = (value: unknown): JsonObject => {
	const inspect = object(value);
	const state = object(inspect["State"]);
	return {
		...scalars(inspect, ["RestartCount"]),
		Config: scalars(inspect["Config"], ["Tty"]),
		State: {
			...scalars(state, ["Status", "OOMKilled", "Pid", "ExitCode", "StartedAt", "FinishedAt"]),
			Health: state["Health"] ? scalars(state["Health"], ["Status", "FailingStreak"]) : undefined,
		},
	};
};

const cpu = (value: unknown, previous: boolean): JsonObject | undefined => {
	if (!value) return undefined;
	const stats = object(value);
	const usage = object(stats["cpu_usage"]);
	const perCpu = usage["percpu_usage"];
	return {
		...scalars(stats, previous ? ["system_cpu_usage"] : ["system_cpu_usage", "online_cpus"]),
		cpu_usage: {
			...scalars(usage, previous ? ["total_usage"] : ["total_usage", "usage_in_usermode", "usage_in_kernelmode"]),
			percpu_usage:
				!previous && Array.isArray(perCpu)
					? perCpu.filter((entry: unknown) => typeof entry === "number" || telemetryJson.isRawJSON(entry))
					: undefined,
		},
		throttling_data: previous
			? undefined
			: scalars(stats["throttling_data"], ["periods", "throttled_periods", "throttled_time"]),
	};
};

const memoryFields = [
	"active_anon",
	"active_file",
	"cache",
	"hierarchical_memory_limit",
	"inactive_anon",
	"inactive_file",
	"mapped_file",
	"pgfault",
	"pgmajfault",
	"pgpgin",
	"pgpgout",
	"rss",
	"rss_huge",
	"unevictable",
	"writeback",
];
const blockFields = [
	"io_service_bytes_recursive",
	"io_serviced_recursive",
	"io_queue_recursive",
	"io_service_time_recursive",
	"io_wait_time_recursive",
	"io_merged_recursive",
	"io_time_recursive",
	"sectors_recursive",
];

export const projectTelemetryStats = (value: unknown): JsonObject => {
	const stats = object(value);
	const memory = object(stats["memory_stats"]);
	const block = object(stats["blkio_stats"]);
	return {
		...scalars(stats, ["read", "preread", "os_type", "num_procs"]),
		cpu_stats: cpu(stats["cpu_stats"], false),
		precpu_stats: cpu(stats["precpu_stats"], true),
		memory_stats: stats["memory_stats"]
			? {
					...scalars(memory, [
						"usage",
						"max_usage",
						"limit",
						"failcnt",
						"commitbytes",
						"commitpeakbytes",
						"privateworkingset",
					]),
					stats: scalars(memory["stats"], [
						...memoryFields,
						...memoryFields.map((field) => `total_${field}`),
					]),
				}
			: undefined,
		networks: stats["networks"]
			? Object.fromEntries(
					Object.entries(object(stats["networks"])).map(([name, network]) => [
						name,
						scalars(network, [
							"rx_dropped",
							"rx_bytes",
							"rx_errors",
							"tx_packets",
							"tx_dropped",
							"rx_packets",
							"tx_errors",
							"tx_bytes",
						]),
					]),
				)
			: undefined,
		blkio_stats: stats["blkio_stats"]
			? Object.fromEntries(
					blockFields.flatMap((field) => {
						const entries = block[field];
						return Array.isArray(entries)
							? [
									[
										field,
										entries.map((entry: unknown) =>
											scalars(entry, ["major", "minor", "op", "value"]),
										),
									],
								]
							: [];
					}),
				)
			: undefined,
	};
};
