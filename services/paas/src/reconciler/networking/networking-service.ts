import type { IEnvoyService } from "../../envoy/envoy-service.ts";
import type { IEndpointsStore } from "./endpoints-store.ts";
import type { Endpoint, RoutingSnapshot } from "./types.ts";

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

export interface INetworkingService {
	/** Replace the destination only after readiness. Resolves after Envoy acceptance.
	 * Rejects with NetworkingError; publication may have occurred. Keep both containers.
	 */
	routeTo(serviceId: string, endpoint: Endpoint): Promise<void>;
	/** Stop assigning new requests before stopping containers. A bare service identity withdraws all its routes.
	 * Resource withdrawal also removes unowned legacy service routes. Rejects with NetworkingError. */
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

	constructor(
		private readonly endpoints: IEndpointsStore,
		private readonly envoy: IEnvoyService,
	) {}

	setGatewayAddress(address: string | undefined): Promise<void> {
		const operation = this.pending.then(async () => {
			if (this.gatewayConfirmed && this.appliedGatewayAddress === address) return;
			this.gatewayAddress = address;
			this.gatewayConfirmed = false;
			try {
				await this.publish(await this.endpoints.getAll(), true);
			} catch (error) {
				this.gatewayAddress = undefined;
				throw error;
			}
			this.appliedGatewayAddress = address;
			this.gatewayConfirmed = true;
		});
		this.pending = operation.catch(() => {});
		return operation;
	}

	private publish(routes: Record<string, Endpoint>, verify?: boolean): Promise<void> {
		if (this.gatewayAddress !== undefined) return this.envoy.configureRoutes(routes, verify, this.gatewayAddress);
		return verify ? this.envoy.configureRoutes(routes, true) : this.envoy.configureRoutes(routes);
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
		this.pending = operation.catch(() => {});
		return operation;
	}

	verifyRoutes(expected?: Record<string, Endpoint>): Promise<void> {
		this.generation++;
		const snapshot = expected && structuredClone(expected);
		const operation = this.pending.then(async () => {
			try {
				if (snapshot) {
					const persisted = await this.endpoints.getAll();
					for (const id of Object.keys(persisted)) {
						if (!Object.hasOwn(snapshot, id)) await this.endpoints.set(id, undefined);
					}
					for (const [id, endpoint] of Object.entries(snapshot)) await this.endpoints.set(id, endpoint);
				}
				await this.publish(await this.endpoints.getAll(), true);
			} catch (cause) {
				throw new NetworkingError({ cause });
			}
		});
		this.pending = operation.catch(() => {});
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
				const routes = await this.endpoints.getAll();
				await this.publish(routes);
				return { routes, generation };
			} catch (cause) {
				throw new NetworkingError({ cause });
			}
		});
		this.pending = operation.then(
			() => {},
			() => {},
		);
		return operation;
	}

	private update(serviceId: string, endpoint: Endpoint | undefined): Promise<void> {
		this.generation++;
		const operation = this.pending.then(async () => {
			try {
				await this.endpoints.set(serviceId, endpoint);
				await this.publish(await this.endpoints.getAll());
			} catch (cause) {
				throw new NetworkingError({ cause });
			}
		});
		this.pending = operation.catch(() => {});
		return operation;
	}
}
