import { expect, test, vi } from "vitest";

import { decodeDescriptorYaml } from "../config/paas-config.ts";
import { testConfig } from "../util/test/config.ts";
import { DesiredInputs } from "./desired-inputs.ts";
import { ResourceRoutingPolicy } from "./networking/resource-routing-policy.ts";

test("re-expands domain environment values after a base domain reload without a new commit", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: {
				app: {
					type: "web",
					image: "app:1",
					ingress: { port: 80, network: "internet", auth: false },
					env: [{ name: "URL", value: "https://${SERVICE_DOMAIN}/" }],
				},
			},
		}),
	});
	expect((await f.inputs.read("demo")).resources.at(0)?.[1]).toMatchObject({
		env: [{ name: "URL", value: "https://demo.example.test/" }],
	});
	const ingress = f.config.getIngressConfig();
	f.config.getIngressConfig = () => ({ ...ingress, baseDomain: "new.test" });
	expect(await f.inputs.refresh("demo")).toBe(true);
	expect((await f.inputs.read("demo")).resources.at(0)?.[1]).toMatchObject({
		env: [{ name: "URL", value: "https://demo.new.test/" }],
	});
});

const fixture = () => {
	const sources = { demo: { remote: "local", descriptorPath: "/repo/demo.yaml", accessToken: "one" } };
	const config = testConfig({ services: sources });
	const fetchFile = vi.fn(async () => ({
		revision: "rev",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: {
				app: {
					type: "web",
					image: "app:1",
					ingress: { network: "internet", auth: false, port: 80 },
					env: [{ name: "TOKEN", secret: true }],
				},
			},
		}),
	}));
	const decode = vi.fn(decodeDescriptorYaml);
	const resolve = vi.fn(async () => [{ name: "TOKEN", value: "secret-one" }]);
	const inputs = new DesiredInputs(new ResourceRoutingPolicy(), config, { fetchFile }, decode, { resolve });
	return { sources, config, fetchFile, decode, resolve, inputs };
};

test("prepares static-only and mixed resources with a shared primary and no workload fields", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: {
				site: { type: "static", path: "/dist", ingress: { network: "internet", auth: false } },
			},
		}),
	});
	expect((await f.inputs.read("demo")).resources).toEqual([
		["site", { type: "static", path: "/dist", ingress: { network: "internet", auth: false }, primary: true }],
	]);
	f.fetchFile.mockResolvedValue({
		revision: "new",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: {
				site: { type: "static", path: "/dist", primary: true },
				app: { type: "web", image: "app:1", ingress: { network: "internet", auth: false, port: 80 } },
			},
		}),
	});
	await f.inputs.refresh("demo");
	expect((await f.inputs.read("demo")).resources).toMatchObject([
		["site", { primary: true }],
		["app", { primary: false }],
	]);
	f.config.getAuthConfig = () => undefined;
	await expect(f.inputs.refresh("demo")).rejects.toMatchObject({ stage: "capabilities" });
});

test.each([
	["internet", false, false, undefined],
	["internet", true, true, undefined],
	["internet", true, false, "Authenticated ingress requires platform auth"],
	["tailscale", true, false, "Tailscale ingress requires TLS"],
	["tailscale", false, false, "Tailscale ingress requires TLS"],
	["tailscale", true, true, "Tailscale ingress is unsupported"],
	["tailscale", false, true, "Tailscale ingress is unsupported"],
] as const)(
	"checks %s, auth %s, platform auth/TLS %s before resolving secrets",
	async (network, auth, tls, message) => {
		const f = fixture();
		if (!tls) {
			f.config.getAuthConfig = () => undefined;
			f.config.getTlsConfig = () => undefined;
		}
		f.fetchFile.mockResolvedValue({
			revision: "rev",
			content: JSON.stringify({
				version: 1,
				metadata: { serviceId: "demo" },
				resources: {
					app: {
						type: "web",
						primary: true,
						image: network === "tailscale" ? "app:${INVALID}" : "app:1",
						ingress: { port: 80, network, auth },
						env: [{ name: "TOKEN", secret: true }],
					},
					site: { type: "static", path: "dist", ingress: { network, auth } },
				},
			}),
		});
		if (message) {
			await expect(f.inputs.read("demo")).rejects.toMatchObject({
				stage: "capabilities",
				cause: { message, ...(network === "tailscale" ? { resourceIds: ["app", "site"] } : {}) },
			});
			expect(f.resolve).not.toHaveBeenCalled();
		} else {
			expect((await f.inputs.read("demo")).resources.map(([, resource]) => resource)).toMatchObject([
				{ ingress: { port: 80, network, auth } },
				{ ingress: { network, auth } },
			]);
			expect(f.resolve).toHaveBeenCalledOnce();
		}
	},
);

