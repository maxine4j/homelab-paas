import { expect, test, vi } from "vitest";

import { testConfig } from "../../../util/test/config.ts";
import { DigitalOceanDnsAcmeChallengeProvider } from "./digitalocean-dns-challenge-provider.ts";

test.each(["internal", "public"])(
	"creates only the %s wildcard challenge using the enclosing managed zone",
	async (network) => {
		const request = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(new Response("", { status: 404 }))
			.mockResolvedValueOnce(new Response("", { status: 404 }))
			.mockResolvedValueOnce(Response.json({ domain: { name: "example.com" } }))
			.mockResolvedValueOnce(Response.json({ domain_record: { id: 123 } }))
			.mockResolvedValueOnce(new Response(null, { status: 204 }));
		const provider = new DigitalOceanDnsAcmeChallengeProvider(
			testConfig({
				ingress: { baseDomain: "apps.example.com" },
				dns: { digitalOcean: { apiToken: "token-fixture" } },
			}),
			request,
		);
		const record = await provider.createChallenge(`*.${network}.apps.example.com`, "value");
		expect(record).toEqual({ zone: "example.com", id: 123 });
		expect(request.mock.calls.map(([url]) => url)).toEqual([
			`https://api.digitalocean.com/v2/domains/${network}.apps.example.com`,
			"https://api.digitalocean.com/v2/domains/apps.example.com",
			"https://api.digitalocean.com/v2/domains/example.com",
			"https://api.digitalocean.com/v2/domains/example.com/records",
		]);
		const [, options] = request.mock.calls.at(-1)!;
		expect(options).toMatchObject({ redirect: "error", headers: { Authorization: "Bearer token-fixture" } });
		expect(JSON.parse(String(options?.body))).toEqual({
			type: "TXT",
			name: `_acme-challenge.${network}.apps`,
			data: "value",
			ttl: 300,
		});
		await provider.removeChallenge(record);
		expect(request.mock.calls.at(-1)?.at(0)).toBe(
			"https://api.digitalocean.com/v2/domains/example.com/records/123",
		);
	},
);

test("supports a zone delegated to the ingress network and rejects foreign challenges before DNS I/O", async () => {
	const request = vi
		.fn<typeof fetch>()
		.mockImplementation(async (_url, options) =>
			options?.method === "GET"
				? Response.json({ domain: { name: "internal.example.test" } })
				: Response.json({ domain_record: { id: 7 } }),
		);
	const provider = new DigitalOceanDnsAcmeChallengeProvider(testConfig(), request, "http://localhost:9001/v2");
	await expect(provider.createChallenge("example.test", "proof")).rejects.toThrow("DNS challenge failed");
	await expect(provider.createChallenge("evil.test", "proof")).rejects.toThrow("DNS challenge failed");
	expect(request).not.toHaveBeenCalled();
	expect(await provider.createChallenge("internal.example.test", "proof")).toEqual({
		zone: "internal.example.test",
		id: 7,
	});
	expect(request.mock.calls.at(0)?.at(0)).toBe("http://localhost:9001/v2/domains/internal.example.test");
	const [, options] = request.mock.calls.at(1)!;
	expect(JSON.parse(String(options?.body)).name).toBe("_acme-challenge");
	request.mockResolvedValueOnce(Response.json({ domain: { name: "wrong.example.test" } }));
	await expect(provider.createChallenge("internal.example.test", "proof")).rejects.toThrow("DNS challenge failed");
});
