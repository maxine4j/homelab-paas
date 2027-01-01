import { createHash } from "node:crypto";

import type {
	DashboardResource,
	ServiceDescriptor,
	StaticResource,
	WebResource,
	WorkerResource,
	IngressNetwork,
} from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../config/paas-config.ts";
import type { IGitService } from "../git/git-service.ts";
import type { IEnvironmentResolver } from "./environment-resolver.ts";
import type { IResourceRoutingPolicy } from "./networking/resource-routing-policy.ts";
import type { DescriptorDecoder, DesiredService } from "./types.ts";

export interface IDesiredInputs {
	/** Cached validated inputs for deployment/audit. Resolved secrets remain internal. Failures never return stale success. */
	read(serviceId: string): Promise<DesiredService>;
	/** Re-observes committed inputs/secrets. Returns true only when accepted desired identity changed.
	 * Throws DesiredInputError on invalid/unavailable inputs; cached success is discarded.
	 */
	refresh(serviceId: string): Promise<boolean>;
	/** Drops successful cached resolution; the next read must validate inputs again. */
	invalidate(serviceId: string): void;
}

export class DesiredInputError extends Error {
	constructor(
		readonly stage: "fetch" | "descriptor" | "capabilities" | "ingress" | "secrets",
		readonly revision: string | undefined,
		readonly resourceId: string | undefined,
		options: ErrorOptions,
	) {
		super("Cannot prepare desired service inputs", options);
	}
}

export class DesiredInputs implements IDesiredInputs {
	private readonly cache = new Map<string, { namespace: string; identity: string; value: DesiredService }>();
	private readonly descriptors = new Map<
		string,
		{ identity: string; resources: [string, DashboardResource | WebResource | WorkerResource | StaticResource][] }
	>();
	private readonly generations = new Map<string, number>();
	private readonly pending = new Map<string, Promise<DesiredService>>();

	constructor(
		private readonly routing: IResourceRoutingPolicy,
		private readonly config: IPaasConfig,
		private readonly git: IGitService,
		private readonly decode: DescriptorDecoder,
		private readonly environment: IEnvironmentResolver,
		private readonly prepareIngress?: (
			serviceId: string,
			tailnet: readonly string[],
			tailnetAlias: boolean,
			dnsPolicy: ReadonlyMap<string, IngressNetwork>,
		) => Promise<void>,
	) {}

	async read(serviceId: string): Promise<DesiredService> {
		const pending = this.pending.get(serviceId);
		if (pending) return structuredClone(await pending);
		const cached = this.cache.get(serviceId);
		if (cached?.namespace === this.namespace(serviceId)) return structuredClone(cached.value);
		return structuredClone(await this.load(serviceId));
	}

	async refresh(serviceId: string): Promise<boolean> {
		const previous = this.cache.get(serviceId)?.identity;
		this.invalidate(serviceId);
		await this.load(serviceId);
		return previous !== this.cache.get(serviceId)?.identity;
	}

	invalidate(serviceId: string): void {
		this.generations.set(serviceId, (this.generations.get(serviceId) ?? 0) + 1);
		this.cache.delete(serviceId);
		this.pending.delete(serviceId);
	}

	private async load(serviceId: string): Promise<DesiredService> {
		const generation = this.generations.get(serviceId) ?? 0;
		const namespace = this.namespace(serviceId);
		const current = () =>
			(this.generations.get(serviceId) ?? 0) === generation && this.namespace(serviceId) === namespace;
		const readCurrent = () => {
			if (this.pending.get(serviceId) === operation) this.pending.delete(serviceId);
			return this.read(serviceId);
		};
		const operation: Promise<DesiredService> = this.resolve(serviceId, namespace, current).then(
			(value) => {
				if (!current()) return readCurrent();
				this.cache.set(serviceId, { namespace, identity: this.hash([namespace, value]), value });
				return value;
			},
			(error: unknown) => {
				if (!current()) return readCurrent();
				throw error;
			},
		);
		this.pending.set(serviceId, operation);
		try {
			return await operation;
		} finally {
			if (this.pending.get(serviceId) === operation) this.pending.delete(serviceId);
		}
	}

