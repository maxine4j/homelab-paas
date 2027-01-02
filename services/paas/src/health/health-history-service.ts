import type { HealthStatus, UiHealthTimeline, UiService } from "@homelab-paas/shared-contracts";

import { createLogger } from "../util/logger.ts";
import type { IHealthHistoryStore } from "./health-history-store.ts";
import { maximumHealthPeriods, type HealthHistory } from "./types.ts";

const stableCheckpointMs = 300_000;
const observationGapMs = 90_000;
const historyWindowMs = 86_400_000;

export interface IHealthHistoryService {
	/** Extends live coverage and checkpoints per service. Write failures retain the last durable coverage. */
	observe(service: UiService): Promise<UiService>;
	/** Checkpoints observed coverage after a failed inspection, then breaks continuity. */
	interrupt(serviceId: string): Promise<void>;
	/** Discards live history when a service leaves the platform configuration. */
	forget(serviceId: string): void;
}

interface ServiceHistory {
	durable?: HealthHistory;
	live?: HealthHistory;
	lastWriteAt?: number;
}

export class HealthHistoryService implements IHealthHistoryService {
	private readonly log = createLogger(HealthHistoryService.name);
	private readonly histories = new Map<string, ServiceHistory>();
	private readonly pending = new Map<string, Promise<unknown>>();
	constructor(
		private readonly store: IHealthHistoryStore,
		private readonly now: () => number,
	) {}

	async observe(service: UiService): Promise<UiService> {
		const { serviceId } = service;
		const at = this.now();
		const state = this.histories.get(serviceId) ?? {};
		this.histories.set(serviceId, state);
		const statuses: Record<string, HealthStatus> = { $service: service.health };
		for (const resource of service.resources) statuses[resource.resourceId] = resource.health;
		const recorded = await this.sequence(serviceId, () => this.record(serviceId, state, statuses, at));
		const history = this.histories.get(serviceId) === state ? recorded : undefined;
		return structuredClone({
			...service,
			healthTimeline: history?.["$service"],
			resources: service.resources.map((resource) => ({
				...resource,
				healthTimeline: history?.[resource.resourceId],
			})),
		});
	}

	async interrupt(serviceId: string): Promise<void> {
		const state = this.histories.get(serviceId);
		if (!state) return;
		await this.sequence(serviceId, async () => {
			if (this.histories.get(serviceId) !== state) return;
			const live = state.live;
			state.live = undefined;
			if (live && live !== state.durable) await this.checkpoint(serviceId, state, live);
		});
	}

	forget(serviceId: string): void {
		this.histories.delete(serviceId);
	}

	private async record(
		serviceId: string,
		state: ServiceHistory,
		statuses: Record<string, HealthStatus>,
		at: number,
	): Promise<HealthHistory | undefined> {
		if (this.histories.get(serviceId) !== state) return undefined;
		try {
			state.durable ??= await this.store.read(serviceId);
			if (this.histories.get(serviceId) !== state) return undefined;
			const previous = state.live ?? state.durable;
			const last = previous["$service"]?.observedAt;
			if (!Number.isFinite(at) || at < 0 || (last !== undefined && at < last))
				throw new Error("Invalid health observation time");
			const discontinuity = !state.live || last === undefined || at - last > observationGapMs;
			const entries = Object.entries(statuses);
			const changed =
				entries.length !== Object.keys(previous).length
				|| entries.some(([id, health]) => previous[id]?.periods.at(-1)?.health !== health);
			const persist =
				discontinuity
				|| changed
				|| state.lastWriteAt === undefined
				|| at - state.lastWriteAt >= stableCheckpointMs;
			if (!persist && at === last) return previous;
			const next = Object.fromEntries(
				entries.map(([id, health]) => [id, this.advance(previous[id], health, at, discontinuity)]),
			);
			if (persist && !(await this.checkpoint(serviceId, state, next))) return state.durable;
			state.live = next;
			return next;
		} catch (err) {
			state.live = undefined;
			this.log.error({ err, serviceId }, "Cannot update health timeline; current status remains available");
			return state.durable;
		}
	}

	private advance(
		previous: UiHealthTimeline | undefined,
		health: HealthStatus,
		at: number,
		discontinuity: boolean,
	): UiHealthTimeline {
		if (previous && at < previous.observedAt) throw new Error("Health observation moved backwards");
		const oldest = at - historyWindowMs;
		const periods = previous?.periods.filter(({ end }) => end >= oldest) ?? [];
		const last = periods.at(-1);
		if (last && !discontinuity && at - last.end <= observationGapMs) {
			periods[periods.length - 1] = { ...last, end: at };
			if (last.health !== health) periods.push({ start: at, end: at, health });
		} else periods.push({ start: at, end: at, health });
		const recent = periods.slice(-maximumHealthPeriods);
		const first = recent.at(0)!;
		if (first.start < oldest) recent[0] = { ...first, start: oldest };
		return { observedAt: at, periods: recent };
	}

	private async checkpoint(serviceId: string, state: ServiceHistory, next: HealthHistory): Promise<boolean> {
		try {
			await this.store.write(serviceId, next);
			state.durable = next;
			state.lastWriteAt = this.now();
			return true;
		} catch (err) {
			state.live = undefined;
			this.log.error({ err, serviceId }, "Cannot checkpoint health timeline; current status remains available");
			return false;
		}
	}

	private async sequence<T>(serviceId: string, action: () => Promise<T>): Promise<T> {
		const operation = (this.pending.get(serviceId) ?? Promise.resolve()).then(action);
		const settled = operation.catch(() => {});
		this.pending.set(serviceId, settled);
		try {
			return await operation;
		} finally {
			if (this.pending.get(serviceId) === settled) this.pending.delete(serviceId);
		}
	}
}
