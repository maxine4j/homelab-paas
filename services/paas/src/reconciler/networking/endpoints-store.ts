import { z } from "zod";

import type { KeyValueStore } from "../../store/types.ts";
import type { IReconciliationStateStore } from "../types.ts";
import type { Endpoint } from "./types.ts";

/** Desired endpoints, including changes whose publication outcome is uncertain. */
export interface IEndpointsStore {
	/** Effective routes exclude paused services; pause-state read failures reject the whole snapshot. */
	getAll(): Promise<Record<string, Endpoint>>;
	/** Withdraws moved hostnames and the former alias atomically with the pending marker. */
	beginCutover(serviceId: string, resourceIds: readonly string[], alias: boolean): Promise<void>;
	pendingCutovers(): Promise<{ service: string; routeIds: string[] }[]>;
	clearCutover(serviceId: string): Promise<void>;
	/** Undefined withdraws one resource, or all routes when given a bare service identity. */
	set(serviceId: string, endpoint: Endpoint | undefined): Promise<void>;
	/** Atomically removes the selected resource endpoints, their primary markers and any unowned legacy alias. */
	withdrawResources(serviceId: string, resourceIds: readonly string[]): Promise<void>;
}

export class EndpointsStore implements IEndpointsStore {
	private readonly unpersisted = new Map<string, Cutover>();
	constructor(
		private readonly store: KeyValueStore<unknown>,
		private readonly listServices: () => Promise<string[]>,
		private readonly state?: IReconciliationStateStore,
	) {}

	async getAll(): Promise<Record<string, Endpoint>> {
		try {
			const routes: Record<string, Endpoint> = {};
			for (const service of await this.listServices()) {
				if ((await this.state?.read(service))?.paused) continue;
				const { routes: saved, cutover } = await this.readService(service);
				Object.assign(routes, this.withoutRevoked(saved, this.unpersisted.get(service) ?? cutover, service));
			}
			return routes;
		} catch (cause) {
			throw new Error("Cannot read reconciliation data; check platform state files and permissions", { cause });
		}
	}

	async set(serviceId: string, endpoint: Endpoint | undefined): Promise<void> {
		if (!routeId.safeParse(serviceId).success) throw new Error("Invalid reconciliation service identity");
		const owner = serviceId.split(".").at(-1)!;
		const service = serviceId.split(".").at(1);
		if (service && !endpoint) return this.withdrawResources(service, [serviceId.split(".")[0]!]);
		await this.updateService(owner, ({ routes, cutover }) => {
			if (
				endpoint
				&& cutover
				&& (cutover.resources.includes(serviceId)
					|| (cutover.alias && (endpoint.primary || serviceId === owner)))
			)
				throw new Error("Ingress cutover is pending");
			if (!endpoint) return { routes: {}, cutover };
			if (service && endpoint.primary) {
				delete routes[service];
				for (const [key, value] of Object.entries(routes)) {
					if (key.split(".").at(1) === service && value.primary) routes[key] = { ...value, primary: false };
				}
			}
			routes[serviceId] = endpoint;
			return { routes, cutover };
		});
	}

	async withdrawResources(serviceId: string, resourceIds: readonly string[]): Promise<void> {
		if (!id.safeParse(serviceId).success || resourceIds.some((resourceId) => !id.safeParse(resourceId).success))
			throw new Error("Invalid reconciliation service identity");
		if (!resourceIds.length) return;
		await this.updateService(serviceId, ({ routes, cutover }) => {
			// Legacy routes have no resource identity.
			delete routes[serviceId];
			for (const resourceId of resourceIds) delete routes[`${resourceId}.${serviceId}`];
			return { routes, cutover };
		});
	}

	async beginCutover(service: string, resourceIds: readonly string[], alias: boolean): Promise<void> {
		const resources = resourceIds.map((id) => `${id}.${service}`);
		const current = await this.readService(service);
		const prior = this.unpersisted.get(service) ?? current.cutover;
		const movingResources = resources.filter((id) => current.routes[id]?.network !== "tailscale");
		const movesAlias =
			alias
			&& !Object.entries(current.routes).some(
				([id, endpoint]) => resources.includes(id) && endpoint.primary && endpoint.network === "tailscale",
			);
		if (!movingResources.length && !movesAlias && !prior) return;

		const cutover = {
			resources: [...new Set([...(prior?.resources ?? []), ...movingResources])].sort(),
			alias: Boolean(prior?.alias || movesAlias),
		};
		this.unpersisted.set(service, cutover);
		await this.updateService(service, ({ routes }) => ({
			routes: this.withoutRevoked(routes, cutover, service),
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

	private withoutRevoked(routes: Record<string, Endpoint>, cutover: Cutover | undefined, service: string) {
		if (!cutover) return routes;
		return Object.fromEntries(
			Object.entries(routes).flatMap(([id, endpoint]) => {
				if (cutover.resources.includes(id) || (cutover.alias && id === service)) return [];
				return [[id, cutover.alias && endpoint.primary ? { ...endpoint, primary: false } : endpoint]];
			}),
		);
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
			await this.store.set(`${owner}.routes`, next.cutover ? next : next.routes);
		} catch (cause) {
			throw new Error("Cannot write reconciliation data; check platform state directory permissions", { cause });
		}
	}

	private async readService(service: string): Promise<ServiceRoutes> {
		if (!id.safeParse(service).success) throw new Error("Invalid route owner");
		const value = await this.store.get(`${service}.routes`);
		const snapshot = snapshotSchema.safeParse(value);
		const { routes, cutover } = snapshot.success
			? snapshot.data
			: { routes: routesSchema.parse(value === undefined ? {} : value), cutover: undefined };
		if (
			[...Object.keys(routes), ...(cutover?.resources ?? [])].some((route) => route.split(".").at(-1) !== service)
		)
			throw new Error("Route belongs to another service");
		return { routes, cutover };
	}
}
const id = z
	.string()
	.regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
	.max(63);
const routeId = z.string().refine((value) => {
	const parts = value.split(".");
	return parts.length <= 2 && parts.every((part) => id.safeParse(part).success);
});
const routesSchema = z.record(
	routeId,
	z.strictObject({
		static: z.boolean().optional(),
		address: z.union([z.ipv4(), z.ipv6()]),
		port: z.number().int().min(1).max(65535),
		healthcheckPath: z.string().startsWith("/").nullish(),
		network: z.enum(["internet", "tailscale"]),
		auth: z.boolean(),
		primary: z.boolean().optional(),
	}),
);
const cutoverSchema = z.strictObject({ resources: z.array(routeId), alias: z.boolean() });
const snapshotSchema = z.strictObject({ routes: routesSchema, cutover: cutoverSchema.optional() });
type Cutover = z.infer<typeof cutoverSchema>;
type ServiceRoutes = { routes: Record<string, Endpoint>; cutover?: Cutover | undefined };
