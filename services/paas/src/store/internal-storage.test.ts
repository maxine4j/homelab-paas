import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "vitest";

import * as files from "../util/file.ts";
import { parseYaml } from "../util/yaml.ts";
import { InternalStorage } from "./internal-storage.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => files.rm(root, { recursive: true, force: true })));
});
const fixture = async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-storage-"));
	roots.push(root);
	const storage = new InternalStorage(files, root, join(root, "run"), join(root, "etc"));
	const put = async (name: string, value = "keep") => {
		const path = join(root, name);
		await files.mkdir(join(path, ".."), { recursive: true });
		await files.writeFile(path, value);
	};
	return { root, storage, put };
};

test("generates a private Envoy bootstrap without changing existing TLS or static output", async () => {
	const { root, storage, put } = await fixture();
	await put("services/demo/static/site/index.html", "bundle");
	await put("platform/tls/ingress/ingress.pem", "certificate and key");
	await put("platform/tls/acme-account.pem", "account key");
	await put("platform/envoy/cds.yaml", "existing clusters");
	await files.mkdir(join(root, "run/envoy-admin"), { recursive: true, mode: 0o755 });
	await files.mkdir(join(root, "run/static-ingress"), { mode: 0o755 });
	await put("platform/envoy/envoy.yaml", "previous bootstrap");
	await storage.initialize();
	expect((await files.stat(join(root, "platform/envoy/envoy.yaml"))).mode & 0o777).toBe(0o600);
	for (const directory of [
		"etc/env",
		"services",
		"platform",
		"platform/auth",
		"platform/envoy",
		"platform/git",
		"platform/tailscale",
		"platform/telemetry",
		"platform/tls",
		"platform/tls/ingress",
		"platform/update",
		"run",
		"run/envoy-admin",
		"run/static-ingress",
	]) {
		expect((await files.stat(join(root, directory))).mode & 0o777, directory).toBe(0o700);
	}
	expect((await files.stat(join(root, "platform/grafana/dashboards"))).mode & 0o777).toBe(0o755);
	expect(await files.readFile(join(root, "services/demo/static/site/index.html"))).toBe("bundle");
	expect(await files.readFile(join(root, "platform/tls/ingress/ingress.pem"))).toBe("certificate and key");
	expect(await files.readFile(join(root, "platform/tls/acme-account.pem"))).toBe("account key");
	expect(await files.readFile(join(root, "platform/envoy/cds.yaml"))).toBe("existing clusters");
	const bootstrap = parseYaml((await files.readFile(join(root, "platform/envoy/envoy.yaml")))!, "bootstrap");
	expect(bootstrap).toHaveProperty("admin", {
		address: { pipe: { path: "/run/paas/envoy-admin/admin.sock", mode: 0o600 } },
		allow_paths: [
			{ exact: "/ready" },
			{ exact: "/config_dump" },
			{
				exact: "/stats?filter=%5Elistener_manager%5C.(total_listeners_draining%7Ctotal_filter_chains_draining)%24&format=json",
			},
		],
	});
	expect(bootstrap).toMatchObject({
		dynamic_resources: { cds_config: { path_config_source: { path: "/var/lib/paas/platform/envoy/cds.yaml" } } },
	});
	await put("platform/tls/ingress/ingress.pem", "rotated key");
	await files.rm(join(root, "run"), { recursive: true });
	await storage.initialize();
	expect((await files.stat(join(root, "run/envoy-admin"))).isDirectory()).toBe(true);
	expect((await files.stat(join(root, "run/static-ingress"))).isDirectory()).toBe(true);
	expect(await files.readFile(join(root, "platform/tls/ingress/ingress.pem"))).toBe("rotated key");
});

test("startup refuses to replace a non-socket at the static listener path", async () => {
	const { root, storage, put } = await fixture();
	const path = "run/static-ingress/static.sock";
	await put(path);
	await expect(storage.initialize()).rejects.toThrow("Cannot initialize internal platform storage");
	expect(await files.readFile(join(root, path))).toBe("keep");
});

