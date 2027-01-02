import { readFile } from "../../src/util/file.ts";
import { test, expect } from "../util/browser-fixtures.ts";
import { waitFor } from "../util/wait.ts";

test("published workloads control Docker ports, exact auth DNS and listener admission", async ({
	environment: env,
}) => {
	const base = new URL(env.url(""));
	const status = "/auth/status";
	const management = env.url("", status);
	const auth = env.url("auth", status);
	const internalAuth = env.url("auth", status, "internal");
	const ports = async () => {
		const [proxy] = JSON.parse(await env.docker(["inspect", env.envoy]));
		return Object.keys(proxy.HostConfig.PortBindings ?? {}).sort();
	};
	const hasRecord = async (name: string) => {
		const inventory = JSON.parse((await readFile(`${env.directory}/etc/fixture-dns.json`))!);
		return inventory.records.some((record: { name: string }) => record.name === name);
	};
	const action = async (service: string, operation: "pause" | "resume") => {
		const response = await env.request(
			env.url("", `/api/ui/services/${service}/${operation}`),
			env.managementCookie,
			{
				method: "POST",
				headers: { origin: base.origin, "x-paas-lifecycle": "1" },
				timeoutMs: 30_000,
			},
		);
		expect(response.status).toBe(204);
	};
	const check = async (internet: boolean, login: boolean) => {
		await waitFor(`internet=${internet} login=${login}`, async () => {
			if (JSON.stringify(await ports()) !== JSON.stringify(internet ? ["443/tcp", "80/tcp"] : [])) return false;
			if (!(await env.request(management)).ok || !(await env.request(internalAuth)).ok) return false;
			if (!(await hasRecord("paas.internal")) || !(await hasRecord("auth.internal"))) return false;
			if ((await hasRecord("auth.public")) !== login) return false;
			if (internet) {
				if ((await env.request(auth)).ok !== login) return false;
				if ((await env.request(management, "", { internet: true })).ok) return false;
				if ((await env.request(internalAuth, "", { internet: true })).ok) return false;
			}
			return true;
		});
	};
	await check(true, true);
	await action("private", "pause");
	await check(true, true);
	await action("second", "pause");
	await check(true, false);
	expect((await env.request(env.url("public", "/version"))).status).toBe(200);
	await action("public", "pause");
	await check(false, false);
	await action("public", "resume");
	await check(true, false);
	await action("private", "resume");
	await check(true, true);
});
