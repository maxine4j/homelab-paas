import type { IPaasConfig } from "../../config/paas-config.ts";
import { ingressDomain } from "../ingress-hostnames.ts";
import type { IAcmeClient } from "./acme-client.ts";
import type { Certificate } from "./types.ts";

export const ingressCertificateDomains = (baseDomain: string): string[] => [
	`*.${ingressDomain(baseDomain, "tailscale")}`,
	`*.${ingressDomain(baseDomain, "internet")}`,
];

export interface ITlsCertProvisionService {
	/** Provisions one SAN certificate for the internal and public wildcard zones. */
	provisionCert(): Promise<Certificate>;
}

export class TlsCertProvisionService implements ITlsCertProvisionService {
	constructor(
		private readonly config: IPaasConfig,
		private readonly client: IAcmeClient,
	) {}
	async provisionCert(): Promise<Certificate> {
		return this.client.provision({
			domains: this.requiredDomains(),
		});
	}
	/** Coverage required by the current effective platform configuration. */
	requiredDomains(): string[] {
		const { baseDomain } = this.config.getIngressConfig();
		return ingressCertificateDomains(baseDomain);
	}
}
