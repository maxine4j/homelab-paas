import type { JsonValue } from "@homelab-paas/shared-contracts";
import { expect, test, vi } from "vitest";

import { ChangeBus } from "../events/change-bus.ts";
import type { FileWriteOptions } from "../util/file.ts";
import { createTestPaasConfig, testConfigValue } from "../util/test/config.ts";
import { PaasConfig } from "./paas-config.ts";
import type { PlatformConfig } from "./types.ts";

test("publishes validated configuration changes and avoids restarting live streams for unchanged reloads", async () => {
	const changes = new ChangeBus();
	const receive = vi.fn();
	changes.subscribe(receive);
	let value: unknown = testConfigValue();
	let revision = "r1";
	const config = new PaasConfig(
		{
			read: async () => ({ value, revision }),
			write: async (next) => {
				value = next;
				revision = "saved";
				return { value, revision };
			},
		},
		{},
		changes,
	);
	await config.load();
	await config.reload();
	expect(receive).toHaveBeenCalledTimes(1);
	expect(receive).toHaveBeenLastCalledWith({ desiredInputs: true });
	await config.updateConfig({ revision, changes: [{ path: "git.pollIntervalSeconds", value: 6 }] });
	expect(receive).toHaveBeenCalledTimes(2);
	expect(receive).toHaveBeenLastCalledWith({ desiredInputs: true });
	value = { ...testConfigValue(), services: { demo: { remote: "https://example.com/repo" } } };
	revision = "external";
	await config.reload();
	expect(receive).toHaveBeenCalledTimes(3);
	expect(receive).toHaveBeenLastCalledWith({ desiredInputs: true });
	value = {};
	revision = "invalid";
	await config.reload();
	expect(receive).toHaveBeenCalledTimes(3);
});

test("completed configuration/log redaction masks URL credentials before overlapping known secrets change URL syntax", async () => {
	const config = createTestPaasConfig(async () => JSON.stringify(testConfigValue()));
	await config.load();
	expect(config.redact("https://alice:password@host/path\n", ["http"])).not.toContain("password");
	expect(config.redact("plain ending h", ["http"])).toBe("plain ending h");
	expect(config.redact("http://alpha:p@ss@host/path?q=public@value")).toBe(
		"http://[redacted]@host/path?q=public@value",
	);
});

test("service token edits preserve redacted tokens, support replacement and removal, and remain editable", async () => {
	const f = await fixture();
	const save = (services: Record<string, JsonValue>) =>
		f.config.updateConfig({
			revision: f.config.getEditableConfig().revision,
			changes: [{ path: "services", value: services }],
		});
	await save({ demo: { remote: "https://example.com/repo", accessToken: "repo-private-token" } });
	expect(f.config.redact("failure repo-private-token")).toBe("failure [redacted]");
	expect(JSON.stringify(f.config.getEditableConfig())).not.toContain("repo-private-token");
	expect(f.config.getEditableConfig().fields.find((field) => field.path === "services")?.readOnly).toBe(false);
	await save({ demo: { remote: "https://example.com/repo", accessToken: "[redacted]", branch: "release" } });
	expect(f.config.getServices()["demo"]?.accessToken).toBe("repo-private-token");
	await expect(
		save({ demo: { remote: "https://other.example/repo", accessToken: "[redacted]" } }),
	).rejects.toMatchObject({ kind: "invalid" });
	await save({ demo: { remote: "https://example.com/repo", accessToken: "new-repo-token" } });
	expect(f.config.getServices()["demo"]?.accessToken).toBe("new-repo-token");
	await save({ demo: { remote: "https://example.com/repo" } });
	expect(f.config.getServices()["demo"]?.accessToken).toBeUndefined();
	await expect(
		save({ other: { remote: "https://evil.example/repo", accessToken: "[redacted]" } }),
	).rejects.toMatchObject({ kind: "invalid" });
});

type ConfigInput = Pick<PlatformConfig, "ingress" | "dns" | "services">
	& Partial<Pick<PlatformConfig, "git" | "reconciliation" | "releaseTrack">>;

