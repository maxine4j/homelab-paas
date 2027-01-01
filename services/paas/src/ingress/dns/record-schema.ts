import { z } from "zod";

const hostname = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
export const dnsName = z.string().max(253).regex(hostname);
export const recordId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const ttl = z
	.number()
	.int()
	.nonnegative()
	.max(2 ** 31 - 1);
export const managedType = z.enum(["A", "AAAA", "CNAME"]);
export const normalizeName = (name: string): string => name.toLowerCase().replace(/\.$/, "");
export const inZone = (name: string, zone: string): boolean => name === zone || name.endsWith(`.${zone}`);
export const normalizeAddress = (type: string, data: string): string => {
	if (type === "A") return z.ipv4().parse(data);
	if (type === "AAAA") return new URL(`http://[${z.ipv6().parse(data)}]`).hostname.slice(1, -1);
	if (type === "CNAME") return dnsName.parse(normalizeName(data));
	return data;
};
const fields = { type: managedType, data: z.string(), ttl };
const validData = ({ type, data }: { type: string; data: string }) => {
	try {
		return normalizeAddress(type, data) === data;
	} catch {
		return false;
	}
};
export const tupleSchema = z.strictObject(fields).refine(validData);
export const exactSchema = z.strictObject({ ...fields, id: recordId }).refine(validData);
export const uniqueIds = (records: readonly { id: number }[]): boolean =>
	new Set(records.map(({ id }) => id)).size === records.length;
export const isTailnetAddress = ({ type, data }: { type: string; data: string }): boolean => {
	if (type === "A") {
		const [first, second] = data.split(".").map(Number);
		return first === 100 && second !== undefined && second >= 64 && second <= 127;
	}
	return type === "AAAA" && (data.startsWith("fd7a:115c:a1e0:") || data === "fd7a:115c:a1e0::");
};
