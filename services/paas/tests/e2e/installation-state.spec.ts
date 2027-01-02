import { expect, test } from "@playwright/test";

import { mkdir, readFile, writeFile } from "../../src/util/file.ts";
import { stringifyYaml } from "../../src/util/yaml.ts";
import { ContainerEnvironment } from "../util/container-environment.ts";
import { artifactDirectory } from "../util/git.ts";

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
