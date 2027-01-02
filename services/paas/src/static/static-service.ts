import type { IngressNetwork } from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../config/paas-config.ts";
import type { FrontendResult } from "../frontend/frontend-service.ts";
import type { IBoundEndpointReader } from "../reconciler/networking/endpoints-store.ts";
import { workloadHostId } from "../reconciler/networking/route-binding.ts";
import type { IStaticStore } from "./static-store.ts";

export interface IStaticService {
	/** Resolves a published static hostname and decoded file path; no SPA or management fallback. */
	resolve(host: string, path: string, binding: string): Promise<FrontendResult>;
}

export class StaticService implements IStaticService {
	constructor(
		private readonly config: IPaasConfig,
		private readonly endpoints: IBoundEndpointReader,
		private readonly store: { read: IStaticStore["read"] },
		private readonly network: IngressNetwork,
	) {}
	async resolve(host: string, path: string, binding: string): Promise<FrontendResult> {
		if (
			!path.startsWith("/")
			|| path.startsWith("//")
			|| /[\0\\]/.test(path)
			|| path.split("/").some((part) => part === "." || part === "..")
		)
			return { kind: "missing" };
		const { baseDomain } = this.config.getIngressConfig();
		const id = workloadHostId(host, baseDomain, this.network);
		if (!id || !binding) return { kind: "missing" };
		const entry = await this.endpoints.getBoundEndpoint(id, binding, this.network);
		if (!entry?.[1].static) return { kind: "missing" };
		const [resourceId, serviceId] = entry[0].split(".");
		if (!resourceId || !serviceId) return { kind: "missing" };
		const file = `${path.slice(1)}${path.endsWith("/") ? "index.html" : ""}`;
		const content = await this.store.read(serviceId, resourceId, file);
		return content ? { kind: "file", path: file, content } : { kind: "missing" };
	}
}
