import type { IEnvoyService } from "../../envoy/envoy-service.ts";
import type { PlatformAdmission } from "../../ingress/platform-admission.ts";
import type { PlatformAuthority, PlatformIngress } from "../../ingress/types.ts";
import type { IEndpointsStore } from "./endpoints-store.ts";
import { routeBinding } from "./route-binding.ts";
import type { ConfirmedIngressRoutes, Endpoint, RoutingSnapshot } from "./types.ts";

export interface IRouteCleanup {
	/** Serialized removal of unconfigured service routes, followed by Envoy acceptance. */
	pruneServices(isConfigured: (serviceId: string) => boolean): Promise<RoutingSnapshot>;
	/** A queued routing mutation invalidates any earlier cleanup snapshot immediately. */
	isCurrent(generation: number): boolean;
}

export class NetworkingError extends Error {
	constructor(options?: ErrorOptions) {
		super("Cannot update service traffic routing", options);
		this.name = "NetworkingError";
	}
}

export class IngressCutoverError extends Error {
	constructor(options?: ErrorOptions) {
		super("Ingress cutover is pending route withdrawal and connection termination", options);
	}
}

export interface INetworkingService {
	/** Replace the destination only after readiness. Resolves after Envoy acceptance.
	 * Rejects with NetworkingError; publication may have occurred. Keep both containers.
	 */
	routeTo(serviceId: string, endpoint: Endpoint): Promise<void>;
	/** Stop assigning new requests before stopping containers. A bare service identity withdraws all its routes.
	 * Rejects with NetworkingError. */
	withdraw(serviceId: string): Promise<void>;
}

export interface IRouteVerifier {
	/** Startup/audit forces xDS repair and confirmation. An optional complete desired snapshot repairs persisted routing;
	 * callers must retain routes outside their supported inventory, including removed services. */
	verifyRoutes(expected?: Record<string, Endpoint>): Promise<void>;
}

export interface IIngressWithdrawal {
	/** Persists all selected endpoint removals before waiting for Envoy confirmation. */
	withdrawIngress(serviceId: string, resourceIds: readonly string[]): Promise<void>;
	isGatewayReady?(): boolean;
}

/** Serializes complete routing snapshots across services. Store desired state first
 * so uncertain publications are retried rather than silently rolled back.
 */
export class NetworkingService implements INetworkingService, IRouteVerifier, IRouteCleanup, IIngressWithdrawal {
	private pending: Promise<void> = Promise.resolve();
	private generation = 0;
	private gatewayAddress: string | undefined;
	private appliedGatewayAddress: string | undefined;
	private gatewayConfirmed = true;
	private gatewayReady = false;
	private gatewayProbe: (() => Promise<boolean>) | undefined;
	private confirmedPlatform: PlatformIngress | undefined;
	private confirmedTailnet: Record<string, Endpoint> = {};
	private confirmedRoutes: Record<string, Endpoint> | undefined;
	private dnsRevision = 0;
	private pendingDnsChanges = 0;
	private readonly dnsPolicies = new Map<string, ReadonlyMap<string, Endpoint["network"]>>();
	private readonly ingressPolicies = new Map<string, { resourceIds: readonly string[]; tailnetAlias: boolean }>();

	constructor(
		private readonly endpoints: IEndpointsStore,
		private readonly envoy: IEnvoyService,
		private readonly ingressChanged?: () => void,
		private readonly platform?: {
			admission: PlatformAdmission;
			select: (routes: Record<string, Endpoint>) => PlatformIngress;
		},
	) {}

	getLoginRoutes(): Readonly<Record<string, Endpoint>> {
		const routes = this.confirmedRoutes ?? {};
		return this.gatewayReady
			? routes
			: Object.fromEntries(Object.entries(routes).filter(([, route]) => route.network === "internet"));
	}

	getConfirmedDnsRoutes(): ConfirmedIngressRoutes | undefined {
		const revision = this.dnsRevision;
		const isCurrent = () => revision === this.dnsRevision && this.pendingDnsChanges === 0;
		if (!this.confirmedRoutes || !isCurrent()) return undefined;
		return {
			platform: this.confirmedPlatform,
			routes: structuredClone(this.confirmedRoutes),
			expected: new Map(this.dnsPolicies),
			gatewayReady: this.gatewayReady,
			isCurrent,
		};
	}

	isGatewayReady(): boolean {
		return this.gatewayReady;
	}

	tailnetServices(): string[] {
		return [...this.ingressPolicies].flatMap(([service, policy]) => (policy.resourceIds.length ? [service] : []));
	}

	async getTailnetEndpoints(): Promise<Record<string, Endpoint>> {
		if (!this.gatewayReady) return {};
		const routes = await this.endpoints.getAll();
		return Object.fromEntries(
			Object.entries(routes).flatMap(([id, endpoint]) => {
				const confirmed = this.confirmedTailnet[id];
				if (!this.gatewayReady || !confirmed || routeBinding(id, endpoint) !== routeBinding(id, confirmed))
					return [];
				return [[id, { ...endpoint, primary: Boolean(endpoint.primary && confirmed.primary) }]];
			}),
		);
	}

