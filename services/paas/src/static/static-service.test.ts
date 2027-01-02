import { expect, test, vi } from "vitest";

import { EndpointsStore } from "../reconciler/networking/endpoints-store.ts";
import { ReconciliationStore } from "../reconciler/reconciliation-store.ts";
import { InMemoryKeyValueStore } from "../store/in-memory-store.ts";
import { testConfig } from "../util/test/config.ts";
import { StaticService } from "./static-service.ts";

test.each([
	["internet", "public"],
	["tailscale", "internal"],
] as const)("serves only published %s static hostnames and the selected primary alias", async (network, zone) => {
	const read = vi.fn(async () => new Uint8Array([1, 2]));
	const values = new InMemoryKeyValueStore<unknown>();
	const readState = vi.spyOn(values, "get");
	const list = vi.fn(async () => ["demo", "other"]);
	const endpoints = new EndpointsStore(values, list, new ReconciliationStore(values));
	await endpoints.set("site.demo", {
		address: "127.0.0.1",
		port: 8081,
		network,
		auth: false,
		primary: true,
		static: true,
	});
	await endpoints.set("web.demo", { address: "10.0.0.1", port: 80, network, auth: false, primary: false });
	await values.set("other.routes", null);
	const service = new StaticService(
		testConfig({ ingress: { baseDomain: "example.com" } }),
		endpoints,
		{ read },
		network,
	);
	const canonical = `site--demo.${zone}.example.com`;
	const alias = `demo.${zone}.example.com`;
	const binding = `site.demo;v2-${network}-anonymous-static`;
	readState.mockClear();
	for (const host of [canonical, alias, `${canonical}:443`])
		expect(await service.resolve(host, "/", binding)).toMatchObject({ kind: "file", path: "index.html" });
	expect(list).not.toHaveBeenCalled();
	expect(readState.mock.calls).toEqual(Array.from({ length: 3 }, () => [["demo.state"], ["demo.routes"]]).flat());
	expect(await service.resolve(`${alias}:8443`, "/", binding)).toEqual({ kind: "missing" });
	for (const stale of ["", "site.demo;v2-internet-session-static", "web.demo;v2-internet-anonymous-web"])
		expect(await service.resolve(alias, "/", stale)).toEqual({ kind: "missing" });
	expect(read).toHaveBeenLastCalledWith("demo", "site", "index.html");
	for (const host of [
		"example.com",
		`web--demo.${zone}.example.com`,
		`other--demo.${zone}.example.com`,
		`${alias}.attacker`,
		"site.demo.example.com",
	])
		expect(await service.resolve(host, "/api/ui/cluster", binding)).toEqual({ kind: "missing" });
	for (const path of ["/../index.html", "/a/../../file", "/a\\b", "/a\0b", "//index.html"])
		expect(await service.resolve(canonical, path, binding)).toEqual({ kind: "missing" });
	read.mockClear();
	expect(await service.resolve(canonical, "/docs/", binding)).toMatchObject({
		kind: "file",
		path: "docs/index.html",
	});
	expect(read).toHaveBeenLastCalledWith("demo", "site", "docs/index.html");
	await values.set("demo.routes", null);
	read.mockClear();
	await expect(service.resolve(alias, "/", binding)).rejects.toThrow("Cannot read reconciliation data");
	expect(read).not.toHaveBeenCalled();
});
