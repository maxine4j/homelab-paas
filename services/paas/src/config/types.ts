import type { UiPaasReleaseTrack } from "@homelab-paas/shared-contracts";

import type { GitFileSource } from "../git/types.ts";

export interface ConfigDocument {
	value: unknown;
	revision: string;
}

export interface PlatformConfig {
	releaseTrack: UiPaasReleaseTrack;
	metadata: { clusterId: string };
	ingress: { baseDomain: string };
	dns: { digitalOcean: { apiToken: string }; publicIngressTarget?: string };
	git: { pollIntervalSeconds: number; operationTimeoutSeconds: number };
	reconciliation: { retryBackoffSeconds: number; maxRetryBackoffSeconds: number };
	services: Record<string, GitFileSource>;
}
export interface SecretDocument {
	revision: string;
	values: Map<string, string>;
}