	setGatewayAddress(address: string | undefined, probe?: () => Promise<boolean>): Promise<void> {
		let changed = false;
		const operation = this.pending.then(async () => {
			changed = !this.gatewayConfirmed || this.appliedGatewayAddress !== address;
			this.gatewayAddress = address;
			this.gatewayProbe = probe;
			this.gatewayConfirmed = false;
			try {
				if (changed) {
					this.confirmedTailnet = {};
					this.gatewayReady = false;
					this.revokeTailnetPlatform();
					await this.publish(await this.endpoints.getAll(), true);
				}
				const ready = Boolean(address && probe && (await probe()));
				if (ready !== this.gatewayReady) {
					changed = true;
					this.gatewayReady = ready;
					if (!ready) this.revokeTailnetPlatform();
					await this.publish(await this.endpoints.getAll(), true);
				}
			} catch (error) {
				this.gatewayAddress = undefined;
				this.gatewayReady = false;
				this.revokeTailnetPlatform();
				throw error;
			}
			this.appliedGatewayAddress = address;
			this.gatewayConfirmed = true;
		});
		this.track(operation, () => changed, false);
		return operation;
	}

	prepareIngress(
		serviceId: string,
		resourceIds: readonly string[],
		tailnetAlias: boolean,
		dnsPolicy?: ReadonlyMap<string, Endpoint["network"]>,
	): Promise<void> {
		this.generation++;
		const operation = this.pending.then(async () => {
			this.ingressPolicies.set(serviceId, { resourceIds, tailnetAlias });
			try {
				await this.endpoints.beginCutover(serviceId, resourceIds, tailnetAlias);
				await this.finishCutovers(await this.endpoints.getAll());
				if (dnsPolicy) this.dnsPolicies.set(serviceId, dnsPolicy);
			} catch (cause) {
				throw new IngressCutoverError({ cause });
			}
		});
		this.track(operation);
		return operation;
	}

	routeTo(serviceId: string, endpoint: Endpoint): Promise<void> {
		return this.update(serviceId, { ...endpoint });
	}

	withdraw(serviceId: string): Promise<void> {
		return this.update(serviceId, undefined);
	}

	withdrawIngress(serviceId: string, resourceIds: readonly string[]): Promise<void> {
		this.generation++;
		const operation = this.pending.then(async () => {
			try {
				await this.endpoints.withdrawResources(serviceId, resourceIds);
				await this.publish(await this.endpoints.getAll());
			} catch (cause) {
				throw new NetworkingError({ cause });
			}
		});
		this.track(operation);
		return operation;
	}

	verifyRoutes(expected?: Record<string, Endpoint>): Promise<void> {
		this.generation++;
		const snapshot = expected && structuredClone(expected);
		const operation = this.pending.then(async () => {
			try {
				if (snapshot && !(await this.endpoints.pendingCutovers()).length) {
					for (const [id, endpoint] of Object.entries(snapshot)) {
						if (this.admissible(id, endpoint)) await this.ensureTailnetCutover(id, endpoint);
					}
					const persisted = await this.endpoints.getAll();
					for (const id of Object.keys(persisted)) {
						if (!Object.hasOwn(snapshot, id)) await this.endpoints.set(id, undefined);
					}
					for (const [id, endpoint] of Object.entries(snapshot)) {
						if (this.admissible(id, endpoint)) await this.endpoints.set(id, endpoint);
					}
				}
				let routes: Record<string, Endpoint>;
				try {
					routes = await this.endpoints.getAll();
				} catch (error) {
					// A corrupt snapshot cannot leave workloads available through a stale listener.
					await this.apply({}, true);
					throw error;
				}
				await this.publish(routes, true);
			} catch (cause) {
				throw new NetworkingError({ cause });
			}
		});
		this.track(operation);
		return operation;
	}

	isCurrent(generation: number): boolean {
		return generation === this.generation;
	}

	pruneServices(isConfigured: (serviceId: string) => boolean): Promise<RoutingSnapshot> {
		const generation = ++this.generation;
		const operation = this.pending.then(async () => {
			try {
				for (const route of Object.keys(await this.endpoints.getAll())) {
					const service = route.split(".").at(-1)!;
					if (!isConfigured(service)) await this.endpoints.set(route, undefined);
				}
				for (const service of this.dnsPolicies.keys()) {
					if (!isConfigured(service)) this.dnsPolicies.delete(service);
				}
				const routes = await this.endpoints.getAll();
				await this.publish(routes);
				return { routes, generation };
			} catch (cause) {
				throw new NetworkingError({ cause });
			}
		});
		this.track(operation);
		return operation;
	}

	private update(serviceId: string, endpoint: Endpoint | undefined): Promise<void> {
		this.generation++;
		const operation = this.pending.then(async () => {
			try {
				if (endpoint) {
					if (!this.admissible(serviceId, endpoint)) throw new IngressCutoverError();
					await this.ensureTailnetCutover(serviceId, endpoint);
				}
				await this.endpoints.set(serviceId, endpoint);
				await this.publish(await this.endpoints.getAll());
			} catch (cause) {
				throw new NetworkingError({ cause });
			}
		});
		this.track(operation);
		return operation;
	}

