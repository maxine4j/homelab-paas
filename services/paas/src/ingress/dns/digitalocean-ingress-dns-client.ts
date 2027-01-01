import { z } from "zod";

import { dnsName, inZone, normalizeAddress, normalizeName, recordId, ttl, uniqueIds } from "./record-schema.ts";
import type { DnsMutation, DnsOwner, ExactRecord, ZoneRecord } from "./types.ts";

export interface IIngressDnsClient {
	zones(signal?: AbortSignal): Promise<string[]>;
	records(zone: string, signal?: AbortSignal): Promise<ZoneRecord[]>;
	/** Returns a checked provider receipt for creates and updates. Errors may represent a committed request. */
	mutate(owner: DnsOwner, change: DnsMutation): Promise<ExactRecord | undefined>;
}

export class DnsProviderError extends Error {
	constructor(
		message: string,
		readonly retryAfterMs = 0,
		readonly rejected = false,
	) {
		super(message);
	}
}

const pageSchema = z
	.object({
		meta: z.object({ total: z.number().int().min(0).max(20_000) }),
		links: z.object({ pages: z.object({ next: z.string().url().optional() }).optional() }).optional(),
	})
	.loose();
const wireRecord = z.object({
	id: recordId,
	name: z.string().max(253),
	type: z.string().regex(/^[A-Z][A-Z0-9]*$/),
	data: z.string(),
	ttl,
});
const relativeOwner = /^(?:\*|[a-z0-9_-]{1,63})(?:\.[a-z0-9_-]{1,63})*$/;
const perPage = 200;

export class DigitalOceanIngressDnsClient implements IIngressDnsClient {
	constructor(
		private readonly token: () => string | undefined,
		private readonly request: typeof fetch,
		private readonly clock: () => number,
		private readonly endpoint = "https://api.digitalocean.com/v2",
	) {}

	async zones(signal?: AbortSignal): Promise<string[]> {
		const zones = await this.list("/domains", "domains", z.object({ name: dnsName }), signal);
		const names = zones.map(({ name }) => name);
		if (new Set(names).size !== names.length) throw new DnsProviderError("Duplicate DigitalOcean zone inventory");
		return names;
	}

	async records(zone: string, signal?: AbortSignal): Promise<ZoneRecord[]> {
		const records = await this.list(
			`/domains/${dnsName.parse(zone)}/records`,
			"domain_records",
			wireRecord,
			signal,
		);
		if (!uniqueIds(records)) throw new DnsProviderError("Duplicate DigitalOcean record IDs");
		return records.map((record) => this.decodeRecord(zone, record));
	}

	async mutate({ zone, name }: DnsOwner, change: DnsMutation): Promise<ExactRecord | undefined> {
		if (!dnsName.safeParse(zone).success || !dnsName.safeParse(name).success || !inZone(name, zone))
			throw new DnsProviderError("Invalid DigitalOcean mutation owner");
		const relative = name === zone ? "@" : name.slice(0, -(zone.length + 1));
		const path = `/domains/${zone}/records${change.kind === "create" ? "" : `/${recordId.parse(change.id)}`}`;
		if (change.kind === "delete") {
			await this.send(path, "DELETE");
			return undefined;
		}
		const { type, data, ttl: seconds } = change.after;
		const response = await this.send(path, change.kind === "create" ? "POST" : "PUT", {
			name: relative,
			type,
			data: type === "CNAME" ? `${data}.` : data,
			ttl: seconds,
		});
		const receipt = this.decodeRecord(
			zone,
			(await this.parse(response, z.object({ domain_record: wireRecord }))).domain_record,
		);
		if (
			receipt.name !== name
			|| receipt.type !== type
			|| receipt.data !== data
			|| receipt.ttl !== seconds
			|| (change.kind === "update" && receipt.id !== change.id)
		)
			throw new DnsProviderError("DigitalOcean mutation receipt differs from request");
		return { id: receipt.id, type, data, ttl: seconds };
	}

	private decodeRecord(zone: string, record: z.infer<typeof wireRecord>): ZoneRecord {
		try {
			const relative = normalizeName(record.name);
			if (relative !== "@" && !relativeOwner.test(relative)) throw new Error();
			const name = relative === "@" ? zone : `${relative}.${zone}`;
			if (name.length > 253) throw new Error();
			return { ...record, name, data: normalizeAddress(record.type, record.data) };
		} catch {
			throw new DnsProviderError("Invalid DigitalOcean record inventory");
		}
	}

	private async list<T>(path: string, key: string, item: z.ZodType<T>, signal?: AbortSignal): Promise<T[]> {
		const result: T[] = [];
		let total: number | undefined;
		const entriesSchema = z.array(item).max(perPage);
		for (let page = 1; page <= 100; page++) {
			const response = await this.send(`${path}?per_page=${perPage}&page=${page}`, "GET", undefined, signal);
			const payload = await this.parse(response, pageSchema);
			const entries = entriesSchema.safeParse(payload[key]);
			total ??= payload.meta.total;
			if (
				!entries.success
				|| payload.meta.total !== total
				|| entries.data.length !== Math.min(perPage, total - result.length)
			)
				break;
			result.push(...entries.data);
			const next = payload.links?.pages?.next;
			if (result.length === total && !next) return result;
			if (result.length === total || !next) break;
			const url = new URL(next);
			const expected = new URL(`${this.endpoint}${path}`);
			if (
				url.origin !== expected.origin
				|| url.pathname !== expected.pathname
				|| url.searchParams.get("page") !== String(page + 1)
				|| url.searchParams.get("per_page") !== String(perPage)
			)
				break;
		}
		throw new DnsProviderError("Incomplete DigitalOcean inventory");
	}

	private async parse<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
		try {
			return schema.parse(await response.json());
		} catch {
			throw new DnsProviderError("Invalid DigitalOcean response");
		}
	}

	private async send(path: string, method: string, body?: object, cancel?: AbortSignal): Promise<Response> {
		const token = this.token();
		if (!token) throw new DnsProviderError("DigitalOcean DNS credentials unavailable", 0, true);
		let response: Response;
		try {
			const timeout = AbortSignal.timeout(10_000);
			response = await this.request(`${this.endpoint}${path}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				body: body && JSON.stringify(body),
				redirect: "error",
				signal: cancel ? AbortSignal.any([cancel, timeout]) : timeout,
			});
		} catch {
			throw new DnsProviderError("DigitalOcean request failed or timed out");
		}
		if (!response.ok) {
			const header = response.headers.get("retry-after");
			const delay =
				header && /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header ?? "") - this.clock();
			await response.body?.cancel().catch(() => {});
			throw new DnsProviderError(
				`DigitalOcean request returned HTTP ${response.status}`,
				Number.isFinite(delay) ? Math.max(0, delay) : 0,
				[400, 401, 403, 404, 405, 422, 429].includes(response.status),
			);
		}
		return response;
	}
}
