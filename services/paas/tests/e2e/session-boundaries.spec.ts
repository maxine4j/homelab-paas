import { atomicWriteFile, readFile } from "../../src/util/file.ts";
import { test, expect } from "../util/browser-fixtures.ts";
import { requestHttp } from "../util/http-server.ts";
import { waitFor } from "../util/wait.ts";

const hsts = "strict-transport-security";
const hstsPolicy = "max-age=31536000";

test("HTTP redirects to the exact HTTPS workload and HTTPS applies HSTS", async ({ environment: env }) => {
	const target = env.url("private", "/version?original=one%20two");
	const redirect = await requestHttp("http://127.0.0.1/version?original=one%20two", { host: new URL(target).host });
	expect(redirect.status).toBe(301);
	expect(redirect.headers.get("location")).toBe(target);
	expect(redirect.headers.has(hsts)).toBe(false);
	for (const url of [env.url("public"), target, env.url("", "/auth/status")]) {
		expect((await env.request(url)).headers.get(hsts)).toBe(hstsPolicy);
	}
});

test("workload proxy removes caller identity and every platform cookie", async ({ environment: env }) => {
	const headers = { "x-webauth-user": "spoof", "x-webauth-email": "spoof", "x-webauth-fullname": "spoof" };
	const cookie = [
		env.managementCookie,
		env.publicCookie,
		`__Secure-paas_internal=${env.internalToken}`,
		"__Host-paas_passkey=nonce",
		"__Host-paas_setup=attempt",
		"app=keep",
	].join("; ");
	for (const service of ["public", "private"]) {
		const identity = await env.request(env.url(service, "/identity"), cookie, { headers });
		expect(await identity.json()).toEqual(
			service === "private"
				? { user: "Alice", email: "alice@example.test", name: "" }
				: { user: "", email: "", name: "" },
		);
		const inspection = await env.request(env.url(service, "/inspect"), cookie);
		expect(await inspection.json()).toEqual({ version: "v1", cookie: "app=keep" });
	}
});

test("management tokens and workload tokens cannot cross audiences or listeners", async ({ environment: env }) => {
	const management = env.url("", "/api/ui/account");
	const target = env.url("private", "/version");
	expect((await env.request(management, env.managementCookie)).status).toBe(200);
	expect((await env.request(management, env.managementCookie, { internet: true })).ok).toBe(false);
	for (const token of [env.publicToken, env.internalToken]) {
		expect((await env.request(management, `__Host-paas_management=${token}`)).ok).toBe(false);
	}
	for (const token of [env.managementToken, env.internalToken]) {
		expect((await env.request(target, `__Secure-paas_public=${token}`)).status).toBe(302);
	}
	for (const value of [
		management,
		env.url("private", "/", "internal"),
		"https://other.test/",
		target.replace("https:", "http:"),
		target.replace("/version", ":8443/version"),
	]) {
		const login = env.url("auth", "/auth/passkey/options");
		expect(
			(
				await env.request(login, "", {
					method: "POST",
					headers: { origin: new URL(login).origin, "content-type": "application/json" },
					body: JSON.stringify({ redirectUri: value }),
				})
			).ok,
		).toBe(false);
	}
});

test("authorization errors fail closed for public ingress", async ({ environment: env }) => {
	const filename = `${env.directory}/var/services/public/routes.yaml`;
	const original = (await readFile(filename))!;
	await env.docker(["pause", env.controller]);
	try {
		const denied = await env.request(env.url("public", "/version"));
		expect(denied.status).toBe(403);
		expect(denied.headers.get(hsts)).toBe(hstsPolicy);
	} finally {
		await env.docker(["unpause", env.controller]);
	}
	await env.waitReady("public", "v1");
	await atomicWriteFile(filename, "invalid: routes", { mode: 0o600 });
	try {
		await waitFor(
			"public request denied on policy-store failure",
			async () => (await env.request(env.url("public", "/version"))).status === 403,
		);
	} finally {
		await atomicWriteFile(filename, original, { mode: 0o600 });
	}
});
