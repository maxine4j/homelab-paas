import { describe, expect, it, vi } from "vitest";

import { GithubReleaseSource } from "./github-release-source.ts";
import { VersionDiscovery } from "./version-discovery.ts";

const digest = `sha256:${"1".repeat(64)}`;
const repository = "example/paas";
const fixture = (manifest: (tag: string) => Response, installed = "v1.1.0", revision = "unknown") => {
	const request = vi.fn<typeof fetch>(async (input, options) => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("/tags")) {
			return Response.json([
				{ name: "v2.9.0" },
				{ name: "v2.10.0" },
				{ name: "v3.0.0" },
				{ name: "v4.0.0-rc.1" },
			]);
		}
		if (url.pathname === "/token") return Response.json({ token: "private-token" });
		if (url.pathname.includes("/manifests/")) {
			expect(options).toMatchObject({ method: "HEAD", headers: { authorization: "Bearer private-token" } });
			return manifest(url.pathname.split("/").at(-1)!);
		}
		return Response.json({ tag_name: "v2.10.0", name: "Release title", draft: false, prerelease: false });
	});
	return {
		discovery: new VersionDiscovery(new GithubReleaseSource(repository, request), installed, revision),
		request,
	};
};

describe("VersionDiscovery", () => {
	it("selects the highest published stable version by numeric order and pins its image", async () => {
		const { discovery, request } = fixture((tag) =>
			tag === "v3.0.0"
				? new Response(null, { status: 404 })
				: new Response(null, { headers: { "docker-content-digest": digest } }),
		);
		const result = await discovery.discover("stable");
		expect(result).toMatchObject({
			status: "update-available",
			unpublishedVersion: "v3.0.0",
			candidate: {
				version: "v2.10.0",
				image: `ghcr.io/${repository}@${digest}`,
				release: { title: "Release title", url: "https://github.com/example/paas/releases/tag/v2.10.0" },
			},
		});
		expect(JSON.stringify(result)).not.toContain("private-token");
		const initialCalls = request.mock.calls.length;
		await discovery.discover("stable");
		expect(request).toHaveBeenCalledTimes(initialCalls * 2);
	});

	it("distinguishes unpublished images from inaccessible registry responses", async () => {
		const unpublished = fixture(() => new Response(null, { status: 404 }));
		expect(await unpublished.discovery.discover("stable")).toMatchObject({
			status: "image-unpublished",
			unpublishedVersion: "v3.0.0",
		});
		const unavailable = fixture(
			() => new Response(null, { status: 403, headers: { "x-secret": "secret-header" } }),
		);
		const result = await unavailable.discovery.discover("stable");
		expect(result).toMatchObject({ status: "discovery-failed", reason: "registry-access" });
		expect(result).not.toHaveProperty("candidate");
		expect(JSON.stringify(result)).not.toContain("secret-header");
	});

	it("does not offer an update when the installed version is newer", async () => {
		const { discovery } = fixture(
			() => new Response(null, { headers: { "docker-content-digest": digest } }),
			"v4.0.0",
		);
		expect(await discovery.discover("stable")).toMatchObject({
			status: "up-to-date",
			installed: { version: "v4.0.0" },
		});
	});

	it("rejects a publication response without a valid image digest", async () => {
		const { discovery } = fixture(() => new Response(null, { headers: { "docker-content-digest": "invalid" } }));
		expect(await discovery.discover("stable")).toMatchObject({
			status: "discovery-failed",
			reason: "registry-digest",
		});
	});

	it("reports a registry outage without returning a candidate", async () => {
		const { discovery } = fixture(() => new Response(null, { status: 503 }));
		expect(await discovery.discover("stable")).toEqual({
			installed: { version: "v1.1.0" },
			status: "discovery-failed",
			reason: "registry-unavailable",
			message: expect.stringContaining("Check control-plane connectivity"),
		});
	});

	it("retains a published candidate when build version and release details are unavailable", async () => {
		const { discovery } = fixture(() => new Response(null, { headers: { "docker-content-digest": digest } }), "");
		const result = await discovery.discover("stable");
		expect(result).toMatchObject({
			status: "comparison-unavailable",
			candidate: { version: "v3.0.0", image: `ghcr.io/${repository}@${digest}` },
		});
		expect(result).not.toHaveProperty("candidate.release.title");
	});

	it("offers the selected Stable track from an installed unversioned main commit", async () => {
		const { discovery } = fixture(
			() => new Response(null, { headers: { "docker-content-digest": digest } }),
			"",
			"b".repeat(40),
		);
		expect(await discovery.discover("stable")).toMatchObject({
			status: "update-available",
			installed: { revision: "b".repeat(40) },
			candidate: { version: "v3.0.0" },
		});
	});
});