	private track(operation: Promise<unknown>, changed: () => boolean = () => true, invalidateOnQueue = true): void {
		this.pendingDnsChanges++;
		if (invalidateOnQueue) this.dnsRevision++;
		this.pending = operation.then(
			() => {
				this.pendingDnsChanges--;
				if (!changed()) return;
				if (!invalidateOnQueue) this.dnsRevision++;
				this.ingressChanged?.();
			},
			() => {
				this.pendingDnsChanges--;
				if (!invalidateOnQueue) this.dnsRevision++;
				this.confirmedRoutes = undefined;
			},
		);
	}

	private async finishCutovers(routes: Record<string, Endpoint>): Promise<boolean> {
		const cutovers = await this.endpoints.pendingCutovers();
		if (!cutovers.length) return false;
		await this.envoy.revokeInternetRoutes?.(cutovers.flatMap(({ routeIds }) => routeIds));
		await this.apply(routes, true);
		for (const { service } of cutovers) await this.endpoints.clearCutover(service);
		return true;
	}

	private async publish(routes: Record<string, Endpoint>, verify?: boolean): Promise<void> {
		if (!(await this.finishCutovers(routes))) await this.apply(routes, verify);
	}

	private async apply(routes: Record<string, Endpoint>, verify?: boolean): Promise<void> {
		this.confirmedRoutes = Object.fromEntries(Object.entries(this.confirmedRoutes ?? {}).flatMap(([id, old]) => {
			const next = routes[id];
			if (!next || routeBinding(id, old) !== routeBinding(id, next)) return [];
			return [[id, { ...old, primary: old.primary && next.primary }]];
		}));
		if (this.platform) await this.applyPlatform(routes, verify);
		else if (this.gatewayAddress !== undefined)
			await this.envoy.configureRoutes(routes, verify, this.gatewayAddress, this.gatewayReady);
		else if (verify) await this.envoy.configureRoutes(routes, true);
		else await this.envoy.configureRoutes(routes);
		this.confirmedTailnet = this.gatewayReady
			? Object.fromEntries(Object.entries(routes).filter(([, endpoint]) => endpoint.network === "tailscale"))
			: {};
		this.confirmedRoutes = structuredClone(routes);
	}

	private revokeTailnetPlatform(): void {
		const admission = this.platform?.admission;
		if (admission) admission.update({ publicAuth: admission.current().publicAuth });
	}

	private async applyPlatform(routes: Record<string, Endpoint>, verify = false): Promise<void> {
		const { admission, select } = this.platform!;
		const desired = select(routes);
		const current = admission.current();
		const preserve = (next: PlatformAuthority | undefined, previous: PlatformAuthority | undefined) =>
			next && previous && next.network === previous.network && next.authority === previous.authority
				? previous
				: undefined;
		const available = {
			management: this.gatewayReady ? desired.management : undefined,
			internalAuth: this.gatewayReady ? desired.internalAuth : undefined,
			publicAuth: desired.publicAuth,
		};
		const retained = {
			management: preserve(available.management, current.management),
			internalAuth: preserve(available.internalAuth, current.internalAuth),
			publicAuth: preserve(available.publicAuth, current.publicAuth),
		};
		const next = {
			management: retained.management ?? available.management,
			internalAuth: retained.internalAuth ?? available.internalAuth,
			publicAuth: retained.publicAuth ?? available.publicAuth,
		};
		admission.update(retained);
		await this.envoy.configureRoutes(routes, verify, this.gatewayAddress, this.gatewayReady, next);
		admission.update(next);
		this.confirmedPlatform = desired;
	}

	private async ensureTailnetCutover(id: string, endpoint: Endpoint): Promise<void> {
		if (endpoint.network !== "tailscale") return;
		const [resource, service] = id.split(".");
		if (!resource || !service) throw new IngressCutoverError();
		const routes = await this.endpoints.getAll();
		const oldAlias =
			endpoint.primary
			&& Object.entries(routes).some(
				([key, old]) =>
					old.network === "internet" && (key.endsWith(`.${service}`) && old.primary),
			);
		if (this.ingressPolicies.has(service) && !oldAlias && routes[id]?.network !== "internet") return;
		await this.endpoints.beginCutover(service, [resource], endpoint.primary === true);
		await this.finishCutovers(await this.endpoints.getAll());
	}

	private admissible(id: string, endpoint: Endpoint): boolean {
		const [resourceId, serviceId] = id.split(".");
		if (!resourceId || !serviceId) return false;
		const policy = this.ingressPolicies.get(serviceId);
		if (!policy) return true;
		const tailnet = policy.resourceIds.includes(resourceId);
		return (
			endpoint.network === (tailnet ? "tailscale" : "internet")
			&& !(endpoint.network === "internet" && policy.tailnetAlias && endpoint.primary)
		);
	}
}
