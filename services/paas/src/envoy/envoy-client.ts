import { createHash } from "node:crypto";

import { z } from "zod";

import type { ISleep } from "../util/sleep.ts";
import { stringifyYaml } from "../util/yaml.ts";
import type { IEnvoyTransport } from "./envoy-transport.ts";
import { EnvoyClientError, type EnvoyConfiguration, type EnvoyResource } from "./types.ts";

export interface IEnvoyClient {
	/** Seed missing discovery files; preserve existing state. Rejects with EnvoyClientError. */
	bootstrap(): Promise<void>;
	/** Publish and confirm active configuration. Rejects with EnvoyClientError;
	 * publication may have occurred. Callers serialize all updates.
	 * verify bypasses remembered confirmation and repairs discovery at startup/audit.
	 */
	waitForDrain?(): Promise<void>;
	apply(configuration: EnvoyConfiguration, verify?: boolean): Promise<void>;
}

/** xDS serialization, response validation, and bounded acceptance polling. */
export class EnvoyClient implements IEnvoyClient {
	private confirmed: string | undefined;
	constructor(
		private readonly transport: IEnvoyTransport,
		private readonly sleep: ISleep,
		private readonly polling: { attempts: number; intervalMs: number; drainAttempts?: number },
	) {
		if (
			!Number.isInteger(polling.attempts)
			|| polling.attempts < 1
			|| (polling.drainAttempts !== undefined
				&& (!Number.isInteger(polling.drainAttempts) || polling.drainAttempts < 1))
			|| !Number.isFinite(polling.intervalMs)
			|| polling.intervalMs < 0
		)
			throw new EnvoyClientError();
	}

	async apply(configuration: EnvoyConfiguration, verify = false): Promise<void> {
		const identity = JSON.stringify(configuration);
		if (!verify && this.confirmed === identity) return;
		this.confirmed = undefined;
		try {
			await this.publish("cds", configuration.clusters);
			await this.publish("lds", configuration.listeners);
			this.confirmed = identity;
		} catch (cause) {
			throw new EnvoyClientError({ cause });
		}
	}

	async waitForDrain(): Promise<void> {
		const attempts = this.polling.drainAttempts ?? this.polling.attempts;
		for (let attempt = 0; attempt < attempts; attempt++) {
			const response = await this.transport.readDrainStats?.().catch(() => undefined);
			if (response?.status === 200) {
				try {
					const { stats } = drainStatsSchema.parse(JSON.parse(response.body));
					if (
						drainGauges.every(
							(name) =>
								stats.filter((stat) => stat.name === name).length === 1
								&& stats.some((stat) => stat.name === name && stat.value === 0),
						)
					)
						return;
				} catch {
					// Malformed stats cannot establish that old connections are closed.
				}
			}
			if (attempt + 1 < attempts) await this.sleep(this.polling.intervalMs);
		}
		throw new EnvoyClientError();
	}

	async bootstrap(): Promise<void> {
		try {
			const content = stringifyYaml({ version_info: "bootstrap", resources: [] });
			await this.transport.createDiscoveryFile("cds.yaml", content);
			await this.transport.createDiscoveryFile("lds.yaml", content);
		} catch (cause) {
			throw new EnvoyClientError({ cause });
		}
	}

	private async publish(kind: "cds" | "lds", resources: EnvoyResource[]): Promise<void> {
		const version = createHash("sha256").update(JSON.stringify(resources)).digest("hex");
		await this.transport.writeDiscoveryFile(`${kind}.yaml`, stringifyYaml({ version_info: version, resources }));
		const names = resources.map(({ name }) => name).sort();
		let lastFailure: unknown;
		for (let attempt = 0; attempt < this.polling.attempts; attempt++) {
			// The bootstrap starts Envoy only after the control-plane health server is up.
			const response = await this.transport.readConfigDump().catch((error: unknown) => {
				lastFailure = error;
				return undefined;
			});
			if (response) {
				lastFailure = undefined;
				if (response.status !== 200)
					throw new Error(`Envoy config dump failed: HTTP ${response.status}: ${response.body}`);
				const dump = dumpSchema.parse(JSON.parse(response.body));
				const type = kind === "cds" ? "ClustersConfigDump" : "ListenersConfigDump";
				const config = dump.configs.find(
					(entry) => entry["@type"] === `type.googleapis.com/envoy.admin.v3.${type}`,
				);
				if (config && this.accepted(kind, config, version, names)) return;
			}
			if (attempt + 1 < this.polling.attempts) await this.sleep(this.polling.intervalMs);
		}
		throw new EnvoyClientError({ cause: lastFailure });
	}

	private accepted(kind: "cds" | "lds", value: unknown, version: string, names: string[]): boolean {
		if (kind === "cds") {
			const config = clustersSchema.parse(value);
			return (
				config.version_info === version
				&& config.dynamic_warming_clusters.length === 0
				&& JSON.stringify(config.dynamic_active_clusters.map(({ cluster }) => cluster.name).sort())
					=== JSON.stringify(names)
			);
		}
		const config = listenersSchema.parse(value);
		return (
			config.version_info === version
			&& config.dynamic_listeners.every((listener) => listener.warming_state === undefined)
			&& JSON.stringify(
				config.dynamic_listeners
					.flatMap(({ active_state }) => (active_state ? [active_state.listener.name] : []))
					.sort(),
			) === JSON.stringify(names)
		);
	}
}

const drainStatsSchema = z.object({ stats: z.array(z.object({ name: z.string(), value: z.number() })) });
const drainGauges = ["listener_manager.total_listeners_draining", "listener_manager.total_filter_chains_draining"];

const dumpSchema = z.object({ configs: z.array(z.object({ "@type": z.string() }).passthrough()) });
const namedResource = z.object({ name: z.string() });
const clustersSchema = z.object({
	version_info: z.string().default(""),
	dynamic_active_clusters: z.array(z.object({ cluster: namedResource })).default([]),
	dynamic_warming_clusters: z.array(z.unknown()).default([]),
});
const listenersSchema = z.object({
	version_info: z.string().default(""),
	dynamic_listeners: z
		.array(
			z.object({
				name: z.string(),
				active_state: z.object({ listener: namedResource }).optional(),
				warming_state: z.unknown().optional(),
			}),
		)
		.default([]),
});
