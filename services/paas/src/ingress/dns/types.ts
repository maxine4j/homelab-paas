import type { IngressNetwork } from "@homelab-paas/shared-contracts";

import type { Endpoint } from "../../reconciler/networking/types.ts";

export interface DnsTuple {
	type: "A" | "AAAA" | "CNAME";
	data: string;
	ttl: number;
}

export interface ExactRecord extends DnsTuple {
	id: number;
}

export interface ZoneRecord {
	id: number;
	name: string;
	type: string;
	data: string;
	ttl: number;
}

export interface DnsOwner {
	zone: string;
	name: string;
}

export type DnsMutation =
	| { kind: "create"; after: DnsTuple }
	| { kind: "update"; id: number; after: DnsTuple }
	| { kind: "delete"; id: number };

export interface Ownership extends DnsOwner {
	records: ExactRecord[];
	baseline: DnsTuple[];
	pending?: DnsMutation;
	held: boolean;
}

export interface DnsState {
	version: 1;
	owners: Ownership[];
	actions: Record<string, "applied" | "stale" | "ineligible">;
}

export interface DnsAction extends DnsOwner {
	id: string;
	action: "adopt" | "handoff" | "resume";
	expected: ExactRecord[];
	publicBaseline?: boolean;
}

export interface IngressDnsInput {
	baseDomain: string;
	managementNetwork: IngressNetwork;
	authNetwork?: IngressNetwork;
	routes: Record<string, Endpoint>;
	expected: ReadonlyMap<string, ReadonlyMap<string, IngressNetwork>>;
	pausedOrRemoved: (serviceId: string) => boolean;
	gateway: "ready" | "disabled" | "uncertain";
	addresses: readonly string[];
	enabled: boolean;
	automatic?: boolean;
	publicIngressTarget?: string;
}

export interface IngressDnsIntent {
	publicNames: ReadonlySet<string>;
	managedNames: ReadonlySet<string>;
	autoAdopt?: boolean;
	publicDiscoveryPending?: boolean;
	target(name: string): "internet" | "withdrawn" | "hold" | DnsTuple[];
}

export interface IngressDnsSnapshot {
	intent: IngressDnsIntent;
	isCurrent(): boolean;
}
