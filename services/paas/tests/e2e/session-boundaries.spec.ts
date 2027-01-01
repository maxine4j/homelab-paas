import { JwtClient } from "../../src/ingress/auth/jwt-client.ts";
import { atomicWriteFile, readFile } from "../../src/util/file.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { test, expect } from "../util/browser-fixtures.ts";
import { requestHttp } from "../util/http-server.ts";
import { waitFor } from "../util/wait.ts";

const hsts = "strict-transport-security";
const hstsPolicy = "max-age=31536000";

test("HTTPS ingress and OAuth responses enforce one HSTS policy and the HTTP redirect omits it", async ({
	environment: env,
}) => {
	const target = env.url("private", "/version?original=one%20two");
	const redirect = await requestHttp(`http://127.0.0.1:${env.config.ingress.httpPort}/version?original=one%20two`, {
		host: `private.${env.config.ingress.baseDomain}:${env.config.ingress.httpPort}`,
	});
	expect(redirect.status).toBe(301);
	expect(redirect.headers.get("location")).toBe(target);
	expect(redirect.headers.has(hsts)).toBe(false);

	const proxied = await env.request(env.url("public", "/version"));
	expect(proxied.status).toBe(200);
	expect(proxied.headers.get(hsts)).toBe(hstsPolicy);

	const signedOut = await env.request(target);
	expect(signedOut.status).toBe(302);
	expect(signedOut.headers.get(hsts)).toBe(hstsPolicy);
	const loginUrl = env.url("auth", `/oauth/github/login?redirect_uri=${encodeURIComponent(target)}`);
	const chooserUrl = env.url("auth", `/auth/login?redirect_uri=${encodeURIComponent(target)}`);
	expect(signedOut.headers.get("location")).toBe(chooserUrl);
	const chooser = await env.request(chooserUrl);
	expect(chooser.status).toBe(200);
	expect(chooser.headers.get(hsts)).toBe(hstsPolicy);

	const login = await env.request(loginUrl);
	expect(login.status).toBe(302);
	expect(login.headers.get(hsts)).toBe(hstsPolicy);
	expect(new URL(login.headers.get("location")!).pathname).toBe("/authorize");

	const callback = await env.request(env.url("auth", "/auth/callback?state=invalid&code=code"));
	expect(callback.status).toBe(403);
	expect(callback.headers.get(hsts)).toBe(hstsPolicy);

	const localError = await env.request(env.url("", "/health"), `__Secure-paas_session=${env.session()}`);
	expect(localError.status).toBe(404);
	expect(localError.headers.get(hsts)).toBe(hstsPolicy);
});

test("ingress replaces spoofed identity for private workloads and strips it from public workloads", async ({
	environment: env,
}) => {
	const name = "Alice 李";
	const token = new JwtClient(testConfig(env.config), Date.now).issue(
		{ userId: "Alice", email: "alice@example.test", name },
		"session",
	);
	const headers = {
		"X-WEBAUTH-USER": "Mallory",
		"X-WEBAUTH-EMAIL": "mallory@example.test",
		"X-WEBAUTH-FULLNAME": "Mallory",
	};
	for (const service of ["private", "second"]) {
		const response = await env.request(env.url(service, "/identity"), `__Secure-paas_session=${token}`, {
			headers,
		});
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toEqual({
			user: "Alice",
			email: "alice@example.test",
			name: Buffer.from(name, "utf8").toString("latin1"),
		});
	}
	for (const cookie of ["", `__Secure-paas_session=${token}`]) {
		const response = await env.request(env.url("public", "/identity"), cookie, { headers });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ user: "", email: "", name: "" });
	}
	const response = await env.request(env.url("private", "/identity"), "", { headers });
	expect(response.status).toBe(302);
});

