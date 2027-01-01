import type { IngressNetwork } from "@homelab-paas/shared-contracts";

import type { PlatformIngress } from "../../ingress/types.ts";

export interface Endpoint {
	/** Uses the control-plane static listener instead of a workload container. */
	static?: boolean;
	address: string;
	port: number;
	healthcheckPath?: string | null;
	network: IngressNetwork;
	auth: boolean;
	/** Resource-scoped routes may also receive the service hostname. Legacy routes omit this. */
	primary?: boolean;
}
export interface RoutingSnapshot {
	routes: Record<string, Endpoint>;
	generation: number;
}

export interface ConfirmedIngressRoutes {
	platform?: PlatformIngress;
	routes: Record<string, Endpoint>;
	expected: ReadonlyMap<string, ReadonlyMap<string, IngressNetwork>>;
	gatewayReady: boolean;
	isCurrent(): boolean;
}
