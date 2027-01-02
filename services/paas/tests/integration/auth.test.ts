import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Koa from "koa";
import { expect, test } from "vitest";

import { createAuthRouter } from "../../src/ingress/auth/auth-router.ts";
import { AuthService } from "../../src/ingress/auth/auth-service.ts";
import { AuthStore } from "../../src/ingress/auth/auth-store.ts";
import { createAuthorizationRouter } from "../../src/ingress/auth/authorization-router.ts";
import { PasskeyAttempts } from "../../src/ingress/auth/passkey-attempts.ts";
import { PasskeyAuthentication } from "../../src/ingress/auth/passkey-authentication.ts";
import { PasskeyLoginRateLimit } from "../../src/ingress/auth/passkey-login-rate-limit.ts";
import { PasskeyRegistration } from "../../src/ingress/auth/passkey-registration.ts";
import { PasskeyWebAuthn } from "../../src/ingress/auth/passkey-webauthn.ts";
import type { AuthAudience, AuthScope } from "../../src/ingress/auth/types.ts";
import { EndpointsStore } from "../../src/reconciler/networking/endpoints-store.ts";
import { routeBinding, routeBindingHeader } from "../../src/reconciler/networking/route-binding.ts";
import type { Endpoint } from "../../src/reconciler/networking/types.ts";
import { InMemoryKeyValueStore } from "../../src/store/in-memory-store.ts";
import { mkdtemp, rm } from "../../src/util/file.ts";
import { startTestApi } from "../../src/util/test/router.ts";
import { requestHttp } from "../util/http-server.ts";

const baseDomain = "example.test";
const scopes = {
	management: { origin: "https://paas.internal.example.test", audience: "management" },
	internal: { origin: "https://auth.internal.example.test", audience: "internal" },
	public: { origin: "https://auth.public.example.test", audience: "public" },
} satisfies Record<AuthAudience, AuthScope>;
const appHost = "demo.public.example.test";
const target = `https://${appHost}/original?q=one%20two`;
const id = "Y3JlZGVudGlhbA";
const endpoint = {
	address: "127.0.0.1",
	port: 8080,
	network: "internet",
	auth: true,
	primary: true,
} satisfies Endpoint;
const routeId = "web.demo";
const clientData = (challenge: string) => Buffer.from(JSON.stringify({ challenge })).toString("base64url");
const currentCookie = (response: Response) => {
	const cookie = response.headers.getSetCookie().at(0)?.split(";").at(0);
	if (!cookie) throw new Error("Missing authentication cookie");
	return cookie;
};

