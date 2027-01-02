import type { IngressNetwork } from "@homelab-paas/shared-contracts";

export interface PlatformAuthority {
	network: IngressNetwork;
	authority: string;
	origin: string;
}

export interface PlatformIngress {
	management?: PlatformAuthority;
	internalAuth?: PlatformAuthority;
	publicAuth?: PlatformAuthority;
}
