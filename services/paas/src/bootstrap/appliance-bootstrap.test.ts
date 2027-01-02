import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test, vi } from "vitest";

import { AuthStore } from "../ingress/auth/auth-store.ts";
import * as files from "../util/file.ts";
import { parseYaml } from "../util/yaml.ts";
import { ApplianceBootstrap } from "./appliance-bootstrap.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => files.rm(root, { force: true, recursive: true })));
});

const fixture = async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-bootstrap-"));
	roots.push(root);
	const paths = {
		config: join(root, "config.yaml"),
		stagedConfig: join(root, ".bootstrap.yaml"),
		database: join(root, "auth", "auth.sqlite"),
		initialized: join(root, "initialized"),
	};
	const createAuth = (path: string, baseDomain: string) => new AuthStore(path, baseDomain);
	return {
		appliance: new ApplianceBootstrap(files, createAuth, process.geteuid!(), paths),
		paths,
		createAuth,
		input: vi.fn(async () => ({ baseDomain: "example.test", token: 'sensitive"token' })),
	};
};

test("publishes minimal config after initialization and rotates only incomplete setup codes", async () => {
	const { appliance, input, paths } = await fixture();
	await expect(appliance.initialize(input)).resolves.toMatchObject({
		hostname: "paas.internal.example.test",
		setupStatus: "incomplete",
	});
	const config = await files.readFile(paths.config);
	expect(parseYaml(config!, "config")).toEqual({
		ingress: { baseDomain: "example.test" },
		dns: { digitalOcean: { apiToken: 'sensitive"token' } },
		services: {},
	});
	expect((await files.stat(paths.config)).mode & 0o777).toBe(0o600);
	const first = await appliance.issueSetupCode();
	await appliance.initialize(input);
	expect((await appliance.issueSetupCode())?.code).not.toBe(first?.code);
	expect(input).toHaveBeenCalledOnce();
	expect(await files.readFile(paths.stagedConfig)).toBeUndefined();
	expect(await files.readFile(paths.config)).toBe(config);
});

test("resumes a crash before publishing configuration without asking for credentials again", async () => {
	const { appliance, input, createAuth, paths } = await fixture();
	const staged = "ingress: { baseDomain: example.test }\ndns: { digitalOcean: { apiToken: token } }\nservices: {}\n";
	await files.atomicWriteFile(paths.stagedConfig, staged, { mode: 0o600 });
	const auth = createAuth(paths.database, "example.test");
	await auth.initializeFresh();
	auth.close();
	await files.link(paths.database, `${paths.database}.staged`);
	await files.atomicWriteFile(paths.initialized, "example.test\n", { mode: 0o600 });
	await expect(appliance.initialize(input)).resolves.toMatchObject({ setupStatus: "incomplete" });
	expect(input).not.toHaveBeenCalled();
	expect(await files.readFile(paths.config)).toBe(staged);
});

test("fails closed after setup completion and after database loss or corruption", async () => {
	const { appliance, input, createAuth, paths } = await fixture();
	await appliance.initialize(input);
	const auth = createAuth(paths.database, "example.test");
	await auth.open();
	try {
		const issued = auth.issueSetupCode()!;
		const authorized = auth.checkSetupCode(issued.code);
		if (authorized.state !== "authorized") throw new Error("Expected open setup");
		expect(
			auth.completeSetup({
				generation: authorized.generation,
				username: "operator",
				email: "ops@example.test",
				userHandle: new Uint8Array(32).fill(1),
				credential: { id: "credential", publicKey: Uint8Array.of(1), counter: 0 },
			}),
		).toBeDefined();
	} finally {
		auth.close();
	}
	await expect(appliance.issueSetupCode()).resolves.toBeUndefined();
	await files.rm(paths.database);
	await expect(appliance.initialize(input)).rejects.toThrow("Authentication database is missing");
	await expect(files.lstat(paths.database)).rejects.toMatchObject({ code: "ENOENT" });
	await files.atomicWriteFile(paths.database, "broken", { mode: 0o600 });
	await expect(appliance.issueSetupCode()).rejects.toThrow();
	expect(await files.readFile(paths.database)).toBe("broken");
	expect(input).toHaveBeenCalledOnce();
});