test("ingress session boundaries strip platform cookies and reject invalid sessions and return targets", async ({
	environment: env,
}) => {
	const token = env.session();
	const [header, payload, signature] = token.split(".");
	const tampered = `${header}.${payload}.${signature!.startsWith("A") ? "B" : "A"}${signature!.slice(1)}`;
	for (const service of ["public", "private", "second"]) {
		const response = await env.request(
			env.url(service, "/inspect"),
			`app=yes; __Secure-paas_session=${token}; __Host-paas_oauth=nonce; __Host-paas_passkey=attempt`,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ version: "v1", cookie: "app=yes" });
	}
	for (const cookie of [
		"",
		"__Secure-paas_session=invalid",
		`__Secure-paas_session=${tampered}`,
		`__Secure-paas_session=${env.session("Alice", Date.now() - 3601_000)}`,
		`__Secure-paas_session=${env.session("Mallory")}`,
		`__Secure-paas_session=${token}; __Secure-paas_session=${token}`,
	]) {
		const response = await env.request(env.url("private", "/original?q=1"), cookie);
		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe(
			env.url("auth", `/auth/login?redirect_uri=${encodeURIComponent(env.url("private", "/original?q=1"))}`),
		);
	}
	for (const path of ["/auth/check", "/api/ui/services", "/api/ui/auth/passkeys", "/"])
		expect((await env.request(env.url("auth", path))).status).toBe(404);
	for (const action of ["options", "verify"]) {
		expect(
			(
				await env.request(env.url("", `/auth/passkey/${action}`), `__Secure-paas_session=${token}`, {
					method: "POST",
					headers: { origin: new URL(env.url("auth")).origin },
				})
			).status,
		).toBe(404);
	}
	expect((await env.request(env.url("auth", "/oauth/github/login?redirect_uri=https://evil.test/"))).status).toBe(
		400,
	);
	expect((await env.request(env.url("auth", "/auth/callback?state=invalid&code=code"))).status).toBe(403);
});

test("OAuth state is bound to a browser nonce and expired state cannot log in", async ({ environment: env }) => {
	const login = await env.request(
		env.url("auth", `/oauth/github/login?redirect_uri=${encodeURIComponent(env.url("private", "/version"))}`),
	);
	const authorization = new URL(login.headers.get("location")!);
	const provider = await fetch(authorization.href.replace("host.docker.internal", "127.0.0.1"), {
		redirect: "manual",
	});
	const callback = provider.headers.get("location")!;
	for (const cookie of ["", "__Host-paas_oauth=wrong", "__Host-paas_oauth=duplicate; __Host-paas_oauth=duplicate"])
		expect((await env.request(callback, cookie)).status).toBe(403);
	const validCookie = login.headers.getSetCookie().at(0)!.split(";").at(0)!;
	const altered = new URL(callback);
	const tokens = new JwtClient(testConfig(env.config), Date.now);
	const claims = tokens.verify(altered.searchParams.get("state")!, "state");
	expect(claims?.authRevision).toBeDefined();
	altered.searchParams.set("state", `${altered.searchParams.get("state")}tampered`);
	expect((await env.request(altered.href, validCookie)).status).toBe(403);
	const nonce = validCookie.slice("__Host-paas_oauth=".length);
	const expired = new JwtClient(testConfig(env.config), () => Date.now() - 601_000).issue(
		{ nonce, redirectUri: env.url("private", "/version"), authRevision: claims?.authRevision },
		"state",
	);
	altered.searchParams.set("state", expired);
	expect((await env.request(altered.href, validCookie)).status).toBe(403);
	expect(env.github.server.requests.filter((r) => r.method === "POST")).toHaveLength(0);
	altered.searchParams.set(
		"state",
		tokens.issue({ nonce, redirectUri: "https://evil.test/", authRevision: claims?.authRevision }, "state"),
	);
	const external = await env.request(altered.href, validCookie);
	expect(external.status).toBe(400);
	expect(external.headers.getSetCookie().some((cookie) => cookie.startsWith("__Secure-paas_session="))).toBe(false);
});

test("authorization errors fail closed for public ingress", async ({ environment: env }) => {
	const filename = `${env.directory}/var/public/routes.yaml`;
	const original = (await readFile(filename))!;
	await env.compose(["pause", "paas"]);
	try {
		const denied = await env.request(env.url("public", "/version"));
		expect(denied.status).toBe(403);
		expect(denied.headers.get(hsts)).toBe(hstsPolicy);
	} finally {
		await env.compose(["unpause", "paas"]);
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