const fixture = async (value: ConfigInput = testConfigValue()) => {
	let content = JSON.stringify(value);
	const write = vi.fn(async (_path: string, data: string | Uint8Array, options?: FileWriteOptions) => {
		await options?.beforeRename?.();
		content = String(data);
	});
	const config = createTestPaasConfig(async () => content, {}, write);
	await config.load();
	return {
		config,
		write,
		disk: () => content,
		replace: (value: string) => {
			content = value;
		},
	};
};

test("edits defaults with no optional sections in the YAML and keeps the base domain read-only", async () => {
	const { config, disk } = await fixture({
		ingress: { baseDomain: "example.test" },
		dns: { digitalOcean: { apiToken: "token" } },
		services: {},
	});
	const snapshot = config.getEditableConfig();
	expect(snapshot.fields).toContainEqual(expect.objectContaining({ path: "ingress.baseDomain", readOnly: true }));
	await expect(
		config.updateConfig({
			revision: snapshot.revision,
			changes: [{ path: "ingress.baseDomain", value: "other.example.test" }],
		}),
	).rejects.toMatchObject({ kind: "invalid" });
	const saved = await config.updateConfig({
		revision: snapshot.revision,
		changes: [
			{ path: "git.operationTimeoutSeconds", value: 30 },
			{ path: "reconciliation.retryBackoffSeconds", value: 15 },
			{ path: "dns.publicIngressTarget", value: "proxy.example.org" },
		],
	});
	expect(saved.config).toMatchObject({
		git: { pollIntervalSeconds: 300, operationTimeoutSeconds: 30 },
		reconciliation: { retryBackoffSeconds: 15, maxRetryBackoffSeconds: 60 },
		dns: { publicIngressTarget: "proxy.example.org" },
	});
	expect(disk()).not.toMatch(/300|maxRetryBackoffSeconds/);
	await config.updateConfig({
		revision: saved.revision,
		changes: [{ path: "dns.publicIngressTarget", value: "" }],
	});
	expect(config.getDnsConfig().publicIngressTarget).toBeUndefined();
	expect(disk()).not.toContain("publicIngressTarget");
});

test("configuration owns redacted snapshots and replacement-only secret metadata", async () => {
	const { config } = await fixture();
	const snapshot = config.getEditableConfig();
	expect(snapshot.config).toMatchObject({ dns: { digitalOcean: { apiToken: "[redacted]" } } });
	expect(snapshot.fields.find((field) => field.path === "dns.digitalOcean.apiToken")).toMatchObject({
		kind: "secret",
		configured: true,
	});
	expect(config.redact("Bearer token")).toBe("Bearer [redacted]");
	snapshot.fields.length = 0;
	expect(config.getEditableConfig().fields.length).toBeGreaterThan(0);
});

test("save persists YAML before publishing state and redacts replacement credentials", async () => {
	const f = await fixture();
	const snapshot = f.config.getEditableConfig();
	const saved = await f.config.updateConfig({
		revision: snapshot.revision,
		changes: [
			{ path: "git.pollIntervalSeconds", value: 17 },
			{ path: "dns.digitalOcean.apiToken", value: "replacement-secret" },
		],
	});
	expect(f.write).toHaveBeenCalledWith("/etc/paas/config.yaml", expect.any(String), {
		mode: 0o600,
		beforeRename: expect.any(Function),
	});
	expect(f.disk()).toContain("replacement-secret");
	expect(f.config.getGitConfig().pollIntervalSeconds).toBe(17);
	expect(f.config.getDnsConfig().digitalOcean.apiToken).toBe("replacement-secret");
	expect(JSON.stringify(saved)).not.toContain("replacement-secret");
	await f.config.reload();
	expect(f.config.getGitConfig().pollIntervalSeconds).toBe(17);
});

test("persists the release track when the YAML omits the latest default", async () => {
	const f = await fixture();
	const snapshot = f.config.getEditableConfig();
	expect(snapshot.fields).toContainEqual(expect.objectContaining({ path: "releaseTrack", value: "latest" }));
	const saved = await f.config.updateConfig({
		revision: snapshot.revision,
		changes: [{ path: "releaseTrack", value: "stable" }],
	});
	expect(f.disk()).toContain("releaseTrack: stable");
	await f.config.reload();
	expect(f.config.getEditableConfig()).toEqual(saved);
	expect(saved.config).toMatchObject({ releaseTrack: "stable" });
	await expect(
		f.config.updateConfig({ revision: saved.revision, changes: [{ path: "releaseTrack", value: "nightly" }] }),
	).rejects.toMatchObject({ kind: "invalid" });
});