test("cleanup removes only recognized obsolete internal output and preserves service data and private keys", async () => {
	const { root, storage, put } = await fixture();
	await storage.initialize();
	const retained = [
		"services/gone/volumes/db/data",
		"services/gone/resources/db/credentials.env",
		"platform/auth/auth.sqlite",
		"platform/tailscale/node/tailscaled.state",
		"platform/tls/acme-account.pem",
		"platform/tls/ingress/ingress.pem",
		"platform/ingress-dns.yaml",
		"platform/update/image",
		"services/demo/state.yaml",
		"services/demo/events.yaml",
		"services/demo/health.yaml",
		"services/demo/routes.yaml",
		"platform/unknown",
		"services/demo/static/site/index.html",
		"platform/git/" + "a".repeat(64) + "/objects/keep",
	];
	for (const name of retained) await put(name);
	const obsolete = [
		"services/gone/state.yaml",
		"services/gone/events.yaml",
		"services/gone/health.yaml",
		"services/gone/routes.yaml",
		"platform/git/" + "b".repeat(64) + "/repo.git/HEAD",
		"platform/git/demo/" + "b".repeat(64) + "/HEAD",
		"platform/git/gone/" + "c".repeat(64) + "/HEAD",
		"services/gone/static/site/index.html",
	];
	for (const name of obsolete) await put(name);
	await storage.cleanup(() => ({ services: new Set(["demo"]), git: new Set(["a".repeat(64)]) }));
	for (const name of obsolete) expect(await files.readFile(join(root, name)), name).toBeUndefined();
	for (const name of retained) expect(await files.readFile(join(root, name)), name).toBe("keep");
});

test("maintenance waits for active operations and blocks new operations until deletion finishes", async () => {
	const { storage } = await fixture();
	let release!: () => void;
	const order: string[] = [];
	const active = storage.use(async () => {
		order.push("active");
		await new Promise<void>((resolve) => {
			release = resolve;
		});
	});
	await Promise.resolve();
	const maintenance = storage.maintain(async () => {
		order.push("cleanup");
	});
	const next = storage.use(async () => {
		order.push("next");
	});
	expect(order).toEqual(["active"]);
	release();
	await Promise.all([active, maintenance, next]);
	expect(order).toEqual(["active", "cleanup", "next"]);
});

test("initialization and cleanup refuse symlinked internal directories and preserve their targets", async () => {
	const { root, storage, put } = await fixture();
	await put("service/credentials.env");
	await files.symlink(join(root, "service"), join(root, "platform"));
	await expect(storage.initialize()).rejects.toThrow();
	await expect(storage.cleanup(() => ({ services: new Set(), git: new Set() }))).rejects.toThrow();
	expect(await files.readFile(join(root, "service/credentials.env"))).toBe("keep");
});

test("cleans obsolete static bundles and abandoned writes but preserves new publications and incomplete rollback backups", async () => {
	const { root, storage, put } = await fixture();
	await storage.initialize();
	const abandoned = "demo.state.yaml.12345678-1234-1234-1234-123456789abc.tmp";
	for (const name of [
		"services/demo/static/old/index.html",
		"services/demo/static/.old.json",
		"services/demo/static/live/index.html",
		"services/demo/static/.live.json",
		"services/demo/static/.missing.json",
		"services/demo/static/notes",
		"services/demo/static/.staging-abcd/unfinished",
		"services/demo/static/.staging-abcd.previous/backup",
		"services/demo/" + abandoned,
		"platform/envoy/" + abandoned,
		"platform/tls/ingress/" + abandoned,
		"platform/do-not-delete.tmp",
	])
		await put(name);
	await storage.cleanup(() => ({
		before: Number.MAX_SAFE_INTEGER,
		services: new Set(["demo"]),
		git: new Set(),
		static: new Map([["demo", new Set(["live", "missing"])]]),
	}));
	for (const name of [
		"services/demo/static/old",
		"services/demo/static/.old.json",
		"services/demo/static/.staging-abcd",
		"services/demo/" + abandoned,
		"platform/envoy/" + abandoned,
		"platform/tls/ingress/" + abandoned,
	])
		await expect(files.lstat(join(root, name)), name).rejects.toMatchObject({ code: "ENOENT" });
	expect(await files.readFile(join(root, "services/demo/static/live/index.html"))).toBe("keep");
	expect(await files.readFile(join(root, "platform/do-not-delete.tmp"))).toBe("keep");
	expect(await files.readFile(join(root, "services/demo/static/notes"))).toBe("keep");
	// A backup without proof of complete replacement is retained.
	expect(await files.readFile(join(root, "services/demo/static/.staging-abcd.previous/backup"))).toBe("keep");
	await put("services/demo/static/fresh/index.html");
	await storage.cleanup(() => ({
		before: 0,
		services: new Set(["demo"]),
		git: new Set(),
		static: new Map([["demo", new Set()]]),
	}));
	expect(await files.readFile(join(root, "services/demo/static/fresh/index.html"))).toBe("keep");
});

test("failed maintenance releases waiting operations and can be retried", async () => {
	const { storage } = await fixture();
	const failed = storage.maintain(async () => {
		throw new Error("disk unavailable");
	});
	const next = storage.use(async () => "available");
	await expect(failed).rejects.toThrow("disk unavailable");
	expect(await next).toBe("available");
	await expect(storage.maintain(async () => "retried")).resolves.toBe("retried");
});