test("setup, passkey sign-in and workload authorization share a store with isolated sessions", async () => {
	const directory = await mkdtemp(join(tmpdir(), "integration-auth-"));
	const now = () => 100;
	const store = new AuthStore(join(directory, "auth", "auth.sqlite"), baseDomain, now);
	await store.initializeFresh();
	const code = store.issueSetupCode()!;
	const auth = new AuthService(store);
	const adapter = new PasskeyWebAuthn();
	const nonce = () => randomBytes(32).toString("base64url");
	const userHandle = randomBytes(32);
	const endpoints = new EndpointsStore(new InMemoryKeyValueStore<unknown>(), async () => ["demo"]);
	let currentEndpoint: Endpoint = endpoint;
	await endpoints.set(routeId, currentEndpoint);
	const validReturn = (value: unknown) => (value === target && currentEndpoint?.auth ? value : undefined);
	const routes = createAuthRouter({
		baseDomain,
		scope: (req) => Object.values(scopes).find((scope) => new URL(scope.origin).host === req.headers.host),
		validWorkloadReturn: (value, audience) => (audience === "public" ? validReturn(value) : undefined),
		sessions: auth,
		store,
		login: new PasskeyAuthentication(
			baseDomain,
			store,
			{
				generateAuthentication: (rpId) => adapter.generateAuthentication(rpId),
				parseAssertion: (body) => adapter.parseAssertion(body),
				verifyAuthentication: async () => 0,
			},
			new PasskeyAttempts(now),
			new PasskeyLoginRateLimit(now),
			nonce,
		),
		registration: new PasskeyRegistration(
			baseDomain,
			store,
			{
				generateRegistration: (input) => adapter.generateRegistration(input),
				verifyRegistration: async () => ({ id, publicKey: Uint8Array.of(1), counter: 0 }),
			},
			new PasskeyAttempts(now),
			new PasskeyAttempts(now),
			nonce,
			() => userHandle,
		),
		frontend: { resolve: async () => ({ kind: "file", path: "login.html", content: Buffer.from("Login") }) },
		now,
	});
	const checks = createAuthorizationRouter({
		network: "internet",
		endpoints,
		sessions: auth,
		workloadId: (host) => (host === appHost ? "demo" : undefined),
		authOrigin: () => scopes.public.origin,
		validReturn,
	});
	const api = await startTestApi(new Koa().use(routes.routes()).use(checks.routes()));
	const post = (audience: AuthAudience, path: string, body: unknown, cookie = "") => {
		const { origin } = scopes[audience];
		return requestHttp(
			`${api.origin}${path}`,
			{
				host: new URL(origin).host,
				origin,
				cookie,
				"content-type": "application/json",
				"x-paas-passkey-client-address": "192.0.2.1",
			},
			JSON.stringify(body),
		);
	};
	const check = (cookie = "", binding = routeBinding(routeId, endpoint)) =>
		requestHttp(`${api.origin}/auth/check/original?q=one%20two`, {
			host: appHost,
			cookie,
			[routeBindingHeader]: binding,
			"x-webauth-user": "caller-supplied",
		});
	try {
		const signedOut = await check();
		expect(signedOut.status).toBe(302);
		const loginUrl = new URL(signedOut.headers.get("location")!);
		expect(loginUrl.origin).toBe(scopes.public.origin);
		expect(loginUrl.searchParams.get("redirect_uri")).toBe(target);
		const profile = { code: code.code, username: "alice", email: "alice@example.test" };
		expect((await post("public", "/auth/setup/options", profile)).status).toBe(404);
		const setup = await post("management", "/auth/setup/options", profile);
		expect(setup.status).toBe(200);
		const setupCookie = currentCookie(setup);
		const options = await setup.json();
		const attestation = {
			id,
			rawId: id,
			type: "public-key",
			clientExtensionResults: {},
			response: { clientDataJSON: clientData(options.challenge), attestationObject: "YXR0" },
		};
		expect((await post("management", "/auth/setup/verify", attestation)).status).toBe(400);
		const enrolled = await post("management", "/auth/setup/verify", attestation, setupCookie);
		expect(enrolled.status).toBe(204);
		const managementCookie = currentCookie(enrolled);
		expect(enrolled.headers.get("set-cookie")).not.toContain("Domain=");
		expect(store.issueSetupCode()).toBeUndefined();
		expect((await post("management", "/auth/setup/verify", attestation, setupCookie)).status).toBe(400);
		expect((await check(managementCookie)).status).toBe(302);
		const login = await post("public", "/auth/passkey/options", { redirectUri: target });
		expect(login.status).toBe(200);
		const loginCookie = currentCookie(login);
		const assertion = {
			id,
			rawId: id,
			type: "public-key",
			response: {
				clientDataJSON: clientData((await login.json()).challenge),
				authenticatorData: "YXV0aA",
				signature: "c2ln",
				userHandle: userHandle.toString("base64url"),
			},
		};
		expect((await post("internal", "/auth/passkey/verify", assertion, loginCookie)).status).toBe(400);
		const signedIn = await post("public", "/auth/passkey/verify", assertion, loginCookie);
		expect(signedIn.status).toBe(200);
		expect(await signedIn.json()).toEqual({ redirectUri: target });
		const publicCookie = currentCookie(signedIn);
		expect(signedIn.headers.get("set-cookie")).toContain("Domain=public.example.test;");
		const allowed = await check(`${publicCookie}; ${managementCookie}; ${loginCookie}; app=retained`);
		expect(allowed.status).toBe(200);
		expect(allowed.headers.get("cookie")).toBe("app=retained");
		expect(allowed.headers.get("x-webauth-user")).toBe("alice");
		expect(allowed.headers.get("x-webauth-email")).toBe("alice@example.test");
		const account = (cookie: string) =>
			requestHttp(`${api.origin}/api/ui/account`, {
				host: new URL(scopes.management.origin).host,
				cookie,
			});
		expect((await account(publicCookie.replace("__Secure-paas_public", "__Host-paas_management"))).status).toBe(
			401,
		);
		expect((await account(managementCookie)).status).toBe(200);
		currentEndpoint = { ...endpoint, auth: false };
		await endpoints.set(routeId, currentEndpoint);
		expect((await check(publicCookie)).status).toBe(403);
		const anonymous = await check(publicCookie, routeBinding(routeId, currentEndpoint));
		expect(anonymous.status).toBe(200);
		expect(anonymous.headers.get("x-webauth-user")).toBeNull();
		currentEndpoint = endpoint;
		await endpoints.set(routeId, currentEndpoint);
		expect((await post("public", "/auth/logout", {}, publicCookie)).status).toBe(204);
		expect((await check(publicCookie)).status).toBe(302);
		expect((await account(managementCookie)).status).toBe(200);
	} finally {
		await api.close();
		store.close();
		await rm(directory, { recursive: true, force: true });
	}
});
