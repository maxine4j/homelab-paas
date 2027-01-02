import type { IngressNetwork, UiPaasReleaseTrack } from "@homelab-paas/shared-contracts";

import type { GitFileSource } from "../git/types.ts";

export interface ConfigDocument {
	value: unknown;
	revision: string;
}

export interface PlatformConfig {
	version: 1;
	releaseTrack: UiPaasReleaseTrack;
	metadata: { clusterId: string };
	ingress: { baseDomain: string; httpPort: number; httpsPort?: number; management: { network: IngressNetwork } };
	tailscale?: { authKey?: string };
	auth?: {
		github: { clientId: string; clientSecret: string; allowedUsers: string[] };
		session: { issuer: string; audience: string; signingKey: string; ttlSeconds: number };
	};
	tls?: {
		acme: { email: string };
		dns: {
			provider: "digitalocean";
			credentials: { apiToken: string };
			reconcileIngress: boolean;
			reconcileTailscale: boolean;
			publicIngressTarget?: string;
		};
	};
	git: { pollIntervalSeconds: number; operationTimeoutSeconds: number };
	reconciliation: { retryBackoffSeconds: number; maxRetryBackoffSeconds: number };
	services: Record<string, GitFileSource>;
}
export interface SecretDocument {
	revision: string;
	values: Map<string, string>;
}
