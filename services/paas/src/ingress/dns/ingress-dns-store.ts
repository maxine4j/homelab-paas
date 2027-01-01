import { join } from "node:path";

import { z } from "zod";

import type { FileReader, FileWriter } from "../../util/file.ts";
import { parseYaml, stringifyYaml } from "../../util/yaml.ts";
import { dnsName, exactSchema, inZone, recordId, tupleSchema, uniqueIds } from "./record-schema.ts";
import type { DnsAction, DnsState } from "./types.ts";

export interface IIngressDnsStore {
	read(): Promise<DnsState>;
	/** Atomically validates and commits both ownership and action outcomes. */
	save(state: DnsState): Promise<void>;
	readActions(): Promise<DnsAction[]>;
}

const owner = { zone: dnsName, name: dnsName };
const mutation = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("create"), after: tupleSchema }),
	z.strictObject({ kind: z.literal("update"), id: recordId, after: tupleSchema }),
	z.strictObject({ kind: z.literal("delete"), id: recordId }),
]);
const exact = z.array(exactSchema).refine(uniqueIds);
const ownership = z
	.strictObject({
		...owner,
		records: exact,
		baseline: z
			.array(tupleSchema)
			.refine((records) => !records.some(({ type }) => type === "CNAME") || records.length === 1),
		pending: mutation.optional(),
		held: z.boolean(),
	})
	.refine(
		({ zone, name, pending, records }) =>
			inZone(name, zone)
			&& (!pending || pending.kind === "create" || records.some(({ id }) => id === pending.id)),
	);
const actionId = z
	.string()
	.regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/)
	.refine((id) => !Object.hasOwn(Object.prototype, id));
const action = z
	.strictObject({
		...owner,
		id: actionId,
		action: z.enum(["adopt", "handoff", "resume"]),
		expected: exact,
		publicBaseline: z.boolean().optional(),
	})
	.refine(
		({ zone, name, action, publicBaseline }) =>
			inZone(name, zone) && (publicBaseline === undefined || action === "adopt"),
	);
const stateSchema = z.strictObject({
	version: z.literal(1),
	owners: z
		.array(ownership)
		.refine(
			(owners) =>
				new Set(owners.map(({ name }) => name)).size === owners.length
				&& new Set(owners.flatMap(({ zone, records }) => records.map(({ id }) => `${zone}/${id}`))).size
					=== owners.reduce((count, entry) => count + entry.records.length, 0),
		),
	actions: z.record(actionId, z.enum(["applied", "stale", "ineligible"])),
});
const manifest = z.strictObject({
	actions: z.array(action).refine((actions) => new Set(actions.map(({ id }) => id)).size === actions.length),
});

export class IngressDnsStore implements IIngressDnsStore {
	constructor(
		private readonly directory: string,
		private readonly readFile: FileReader,
		private readonly writeFile: FileWriter,
	) {}

	read(): Promise<DnsState> {
		return this.load("ingress-dns.yaml", stateSchema, { version: 1, owners: [], actions: {} });
	}

	async save(state: DnsState): Promise<void> {
		try {
			await this.writeFile(join(this.directory, "ingress-dns.yaml"), stringifyYaml(stateSchema.parse(state)), {
				mode: 0o600,
			});
		} catch {
			throw new Error("Cannot persist ingress DNS ownership");
		}
	}

	async readActions(): Promise<DnsAction[]> {
		return (await this.load("ingress-dns-actions.yaml", manifest, { actions: [] })).actions;
	}

	private async load<T>(file: string, schema: z.ZodType<T>, empty: T): Promise<T> {
		try {
			const contents = await this.readFile(join(this.directory, file));
			return contents === undefined ? empty : schema.parse(parseYaml(contents, file));
		} catch {
			throw new Error(`Cannot read or validate ${file}`);
		}
	}
}
