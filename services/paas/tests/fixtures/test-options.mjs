import { atomicWriteFile, readFile } from "../dist/util/file.js";

// Only mounted by the fixture runner. Persist the provider's inventory separately from PaaS ownership.
const zone = process.env["TEST_DOMAIN"];
const inventory = "/etc/paas/fixture-dns.json";

const dnsRequest = async (url, options) => {
	const { origin, pathname } = new URL(url);
	if (origin !== "https://api.digitalocean.com" || options.headers.Authorization !== "Bearer fixture-token")
		throw new Error("Unexpected fixture DNS request");
	if (pathname === "/v2/domains") return Response.json({ meta: { total: 1 }, domains: [{ name: zone }] });
	const path = `/v2/domains/${zone}/records`;
	const { next, records } = JSON.parse((await readFile(inventory)) ?? '{"next":1,"records":[]}');
	if (pathname === path && options.method === "GET")
		return Response.json({ meta: { total: records.length }, domain_records: records });
	const create = pathname === path && options.method === "POST";
	const id = create ? next : Number(pathname.slice(path.length + 1));
	const others = records.filter((record) => record.id !== id);
	if (!create && (!pathname.startsWith(path + "/") || others.length === records.length))
		return new Response(null, { status: 404 });
	const record = options.method === "DELETE" ? undefined : { ...JSON.parse(options.body), id };
	if (record) others.push(record);
	await atomicWriteFile(inventory, JSON.stringify({ next: create ? next + 1 : next, records: others }));
	return record
		? Response.json({ domain_record: record }, { status: create ? 201 : 200 })
		: new Response(null, { status: 204 });
};

export const testOptions = {
	dnsRequest,
	envoyImage: process.env["PAAS_TEST_ENVOY_IMAGE"],
	tailscaleCoordinator: process.env["PAAS_TEST_TAILSCALE_COORDINATOR"],
	tailscaleImage: process.env["PAAS_TEST_TAILSCALE_IMAGE"],
	configReloadPeriodMs: 1000,
};
