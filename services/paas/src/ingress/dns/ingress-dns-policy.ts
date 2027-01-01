import { isIP } from "node:net";

import { authHostname, resourceHostnames } from "../ingress-hostnames.ts";
import { normalizeAddress } from "./record-schema.ts";
import type { DnsTuple, IngressDnsInput, IngressDnsIntent } from "./types.ts";

export interface IIngressDnsPolicy {
	project(input: IngressDnsInput): IngressDnsIntent;
}

export class IngressDnsPolicy implements IIngressDnsPolicy {
	project(input: IngressDnsInput): IngressDnsIntent {
		const base = input.baseDomain.toLowerCase();
		const confirmed = new Map(
			Object.entries(input.routes).flatMap(([id, endpoint]) =>
				resourceHostnames(id, endpoint, base).map((name) => [name, endpoint.network] as const),
			),
		);
		confirmed.set(base, input.managementNetwork);
		const auth = authHostname(base);
		if (input.authNetwork) confirmed.set(auth, input.authNetwork);
		const publicNames = new Set(
			[...confirmed].filter(([, network]) => network === "internet").map(([name]) => name),
		);
		for (const [service, names] of input.expected) {
			if (input.pausedOrRemoved(service)) continue;
			for (const [id, network] of names) {
				if (network === "internet" && !confirmed.has(`${id}.${base}`)) publicNames.add(`${id}.${base}`);
			}
		}
		const protectedNames = new Set(
			input.enabled && input.gateway !== "disabled"
				? [...confirmed]
						.filter(
							([name, network]) =>
								network === "tailscale"
								&& (input.gateway === "ready" || (name !== base && name !== auth)),
						)
						.map(([name]) => name)
				: [],
		);
		const byAddress = new Map<string, DnsTuple>();
		for (const data of input.addresses) {
			const family = isIP(data);
			if (!family || data.includes("%")) continue;
			const type = family === 4 ? "A" : "AAAA";
			const address = normalizeAddress(type, data);
			byAddress.set(address, { type, data: address, ttl: 300 });
		}
		const records = [...byAddress.values()];
		return {
			publicNames,
			protectedNames,
			target: (name) => {
				const network = confirmed.get(name);
				if (network === "internet") return "internet";
				if (
					network === "tailscale"
					&& (name === base || name === auth)
					&& input.enabled
					&& input.gateway !== "ready"
				)
					return "hold";
				if (!input.enabled || input.gateway === "disabled") return "withdrawn";
				if (!name.endsWith(`.${base}`) && name !== base) return "withdrawn";
				const id = name.slice(0, -(base.length + 1));
				const service = id.split(".").at(-1)!;
				const desired = input.expected.get(service);
				if (network === "tailscale") {
					if (desired && desired.get(id) !== "tailscale") return "hold";
					return input.gateway === "ready" && records.length ? records : "hold";
				}
				if (input.pausedOrRemoved(service)) return "withdrawn";
				return !desired || desired.has(id) ? "hold" : "withdrawn";
			},
		};
	}
}
