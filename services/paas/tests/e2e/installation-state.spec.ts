import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

import { AuthStore } from "../../src/ingress/auth/auth-store.ts";
import { mkdir, readFile, writeFile } from "../../src/util/file.ts";
import { parseYaml, stringifyYaml } from "../../src/util/yaml.ts";
import { ContainerEnvironment } from "../util/container-environment.ts";
import { artifactDirectory } from "../util/git.ts";

test("production initializer resumes and only issues codes until the first passkey", async () => {
	const env = new ContainerEnvironment();
	const directory = await artifactDirectory(env.cluster);
	const domain = "example.test";
	const token = "test-provider-token";
	const execute = promisify(execFile);
	const cli = async (operation: string, input?: string) => {
		const call = execute(
			"docker",
			[
				"run",
				"--rm",
				"-i",
				"--network",
				"none",
				"--log-driver",
				"none",
				"--read-only",
				"--cap-drop",
				"ALL",
				"--security-opt",
				"no-new-privileges",
				"-v",
				`${directory}/etc:/etc/paas`,
				"-v",
				`${directory}/var:/var/lib/paas`,
				"--entrypoint",
				"node",
				env.paasImage,
				"dist/bootstrap/install-main.js",
				operation,
			],
			{ timeout: 30_000 },
		);
		call.child.stdin!.end(input);
		return (await call).stdout.trim();
	};
	expect(await cli("protocol")).toBe("1");
	const result = await cli("initialize", `${domain}\n${token}\n`);
	expect(result).toMatch(/\tpaas\.internal\.example\.test\tincomplete$/);
	expect(result).not.toContain(token);
	const config = await readFile(`${directory}/etc/config.yaml`);
	expect(parseYaml(config!, "bootstrap")).toEqual({
		ingress: { baseDomain: domain },
		dns: { digitalOcean: { apiToken: token } },
		services: {},
	});
	const first = (await cli("setup-code")).split("\t")[0]!;
	expect(await cli("initialize")).toBe(result);
	const second = (await cli("setup-code")).split("\t")[0]!;
	const auth = new AuthStore(`${directory}/var/platform/auth/auth.sqlite`, domain);
	await auth.open();
	try {
		expect(auth.checkSetupCode(first).state).not.toBe("authorized");
		const checked = auth.checkSetupCode(second);
		if (checked.state !== "authorized") throw new Error("Replacement code rejected");
		auth.completeSetup({
			generation: checked.generation,
			username: "Alice",
			email: "alice@example.test",
			userHandle: new Uint8Array(32),
			credential: { id: "credential", publicKey: Uint8Array.of(1), counter: 0 },
		});
	} finally {
		auth.close();
	}
	expect(await cli("identity")).toBe(result.replace("incomplete", "complete"));
	expect(await cli("setup-code")).toBe("complete");
	expect(await readFile(`${directory}/etc/config.yaml`)).toBe(config);
});

for (const state of ["missing", "corrupt"] as const) {
	test(`the production entry point refuses a ${state} authentication database`, async () => {
		const env = new ContainerEnvironment();
		const directory = await artifactDirectory(env.cluster);
		const database = `${directory}/var/platform/auth/auth.sqlite`;
		await mkdir(`${directory}/var/platform/auth`, { recursive: true, mode: 0o700 });
		await mkdir(`${directory}/etc`, { recursive: true, mode: 0o700 });
		const config = {
			ingress: { baseDomain: "example.test" },
			dns: { digitalOcean: { apiToken: "never-send-this-token" } },
			services: {},
		};
		await writeFile(`${directory}/etc/config.yaml`, stringifyYaml(config), { mode: 0o600 });
		if (state === "corrupt") await writeFile(database, "damaged", { mode: 0o600 });
		const id = (
			await env.docker([
				"run",
				"-d",
				"--network",
				"none",
				"-v",
				`${directory}/etc:/etc/paas`,
				"-v",
				`${directory}/var:/var/lib/paas`,
				env.paasImage,
			])
		).trim();
		try {
			expect((await env.docker(["wait", id])).trim()).toBe("1");
			const logs = await env.docker(["logs", id]);
			expect(logs).toContain("Authentication storage is unavailable");
			expect(logs).not.toContain(config.dns.digitalOcean.apiToken);
			expect(await readFile(database)).toBe(state === "missing" ? undefined : "damaged");
		} finally {
			await env.docker(["rm", "-f", id]);
		}
	});
}
