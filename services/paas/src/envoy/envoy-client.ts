import { createHash } from "node:crypto";

import { z } from "zod";

import { envoyDirectory } from "../store/platform-paths.ts";
import type { ISleep } from "../util/sleep.ts";
import { stringifyYaml } from "../util/yaml.ts";
import type { IEnvoyTransport } from "./envoy-transport.ts";
import { type DiscoveryFile, EnvoyClientError, type EnvoyConfiguration, type EnvoyResource } from "./types.ts";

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
			const routes: EnvoyResource[] = [];
			const listeners = configuration.listeners.map((listener) => this.extractRoutes(listener, routes));
			await this.publish("cds", configuration.clusters);
			// A new listener needs its route file to finish warming.
			const versions = new Map<string, string>();
			for (const route of routes) versions.set(route.name, await this.write(`rds-${route.name}.yaml`, [route]));
			await this.publish("lds", listeners);
			if (versions.size) {
				await this.confirm("RoutesConfigDump", (value) => {
					const { dynamic_route_configs: active } = routesSchema.parse(value);
					return [...versions].every(([name, version]) =>
						active.some((route) => route.route_config.name === name && route.version_info === version),
					);
				});
			}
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
		const version = await this.write(`${kind}.yaml`, resources);
		const names = resources.map(({ name }) => name).sort();
		await this.confirm(kind === "cds" ? "ClustersConfigDump" : "ListenersConfigDump", (config) =>
			this.accepted(kind, config, version, names),
		);
	}

	private async write(file: DiscoveryFile, resources: EnvoyResource[]): Promise<string> {
		const version = createHash("sha256").update(JSON.stringify(resources)).digest("hex");
		await this.transport.writeDiscoveryFile(file, stringifyYaml({ version_info: version, resources }));
		return version;
	}

	private async confirm(type: string, accepted: (config: unknown) => boolean): Promise<void> {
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
				const config = dump.configs.find(
					(entry) => entry["@type"] === `type.googleapis.com/envoy.admin.v3.${type}`,
				);
				if (config && accepted(config)) return;
			}
			if (attempt + 1 < this.polling.attempts) await this.sleep(this.polling.intervalMs);
		}
		throw new EnvoyClientError({ cause: lastFailure });
	}

	private extractRoutes(listener: EnvoyResource, routes: EnvoyResource[]): EnvoyResource {
		const config = listenerFiltersSchema.parse(listener);
		if (!config.filter_chains) return listener;
		return {
			...listener,
			filter_chains: config.filter_chains.map((chain) => ({
				...chain,
				filters: chain.filters.map((filter) => {
					if (!filter.typed_config?.route_config) return filter;
					const { route_config, ...typedConfig } = filter.typed_config;
					routes.push({
						...route_config,
						"@type": "type.googleapis.com/envoy.config.route.v3.RouteConfiguration",
					});
					return {
						...filter,
						typed_config: {
							...typedConfig,
							rds: {
								route_config_name: route_config.name,
								config_source: {
									resource_api_version: "V3",
									path_config_source: {
										path: `${envoyDirectory}/rds-${route_config.name}.yaml`,
									},
								},
							},
						},
					};
				}),
			})),
		};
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
		// Envoy omits the LDS version from a listener dump with no dynamic listeners.
		const hasVersion = config.version_info === version || (names.length === 0 && config.version_info === "");
		return (
			hasVersion
			&& (names.length > 0 || config.static_listeners.length === 0)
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
const listenerFiltersSchema = z.object({
	filter_chains: z
		.array(
			z.looseObject({
				filters: z.array(
					z.looseObject({
						typed_config: z
							.looseObject({
								route_config: z
									.looseObject({
										name: z.enum([
											"redirect",
											"https",
											"tailscale",
											"tailscale-redirect",
											"services",
										]),
									})
									.optional(),
							})
							.optional(),
					}),
				),
			}),
		)
		.optional(),
});
const routesSchema = z.object({
	dynamic_route_configs: z
		.array(
			z.object({
				version_info: z.string(),
				route_config: namedResource,
			}),
		)
		.default([]),
});
const clustersSchema = z.object({
	version_info: z.string().default(""),
	dynamic_active_clusters: z.array(z.object({ cluster: namedResource })).default([]),
	dynamic_warming_clusters: z.array(z.unknown()).default([]),
});
const listenersSchema = z.object({
	version_info: z.string().default(""),
	static_listeners: z.array(z.unknown()).default([]),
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
