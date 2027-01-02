import { ingressNetworkSchema, resourceIdSchema, serviceIdSchema } from "@homelab-paas/shared-contracts";
import { z } from "zod";

import type { KeyValueStore } from "../../store/types.ts";
import type { IReconciliationStateStore } from "../types.ts";
import { routeBinding } from "./route-binding.ts";
import type { BoundEndpoint, Endpoint } from "./types.ts";

export interface IBoundEndpointReader {
	/** Resolves a resource hostname or current primary alias against its effective route. Rejects on unreadable state. */
	getBoundEndpoint(hostId: string, binding: string, network: Endpoint["network"]): Promise<BoundEndpoint | undefined>;
}

/** Desired endpoints, including changes whose publication outcome is uncertain. */
export interface IEndpointsStore extends IBoundEndpointReader {
	/** Effective routes exclude paused services; pause-state read failures reject the whole snapshot. */
	getAll(): Promise<Record<string, Endpoint>>;
	/** Withdraws moved hostnames and the former alias atomically with the pending marker. */
	beginCutover(serviceId: string, resourceIds: readonly string[], alias: boolean): Promise<void>;
	pendingCutovers(): Promise<{ service: string; routeIds: string[] }[]>;
	clearCutover(serviceId: string): Promise<void>;
	/** Undefined withdraws one resource, or all routes when given a bare service identity. */
	set(serviceId: string, endpoint: Endpoint | undefined): Promise<void>;
	/** Atomically removes the selected resource endpoints and their aliases. */
	withdrawResources(serviceId: string, resourceIds: readonly string[]): Promise<void>;
}

export class EndpointsStore implements IEndpointsStore {
	private readonly unpersisted = new Map<string, Cutover>();
	constructor(
		private readonly store: KeyValueStore<unknown>,
		private readonly listServices: () => Promise<string[]>,
		private readonly state?: IReconciliationStateStore,
	) {}

	async getBoundEndpoint(
		hostId: string,
		binding: string,
		network: Endpoint["network"],
	): Promise<BoundEndpoint | undefined> {
		const id = binding.split(";", 1).at(0);
		if (!id || !routeId.safeParse(id).success) return undefined;
		const service = id.split(".").at(1)!;
		if (hostId !== id && hostId !== service) return undefined;
		try {
			if ((await this.state?.read(service))?.paused) return undefined;
			const { routes, cutover } = await this.readService(service);
			const saved = routes[id];
			if (!saved || saved.network !== network || routeBinding(id, saved) !== binding) return undefined;
			const endpoint = this.effectiveEndpoint(id, saved, this.unpersisted.get(service) ?? cutover);
			if (!endpoint || (hostId === service && !endpoint.primary)) return undefined;
			return [id, endpoint];
		} catch (cause) {
			throw new Error("Cannot read reconciliation data; check platform state files and permissions", { cause });
		}
	}

	async getAll(): Promise<Record<string, Endpoint>> {
		try {
			const routes: Record<string, Endpoint> = {};
			for (const service of await this.listServices()) {
				if ((await this.state?.read(service))?.paused) continue;
				const { routes: saved, cutover } = await this.readService(service);
				Object.assign(routes, this.withoutRevoked(saved, this.unpersisted.get(service) ?? cutover));
			}
			return routes;
		} catch (cause) {
			throw new Error("Cannot read reconciliation data; check platform state files and permissions", { cause });
		}
	}

	async set(serviceId: string, endpoint: Endpoint | undefined): Promise<void> {
		if (!endpoint && serviceIdSchema.safeParse(serviceId).success) {
			await this.updateService(serviceId, ({ cutover }) => ({ routes: {}, cutover }));
			return;
		}
		if (!routeId.safeParse(serviceId).success) throw new Error("Invalid reconciliation route identity");
		const [resource, owner] = serviceId.split(".") as [string, string];
		if (!endpoint) return this.withdrawResources(owner, [resource]);
		await this.updateService(owner, ({ routes, cutover }) => {
			if (cutover && (cutover.resources.includes(serviceId) || (cutover.alias && endpoint.primary)))
				throw new Error("Ingress cutover is pending");
			if (endpoint.primary) {
				for (const [key, value] of Object.entries(routes)) {
					if (value.primary) routes[key] = { ...value, primary: false };
				}
			}
			routes[serviceId] = endpoint;
			return { routes, cutover };
		});
	}

	async withdrawResources(serviceId: string, resourceIds: readonly string[]): Promise<void> {
		if (
			!serviceIdSchema.safeParse(serviceId).success
			|| resourceIds.some((id) => !resourceIdSchema.safeParse(id).success)
		)
			throw new Error("Invalid reconciliation service identity");
		if (!resourceIds.length) return;
		await this.updateService(serviceId, ({ routes, cutover }) => {
			for (const resourceId of resourceIds) delete routes[`${resourceId}.${serviceId}`];
			return { routes, cutover };
		});
	}