test("reuses validated resolved inputs and detects secret-only external refreshes", async () => {
	const f = fixture();
	const first = await f.inputs.read("demo");
	for (let i = 0; i < 5; i++) expect(await f.inputs.read("demo")).toEqual(first);
	expect(f.fetchFile).toHaveBeenCalledTimes(1);
	expect(f.decode).toHaveBeenCalledTimes(1);
	expect(f.resolve).toHaveBeenCalledTimes(1);
	expect(await f.inputs.refresh("demo")).toBe(false);
	expect(f.decode).toHaveBeenCalledTimes(1);
	f.resolve.mockResolvedValue([{ name: "TOKEN", value: "secret-two" }]);
	expect(await f.inputs.refresh("demo")).toBe(true);
	expect((await f.inputs.read("demo")).resources[0]?.[1]).toMatchObject({
		env: [{ name: "TOKEN", value: "secret-two" }],
	});
	const resource = first.resources[0]![1];
	if (resource.type === "static" || resource.type === "dashboard") throw new Error("Expected workload");
	resource.image = "mutated";
	expect((await f.inputs.read("demo")).resources[0]?.[1]).toMatchObject({ image: "app:1" });
});

test("isolates source/credential namespaces even at identical commit and content", async () => {
	const f = fixture();
	await f.inputs.read("demo");
	f.sources.demo.accessToken = "rotated";
	expect(await f.inputs.refresh("demo")).toBe(true);
	expect(f.decode).toHaveBeenCalledTimes(2);
	f.sources.demo.remote = "https://another/repository";
	expect(await f.inputs.refresh("demo")).toBe(true);
	expect(f.decode).toHaveBeenCalledTimes(3);
	f.config.getAuthConfig = () => undefined;
	expect(await f.inputs.refresh("demo")).toBe(true);
});

test("invalid/missing secrets discard stale success until a new refresh or retry succeeds", async () => {
	const f = fixture();
	await f.inputs.read("demo");
	f.resolve.mockRejectedValue(new Error("Cannot resolve application secrets"));
	await expect(f.inputs.refresh("demo")).rejects.toMatchObject({ stage: "secrets" });
	await expect(f.inputs.read("demo")).rejects.toMatchObject({ stage: "secrets" });
	f.resolve.mockResolvedValue([{ name: "TOKEN", value: "repaired" }]);
	expect(await f.inputs.refresh("demo")).toBe(true);
});

test("invalidation overlapping resolution cannot publish stale desired inputs", async () => {
	const f = fixture();
	let release = () => {};
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	f.resolve.mockImplementationOnce(async () => {
		await blocked;
		return [{ name: "TOKEN", value: "old" }];
	});
	const read = f.inputs.read("demo");
	await vi.waitFor(() => expect(f.resolve).toHaveBeenCalledTimes(1));
	f.inputs.invalidate("demo");
	f.resolve.mockResolvedValue([{ name: "TOKEN", value: "new" }]);
	release();
	expect((await read).resources[0]?.[1]).toMatchObject({ env: [{ name: "TOKEN", value: "new" }] });
});

test("an invalidated fetch cannot withdraw ingress based on a superseded tailnet descriptor", async () => {
	const f = fixture();
	const stale = Promise.withResolvers<Awaited<ReturnType<typeof f.fetchFile>>>();
	f.fetchFile.mockImplementationOnce(() => stale.promise);
	const read = f.inputs.read("demo");
	f.inputs.invalidate("demo");
	stale.resolve({
		revision: "stale",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: { site: { type: "static", path: "dist", ingress: { network: "tailscale" } } },
		}),
	});
	expect(await read).toMatchObject({ revision: "rev", resources: [["app", { ingress: { network: "internet" } }]] });
});

test("passes dashboards through without secret resolution and supports dashboard-only descriptors", async () => {
	const f = fixture();
	const overview = { type: "dashboard" as const, title: "Overview", path: "dashboards/overview.json" };
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: { overview },
		}),
	});
	expect((await f.inputs.read("demo")).resources).toEqual([["overview", overview]]);
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			version: 1,
			metadata: { serviceId: "demo" },
			resources: {
				overview,
				app: {
					type: "web",
					image: "app:1",
					ingress: { network: "internet", auth: false, port: 80 },
					env: [{ name: "TOKEN", secret: true }],
				},
			},
		}),
	});
	expect(await f.inputs.refresh("demo")).toBe(true);
	const resources = (await f.inputs.read("demo")).resources;
	expect(resources[0]).toEqual(["overview", overview]);
	expect(resources[1]?.[1]).toMatchObject({ env: [{ name: "TOKEN", value: "secret-one" }] });
});