describe("Latest version discovery", () => {
	const installed = "a".repeat(40);
	const newest = "b".repeat(40);
	const previous = "c".repeat(40);

	const latestFixture = (revision: string, unpublished = false, comparison = "ahead") => {
		const request = vi.fn<typeof fetch>(async (input) => {
			const url = new URL(String(input));
			if (url.pathname === "/repos/example/paas/commits") {
				expect(url.searchParams.get("sha")).toBe("main");
				expect(url.searchParams.get("per_page")).toBe("10");
				return Response.json([{ sha: newest }, { sha: previous }]);
			}
			if (url.pathname === "/token") return Response.json({ token: "private-token" });
			if (url.pathname.includes("/manifests/"))
				return unpublished && url.pathname.endsWith(newest)
					? new Response(null, { status: 404 })
					: new Response(null, { headers: { "docker-content-digest": digest } });
			if (url.pathname === `/repos/example/paas/compare/${installed}...${unpublished ? previous : newest}`)
				return Response.json({ status: comparison });
			throw new Error(`Unexpected request: ${url.pathname}`);
		});
		return {
			discovery: new VersionDiscovery(new GithubReleaseSource(repository, request), "v1.1.0", revision),
			paths: () => request.mock.calls.map(([url]) => new URL(String(url)).pathname),
		};
	};

	it.each([false, true])("offers the newest published commit (tip unpublished: %s)", async (unpublished) => {
		const { discovery, paths } = latestFixture(installed, unpublished);
		expect(await discovery.discover()).toMatchObject({
			status: "update-available",
			candidate: { version: unpublished ? previous : newest, image: `ghcr.io/${repository}@${digest}` },
			unpublishedVersion: unpublished ? newest : undefined,
		});
		expect(paths().filter((path) => path.includes("/manifests/"))).toEqual(
			(unpublished ? [newest, previous] : [newest]).map((sha) => `/v2/${repository}/manifests/${sha}`),
		);
	});

	it("recognizes the installed commit as the newest published build", async () => {
		const { discovery, paths } = latestFixture(previous, true);
		expect(await discovery.discover("latest")).toMatchObject({
			status: "up-to-date",
			candidate: { version: previous },
		});
		expect(paths().some((path) => path.includes("/compare/"))).toBe(false);
	});

	it("reports comparison unavailable without an installed build revision", async () => {
		const { discovery, paths } = latestFixture("unknown");
		expect(await discovery.discover("latest")).toMatchObject({
			status: "comparison-unavailable",
			candidate: { version: newest },
		});
		expect(paths().some((path) => path.includes("/compare/"))).toBe(false);
	});

	it.each([
		["behind", "up-to-date"],
		["diverged", "comparison-unavailable"],
		["invalid", "comparison-unavailable"],
	])("reports a GitHub comparison of %s as %s", async (comparison, status) => {
		const { discovery } = latestFixture(installed, false, comparison);
		expect(await discovery.discover("latest")).toMatchObject({ status, candidate: { version: newest } });
	});
});
