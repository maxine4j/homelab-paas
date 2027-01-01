import { inZone, managedType } from "./record-schema.ts";
import type { DnsMutation, ExactRecord, ZoneRecord } from "./types.ts";

export interface IDnsZone {
	delegation(name: string): string | undefined;
	exact(name: string): ExactRecord[];
	cnameAllowed(name: string): boolean;
	answers(name: string): ZoneRecord[];
	project(name: string, changes: readonly DnsMutation[]): IDnsZone;
}

export class DnsZone implements IDnsZone {
	private readonly owners = new Set<string>();
	private readonly delegations = new Set<string>();
	private readonly recordsByName = new Map<string, ZoneRecord[]>();

	constructor(
		private readonly zone: string,
		private readonly records: readonly ZoneRecord[],
	) {
		this.owners.add(zone);
		for (const record of records) {
			const records = this.recordsByName.get(record.name) ?? [];
			records.push(record);
			this.recordsByName.set(record.name, records);
			if (record.type === "NS" && record.name !== zone) this.delegations.add(record.name);
			for (const ancestor of this.ancestors(record.name)) this.owners.add(ancestor);
		}
	}

	delegation(name: string): string | undefined {
		return this.ancestors(name)
			.reverse()
			.find((ancestor) => this.delegations.has(ancestor));
	}

	exact(name: string): ExactRecord[] {
		return this.answerRecords(name)
			.flatMap(({ id, type, data, ttl }) => {
				const parsed = managedType.safeParse(type);
				return parsed.success ? [{ id, type: parsed.data, data, ttl }] : [];
			})
			.sort((left, right) => left.id - right.id);
	}

	cnameAllowed(name: string): boolean {
		return (
			name !== this.zone
			&& !(this.recordsByName.get(name) ?? []).some(({ type }) => !managedType.safeParse(type).success)
		);
	}

	answers(name: string): ZoneRecord[] {
		if (this.delegation(name)) return [];
		if (this.owners.has(name)) return this.answerRecords(name);
		const closest = this.ancestors(name).find((ancestor) => this.owners.has(ancestor));
		return closest === undefined ? [] : this.answerRecords(`*.${closest}`);
	}

	project(name: string, changes: readonly DnsMutation[]): IDnsZone {
		let records = [...this.records];
		for (const [index, change] of changes.entries()) {
			if (change.kind === "create") records.push({ ...change.after, id: -(index + 1), name });
			else if (change.kind === "update") {
				records = records.map((record) => (record.id === change.id ? { ...record, ...change.after } : record));
			} else records = records.filter(({ id }) => id !== change.id);
		}
		return new DnsZone(this.zone, records);
	}

	private answerRecords(name: string): ZoneRecord[] {
		return (this.recordsByName.get(name) ?? []).filter(({ type }) => managedType.safeParse(type).success);
	}

	private ancestors(name: string): string[] {
		const labels = name.split(".");
		const result: string[] = [];
		while (labels.length && inZone(labels.join("."), this.zone)) {
			result.push(labels.join("."));
			labels.shift();
		}
		return result;
	}
}
