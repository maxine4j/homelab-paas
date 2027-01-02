import { z } from "zod";

import type { KeyValueStore } from "../store/types.ts";
import { maximumHealthPeriods, type HealthHistory } from "./types.ts";

export interface IHealthHistoryStore {
	/** Oldest-first bounded observation periods; missing history is empty. Invalid data throws. */
	read(serviceId: string): Promise<HealthHistory>;
	/** Validates and persists the complete bounded timeline. Failures propagate. */
	write(serviceId: string, history: HealthHistory): Promise<void>;
}

export class HealthHistoryStore implements IHealthHistoryStore {
	constructor(private readonly store: KeyValueStore<unknown>) {}

	async read(serviceId: string): Promise<HealthHistory> {
		const key = this.key(serviceId);
		try {
			return historySchema.parse((await this.store.get(key)) ?? {});
		} catch (cause) {
			throw new Error("Cannot read health history; check platform state and permissions", { cause });
		}
	}

	async write(serviceId: string, history: HealthHistory): Promise<void> {
		const key = this.key(serviceId);
		try {
			await this.store.set(key, historySchema.parse(history));
		} catch (cause) {
			throw new Error("Cannot record health history; check platform state and permissions", { cause });
		}
	}

	private key(serviceId: string): string {
		if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(serviceId) || serviceId.length > 63)
			throw new Error("Invalid health history identity");
		return `${serviceId}.health`;
	}
}

const timestamp = z.number().finite().nonnegative();
const period = z
	.strictObject({
		start: timestamp,
		end: timestamp,
		health: z.enum(["Healthy", "Progressing", "Degraded", "Missing", "Unknown", "Paused"]),
	})
	.refine(({ start, end }) => end >= start);
const timeline = z
	.strictObject({ observedAt: timestamp, periods: z.array(period).max(maximumHealthPeriods) })
	.refine(({ observedAt, periods }) =>
		periods.every(
			(entry, index) => entry.end <= observedAt && (index === 0 || entry.start >= periods.at(index - 1)!.end),
		),
	);
const historySchema = z.record(
	z
		.string()
		.regex(/^(?:\$service|[a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/)
		.max(63),
	timeline,
);
