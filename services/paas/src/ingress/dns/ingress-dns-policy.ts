import { isIP } from "node:net";

import type { IngressNetwork } from "@homelab-paas/shared-contracts";

import { authHostname, managementHostname, resourceHostnames, serviceHostname } from "../ingress-hostnames.ts";
import { isTailnetAddress, normalizeAddress } from "./record-schema.ts";
import type { DnsTuple, IngressDnsInput, IngressDnsIntent } from "./types.ts";

export interface IIngressDnsPolicy {
	project(input: IngressDnsInput): IngressDnsIntent;
}

export class IngressDnsPolicy implements IIngressDnsPolicy {
	project(input: IngressDnsInput): IngressDnsIntent {
		const base = input.baseDomain;
		const confirmed = new Map<string, IngressNetwork>([
			[managementHostname(base), "tailscale"],
			[authHostname(base, "tailscale"), "tailscale"],
		]);
		const publicAuth = authHostname(base, "internet");
		for (const [id, endpoint] of Object.entries(input.routes)) {
			const serviceId = id.split(".").at(1);
			if (!serviceId || input.pausedOrRemoved(serviceId)) continue;
			for (const hostname of resourceHostnames(id, endpoint, base)) confirmed.set(hostname, endpoint.network);
			if (endpoint.network === "internet" && endpoint.auth) confirmed.set(publicAuth, "internet");
		}

		const publicNames = new Set(
			[...confirmed].filter(([, network]) => network === "internet").map(([name]) => name),
		);
		const expectedNames = new Set<string>();
		for (const [service, names] of input.expected) {
			if (input.pausedOrRemoved(service)) continue;
			for (const [id, network] of names) {
				const name =
					id === service
						? serviceHostname(service, base, network)
						: resourceHostnames(id, { network, primary: false }, base)[0];
				expectedNames.add(name);
			}
		}

		const tailnetRecords = new Map<string, DnsTuple>();
		for (const data of input.addresses) {
			const family = isIP(data);
			if (!family || data.includes("%")) continue;
			const type = family === 4 ? "A" : "AAAA";
			const address = normalizeAddress(type, data);
			if (isTailnetAddress({ type, data: address }))
				tailnetRecords.set(address, { type, data: address, ttl: 300 });
		}
		const publicTarget = input.publicIngressTarget;
		const family = publicTarget ? isIP(publicTarget) : 0;
		const publicRecord: DnsTuple | undefined = publicTarget
			? { type: family === 4 ? "A" : family === 6 ? "AAAA" : "CNAME", data: publicTarget, ttl: 300 }
			: undefined;
		const zone = new RegExp(`^([a-z0-9-]+)\\.(?:internal|public)\\.${base.replaceAll(".", "\\.")}$`);
		return {
			publicNames,
			managedNames: new Set(confirmed.keys()),
			autoAdopt: true,
			publicDiscoveryPending: publicNames.size > 0 && !publicRecord,
			target: (name) => {
				const network = confirmed.get(name);
				if (network === "internet") return publicRecord ? [publicRecord] : "hold";
				if (network === "tailscale")
					return input.gatewayReady && tailnetRecords.size ? [...tailnetRecords.values()] : "hold";
				if (name === publicAuth) return "withdrawn";
				if (expectedNames.has(name)) return "hold";
				const service = zone.exec(name)?.[1]?.split("--").at(-1);
				return service && !input.pausedOrRemoved(service) && !input.expected.has(service)
					? "hold"
					: "withdrawn";
			},
		};
	}
}