test("failed persistence and invalid or removed settings retain disk and state", async () => {
	const f = await fixture();
	const snapshot = f.config.getEditableConfig();
	for (const change of [
		{ path: "git.pollIntervalSeconds", value: 0 },
		{ path: "metadata.clusterId", value: "changed" },
		{ path: "tailscale.authKey", value: "rejected-key" },
		{ path: "__proto__.polluted", value: true },
		{ path: "dns.digitalOcean.apiToken", value: "" },
	]) {
		await expect(f.config.updateConfig({ revision: snapshot.revision, changes: [change] })).rejects.toMatchObject({
			kind: "invalid",
		});
	}
	expect(f.write).not.toHaveBeenCalled();
	f.write.mockRejectedValueOnce(new Error("disk secret failure"));
	await expect(
		f.config.updateConfig({
			revision: snapshot.revision,
			changes: [{ path: "git.pollIntervalSeconds", value: 8 }],
		}),
	).rejects.toMatchObject({ kind: "unavailable" });
	expect(f.config.getEditableConfig()).toEqual(snapshot);
});

test("stale and externally modified configurations cannot overwrite newer settings", async () => {
	const f = await fixture();
	const snapshot = f.config.getEditableConfig();
	const update = { revision: snapshot.revision, changes: [{ path: "git.pollIntervalSeconds", value: 8 }] };
	const results = await Promise.allSettled([f.config.updateConfig(update), f.config.updateConfig(update)]);
	expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
	const current = f.config.getEditableConfig();
	f.replace(JSON.stringify({ ...testConfigValue(), git: { pollIntervalSeconds: 99, operationTimeoutSeconds: 60 } }));
	await expect(f.config.updateConfig({ ...update, revision: current.revision })).rejects.toMatchObject({
		kind: "conflict",
	});
	expect(f.write).toHaveBeenCalledTimes(1);
});

test("detects an external edit made immediately before atomic replacement", async () => {
	const f = await fixture();
	const snapshot = f.config.getEditableConfig();
	const write = f.write.getMockImplementation()!;
	const external = JSON.stringify({ ...testConfigValue(), releaseTrack: "stable" });
	f.write.mockImplementationOnce(async (...args) => {
		f.replace(external);
		await write(...args);
	});
	await expect(
		f.config.updateConfig({
			revision: snapshot.revision,
			changes: [{ path: "git.pollIntervalSeconds", value: 9 }],
		}),
	).rejects.toMatchObject({ kind: "conflict" });
	expect(f.disk()).toBe(external);
	expect(f.config.getEditableConfig()).toEqual(snapshot);
});

test("the service rejects empty edits and duplicate paths regardless of its entry point", async () => {
	const f = await fixture();
	const revision = f.config.getEditableConfig().revision;
	await expect(f.config.updateConfig({ revision, changes: [] })).rejects.toMatchObject({ kind: "invalid" });
	await expect(
		f.config.updateConfig({
			revision,
			changes: [
				{ path: "git.pollIntervalSeconds", value: 8 },
				{ path: "git.pollIntervalSeconds", value: 9 },
			],
		}),
	).rejects.toMatchObject({ kind: "invalid" });
	expect(f.write).not.toHaveBeenCalled();
});

test("getters retain the previous settings until persistence finishes and a queued reload reads the saved values", async () => {
	const f = await fixture();
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const original = f.write.getMockImplementation()!;
	f.write.mockImplementationOnce(async (...args) => {
		await gate;
		await original(...args);
	});
	const save = f.config.updateConfig({
		revision: f.config.getEditableConfig().revision,
		changes: [{ path: "git.pollIntervalSeconds", value: 29 }],
	});
	const reload = f.config.reload();
	await vi.waitFor(() => expect(f.write).toHaveBeenCalledTimes(1));
	expect(f.config.getGitConfig().pollIntervalSeconds).toBe(5);
	release();
	await Promise.all([save, reload]);
	expect(f.config.getGitConfig().pollIntervalSeconds).toBe(29);
});