	async beginCutover(service: string, resourceIds: readonly string[], alias: boolean): Promise<void> {
		const resources = resourceIds.map((id) => `${id}.${service}`);
		const current = await this.readService(service);
		const prior = this.unpersisted.get(service) ?? current.cutover;
		const movingResources = resources.filter((id) => current.routes[id]?.network === "internet");
		const movesAlias =
			alias
			&& Object.values(current.routes).some((endpoint) => endpoint.primary && endpoint.network === "internet");
		if (!movingResources.length && !movesAlias && !prior) return;

		const cutover = {
			resources: [...new Set([...(prior?.resources ?? []), ...movingResources])].sort(),
			alias: Boolean(prior?.alias || movesAlias),
		};
		this.unpersisted.set(service, cutover);
		await this.updateService(service, ({ routes }) => ({
			routes: this.withoutRevoked(routes, cutover),
			cutover,
		}));
		this.unpersisted.delete(service);
	}

	async pendingCutovers(): Promise<{ service: string; routeIds: string[] }[]> {
		const pending: { service: string; routeIds: string[] }[] = [];
		for (const service of await this.listServices()) {
			if (this.unpersisted.has(service)) throw new Error("Ingress withdrawal could not be persisted");
			const { cutover } = await this.readService(service);
			if (cutover)
				pending.push({ service, routeIds: [...cutover.resources, ...(cutover.alias ? [service] : [])] });
		}
		return pending;
	}

	async clearCutover(service: string): Promise<void> {
		await this.updateService(service, ({ routes }) => ({ routes, cutover: undefined }));
	}

	private withoutRevoked(routes: Record<string, Endpoint>, cutover: Cutover | undefined) {
		if (!cutover) return routes;
		return Object.fromEntries(
			Object.entries(routes).flatMap(([id, endpoint]) => {
				const effective = this.effectiveEndpoint(id, endpoint, cutover);
				return effective ? [[id, effective]] : [];
			}),
		);
	}

	private effectiveEndpoint(id: string, endpoint: Endpoint, cutover: Cutover | undefined): Endpoint | undefined {
		if (cutover?.resources.includes(id)) return undefined;
		return cutover?.alias && endpoint.primary ? { ...endpoint, primary: false } : endpoint;
	}

	private async updateService(owner: string, update: (snapshot: ServiceRoutes) => ServiceRoutes): Promise<void> {
		let current: ServiceRoutes;
		try {
			current = await this.readService(owner);
		} catch (cause) {
			throw new Error("Cannot read reconciliation data; check platform state files and permissions", { cause });
		}
		const previous = JSON.stringify(current);
		try {
			const next = snapshotSchema.parse(update(current));
			if (JSON.stringify(next) === previous) return;
			await this.store.set(`${owner}.routes`, next);
		} catch (cause) {
			throw new Error("Cannot write reconciliation data; check platform state directory permissions", { cause });
		}
	}

	private async readService(service: string): Promise<ServiceRoutes> {
		if (!serviceIdSchema.safeParse(service).success) throw new Error("Invalid route owner");
		const value = await this.store.get(`${service}.routes`);
		const { routes, cutover } =
			value === undefined ? { routes: {}, cutover: undefined } : snapshotSchema.parse(value);
		if (
			[...Object.keys(routes), ...(cutover?.resources ?? [])].some((route) => route.split(".").at(-1) !== service)
		)
			throw new Error("Route belongs to another service");
		return { routes, cutover };
	}
}
const routeId = z.string().refine((value) => {
	const parts = value.split(".");
	return (
		parts.length === 2
		&& resourceIdSchema.safeParse(parts[0]).success
		&& serviceIdSchema.safeParse(parts[1]).success
	);
});
const routesSchema = z.record(
	routeId,
	z.strictObject({
		static: z.boolean().optional(),
		address: z.union([z.ipv4(), z.ipv6()]),
		port: z.number().int().min(1).max(65535),
		healthcheckPath: z.string().startsWith("/").nullish(),
		network: ingressNetworkSchema,
		auth: z.boolean(),
		primary: z.boolean(),
	}),
);
const cutoverSchema = z.strictObject({ resources: z.array(routeId), alias: z.boolean() });
const snapshotSchema = z.strictObject({ routes: routesSchema, cutover: cutoverSchema.optional() });
type Cutover = z.infer<typeof cutoverSchema>;
type ServiceRoutes = { routes: Record<string, Endpoint>; cutover?: Cutover | undefined };
