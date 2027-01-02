/** Envoy configuration values stay within the Envoy layers. */
export interface EnvoyResource {
	name: string;
	"@type": string;
	[key: string]: unknown;
}

export interface EnvoyConfiguration {
	clusters: EnvoyResource[];
	listeners: EnvoyResource[];
}

export type DiscoveryFile = "cds.yaml" | "lds.yaml" | `rds-${string}.yaml`;

export class EnvoyClientError extends Error {
	constructor(options?: ErrorOptions) {
		super("Cannot publish or confirm Envoy configuration", options);
		this.name = "EnvoyClientError";
	}
}

const drainStatsFilter = "^listener_manager\\.(total_listeners_draining|total_filter_chains_draining)$";
export const envoyDrainStatsPath = `/stats?filter=${encodeURIComponent(drainStatsFilter)}&format=json`;
