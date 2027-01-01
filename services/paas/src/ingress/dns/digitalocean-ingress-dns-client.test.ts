import { expect, test, vi } from "vitest";

import { DigitalOceanIngressDnsClient } from "./digitalocean-ingress-dns-client.ts";

const endpoint = "http://127.0.0.1:8000/v2";
const record = { id: 15, name: "@", type: "AAAA", data: "2001:0db8::1", ttl: 7200 };
const envelope = (domain_records: unknown[]) =>
	Response.json({ meta: { total: domain_records.length }, domain_records });

test("uses relative owners, including the selected nested zone apex", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(envelope([record]))
		.mockResolvedValueOnce(Response.json({ domain_record: record }));
	const client = new DigitalOceanIngressDnsClient(
		() => "fixture",
		request,
		() => 0,
		endpoint,
	);
	expect(await client.records("demo.example.test")).toEqual([
		{ ...record, name: "demo.example.test", data: "2001:db8::1" },
	]);
	await client.mutate(
		{ zone: "demo.example.test", name: "demo.example.test" },
		{
			kind: "update",
			id: 15,
			after: { type: "AAAA", data: "2001:db8::1", ttl: 7200 },
		},
	);
	expect(request).toHaveBeenLastCalledWith(
		`${endpoint}/domains/demo.example.test/records/15`,
		expect.objectContaining({
			method: "PUT",
			body: JSON.stringify({ name: "@", type: "AAAA", data: "2001:db8::1", ttl: 7200 }),
		}),
	);
});

test("reads all pages and rejects an incomplete inventory", async () => {
	const first = () =>
		Response.json({
			domains: Array.from({ length: 200 }, (_, index) => ({ name: `zone${index}.example.test` })),
			meta: { total: 201 },
			links: { pages: { next: `${endpoint}/domains?page=2&per_page=200` } },
		});
	const request = vi
		.fn<typeof fetch>()
		.mockImplementationOnce(async () => first())
		.mockResolvedValueOnce(Response.json({ domains: [{ name: "example.test" }], meta: { total: 201 } }))
		.mockImplementationOnce(async () => first())
		.mockResolvedValueOnce(Response.json({ domains: [], meta: { total: 201 } }));
	const client = new DigitalOceanIngressDnsClient(
		() => "fixture",
		request,
		() => 0,
		endpoint,
	);
	expect((await client.zones()).at(-1)).toBe("example.test");
	expect(request).toHaveBeenNthCalledWith(2, `${endpoint}/domains?per_page=200&page=2`, expect.anything());
	await expect(client.zones()).rejects.toThrow("Incomplete");
});

test.each([[{ ...record, id: undefined }], [record, record], [{ ...record, data: "secret from malformed reply" }]])(
	"rejects invalid or duplicate record inventory %#",
	async (...records) => {
		const request = vi.fn<typeof fetch>().mockResolvedValueOnce(envelope(records));
		await expect(
			new DigitalOceanIngressDnsClient(
				() => "fixture",
				request,
				() => 0,
				endpoint,
			).records("example.test"),
		).rejects.toThrow(/DigitalOcean/);
	},
);