	private async resolve(serviceId: string, namespace: string, current: () => boolean): Promise<DesiredService> {
		let stage: DesiredInputError["stage"] = "fetch";
		let revision: string | undefined;
		let resourceId: string | undefined;
		try {
			const source = this.config.getServices()[serviceId];
			if (!source) throw new Error("Service is not configured");
			const file = await this.git.fetchFile(serviceId, source);
			revision = file.revision;
			if (!current()) throw new Error("Desired inputs changed during fetch");
			const identity = this.hash([namespace, file]);
			let desired = this.descriptors.get(serviceId);
			if (desired?.identity !== identity) {
				stage = "descriptor";
				let rawPolicy: ReturnType<DesiredInputs["ingressPolicy"]> | undefined;
				const decode = () =>
					this.decode(
						file.content,
						serviceId,
						file.revision,
						this.config.getIngressConfig().baseDomain,
						(raw) => {
							rawPolicy = this.ingressPolicy(serviceId, raw);
						},
					);
				let descriptor: ServiceDescriptor;
				try {
					descriptor = decode();
				} finally {
					if (rawPolicy && this.prepareIngress) {
						stage = "ingress";
						await this.prepareIngress(
							serviceId,
							rawPolicy.tailnet,
							rawPolicy.tailnetAlias,
							rawPolicy.names,
						);
						stage = "descriptor";
					}
				}
				stage = "capabilities";
				desired = { identity, resources: this.resources(descriptor) };
				this.descriptors.set(serviceId, desired);
			}
			const blockedIngress: NonNullable<DesiredService["blockedIngress"]> = [];
			const tls = Boolean(this.config.getTlsConfig());
			const sessions = Boolean(tls && this.config.getAuthConfig());
			const resources = desired.resources.filter(([id, resource]) => {
				if (resource.type !== "web" && resource.type !== "static") return true;
				const reason =
					resource.ingress?.network === "tailscale" && !tls
						? "Tailscale ingress requires TLS"
						: resource.ingress?.auth !== false && !sessions
							? "Authenticated ingress requires platform auth and TLS"
							: undefined;
				if (reason) blockedIngress.push([id, reason]);
				return reason === undefined;
			});
			stage = "secrets";
			resourceId = resources.length === 1 ? resources.at(0)?.[0] : undefined;
			const declared = new Map(
				resources.flatMap(([, resource]) =>
					(resource.type === "static" || resource.type === "dashboard" ? [] : (resource.env ?? []))
						.filter((entry) => "secret" in entry)
						.map((entry) => [entry.name, entry] as const),
				),
			);
			const resolved = new Map(
				(await this.environment.resolve(serviceId, [...declared.values()])).map((entry) => [
					entry.name,
					entry.value,
				]),
			);
			return {
				revision,
				secrets: [...resolved.values()],
				...(blockedIngress.length ? { blockedIngress } : {}),
				resources: resources.map(([id, resource]) =>
					resource.type === "static" || resource.type === "dashboard"
						? [id, resource]
						: [
								id,
								{
									...resource,
									env: (resource.env ?? []).map((entry) => {
										const value = "value" in entry ? entry.value : resolved.get(entry.name);
										if (value === undefined)
											throw new Error(
												"Cannot resolve application secrets; open the service Secrets tab",
											);
										return { name: entry.name, value };
									}),
								},
							],
				),
			};
		} catch (cause) {
			throw new DesiredInputError(stage, revision, resourceId, { cause });
		}
	}

	private ingressPolicy(serviceId: string, descriptor: ServiceDescriptor) {
		const primary = this.routing.primaryResource(descriptor.resources);
		const tailnet: string[] = [];
		const names = new Map<string, IngressNetwork>();
		for (const [id, resource] of Object.entries(descriptor.resources)) {
			if (resource.type !== "web" && resource.type !== "static") continue;
			const network = resource.ingress?.network ?? "internet";
			names.set(`${id}.${serviceId}`, network);
			if (id === primary) names.set(serviceId, network);
			if (network === "tailscale") tailnet.push(id);
		}
		return { tailnet, tailnetAlias: primary !== undefined && tailnet.includes(primary), names };
	}

	private resources(
		descriptor: ServiceDescriptor,
	): [string, DashboardResource | WebResource | WorkerResource | StaticResource][] {
		const entries = Object.entries(descriptor.resources);
		const primary = this.routing.primaryResource(descriptor.resources);
		if (!entries.length) throw new Error("Runtime requires at least one workload resource");
		return entries.map(([id, resource]) => {
			if (resource.type === "dashboard") return [id, resource];
			if (resource.type === "static") return [id, { ...resource, primary: id === primary }];
			if (
				(resource.type !== "web" && resource.type !== "worker")
				|| (resource.type === "web" && (resource.replicas ?? 1) !== 1)
				|| resource.egress !== undefined
			)
				throw new Error("Resource requires unsupported runtime capabilities");
			return [id, resource.type === "web" ? { ...resource, primary: id === primary } : resource];
		});
	}

	private namespace(serviceId: string): string {
		return this.hash([
			this.config.getServices()[serviceId],
			this.config.getIngressConfig(),
			this.config.getAuthConfig(),
			Boolean(this.config.getTlsConfig()),
		]);
	}

	private hash(value: unknown): string {
		return createHash("sha256").update(JSON.stringify(value)).digest("hex");
	}
}
