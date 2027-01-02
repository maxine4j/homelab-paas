import { expect, test } from "vitest";

import { lstat, readFile, rm } from "../../src/util/file.ts";
import prepareImages from "../image-setup.ts";
import { ContainerEnvironment } from "../util/container-environment.ts";
import { captureDiagnostics } from "../util/diagnostics.ts";
import { waitFor } from "../util/wait.ts";

test.skipIf(process.env["PAAS_TEST_TAILSCALE_GATEWAY"] !== "1")(
	"one-time approval and managed infrastructure repairs preserve the tailnet identity",
	async () => {
		await prepareImages();
		const env = new ContainerEnvironment();
		const gateway = `${env.cluster}-tailscale`;
		const inspect = async (name: string) => JSON.parse(await env.docker(["inspect", name]))[0];
		const identity = async () => {
			const daemon = JSON.parse(
				await env.docker(["exec", gateway, "tailscale", "status", "--json", "--peers=false"]),
			);
			return { id: daemon.Self.ID, addresses: daemon.TailscaleIPs };
		};
		const admin = async () => (await env.request(env.url("", "/api/ui/account"), env.managementCookie)).ok;
		try {
			await env.start("approval");
			const original = await identity();
			expect(original.id).toBeTruthy();
			expect(original.addresses.length).toBeGreaterThan(0);
			expect(await admin()).toBe(true);
			expect(await readFile(`${env.directory}/run/enrollment.key`)).toBeUndefined();
			expect(await readFile(`${env.directory}/etc/config.yaml`)).not.toContain("authKey");
			expect(await readFile(`${env.directory}/var/platform/tailscale/enrollment.json`)).toContain(original.id);
			const workload = await env.workloadIds("public");
			const assertRepaired = async (name: string, operation: "stop" | "rm") => {
				const before = await inspect(name);
				await env.docker(operation === "stop" ? ["stop", before.Id] : ["rm", "-f", before.Id]);
				await waitFor(
					`${name} repair after ${operation}`,
					async () => {
						const after = await inspect(name);
						return (
							after.State.Running && after.State.StartedAt !== before.State.StartedAt && (await admin())
						);
					},
					90_000,
				);
				expect(await identity()).toEqual(original);
				expect(await env.workloadIds("public")).toEqual(workload);
				expect((await env.request(env.url("public", "/version"))).status).toBe(200);
			};
			for (const name of [gateway, env.envoy]) {
				await assertRepaired(name, "stop");
				await assertRepaired(name, "rm");
			}
			const foreign = `${env.cluster}-foreign`;
			await env.docker([
				"run",
				"-d",
				"--name",
				foreign,
				"--label",
				`homelab-paas.cluster=${env.cluster}`,
				"--network",
				`${gateway}-link`,
				"--entrypoint",
				"/bin/sleep",
				env.image,
				"300",
			]);
			await waitFor(
				"unexpected link attachment disables the gateway",
				async () => !(await env.docker(["ps", "-aq", "--filter", `name=^/${gateway}$`])).trim(),
			);
			expect((await inspect(foreign)).State.Running).toBe(true);
			await env.docker(["rm", "-f", foreign]);
			await waitFor("safe topology restored", admin, 90_000);
			expect(await identity()).toEqual(original);
			await env.docker(["restart", env.controller]);
			await waitFor("session after controller restart", admin);
			expect(await identity()).toEqual(original);

			// Simulate a host boot with persistent Docker objects and an empty /run.
			await env.docker(["stop", "--time", "5", env.controller]);
			await env.docker(["stop", "--time", "5", env.envoy, gateway]);
			const runtime = `${env.directory}/run`;
			await rm(runtime, { recursive: true });
			await env.docker(["start", env.controller]);
			await waitFor("management after loss of runtime mounts", admin, 90_000);
			for (const path of [runtime, `${runtime}/envoy-admin`, `${runtime}/static-ingress`]) {
				const info = await lstat(path);
				expect(info.isDirectory()).toBe(true);
				expect(info.mode & 0o777).toBe(0o700);
			}
			expect((await lstat(`${runtime}/envoy-admin/admin.sock`)).isSocket()).toBe(true);
			expect(await identity()).toEqual(original);
			// A failed probe before the public relay starts must not leave Envoy idle for a minute.
			await env.waitReady("public", "v1", 20_000);
			expect(await env.workloadIds("public")).toEqual(workload);
		} finally {
			try {
				await captureDiagnostics(env);
			} finally {
				await env.close();
			}
		}
	},
	420_000,
);
