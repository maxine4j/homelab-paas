import { request } from "node:http";

import Koa from "koa";
import { expect, test, vi } from "vitest";

import type { IPasskeyRegistration } from "../ingress/auth/passkey-registration.ts";
import { PasskeyRegistrationError } from "../ingress/auth/passkey-registration.ts";
import { startTestApi } from "../util/test/router.ts";
import { createPaasUiRouter } from "./paas-ui-router.ts";

const managementOrigin = "https://example.test:8443";
const root = "/api/ui/auth/passkeys";
const cookieName = "__Secure-paas_session";
const challenge = "Y2hhbGxlbmdl";
const registrationResponse = {
	id: "Y3JlZGVudGlhbA",
	rawId: "Y3JlZGVudGlhbA",
	type: "public-key",
	clientExtensionResults: {},
	response: {
		clientDataJSON: Buffer.from(JSON.stringify({ challenge })).toString("base64url"),
		attestationObject: "YXR0ZXN0YXRpb24",
		transports: ["internal"],
	},
};

const fixture = async (
	mode: "enabled" | "disabled" | "storage-unavailable" = "enabled",
	authOrigin?: () => string | undefined,
) => {
	const registration = {
		begin: vi.fn<IPasskeyRegistration["begin"]>().mockResolvedValue({ challenge }),
		finish: vi.fn<IPasskeyRegistration["finish"]>().mockResolvedValue(undefined),
	};
	const sessions = {
		verifyManagementSession: (token: string | undefined) =>
			token === "github" || token === "passkey" || token === "legacy"
				? { userId: "owner", canEnrollPasskeys: token === "github" }
				: undefined,
		verifyEnrollmentSession: vi.fn((token: string | undefined) =>
			token === "github" ? { userId: "owner", sessionId: "signed-id" } : undefined,
		),
	};
	const credentials = { listDisplayMetadata: vi.fn((_username: string): { transports: string[] }[] => []) };
	const ui = createPaasUiRouter(
		{
			getCluster: vi.fn(),
			getEvents: vi.fn(),
			listServices: vi.fn(),
			getService: vi.fn(),
			getResource: vi.fn(),
			getLogs: vi.fn(),
			updateConfig: vi.fn(),
		},
		{ refreshAll: vi.fn(), refreshOne: vi.fn() },
		mode === "disabled" ? undefined : sessions,
		() => (mode === "disabled" ? "http://example.test" : managementOrigin),
		undefined,
		undefined,
		undefined,
		mode === "enabled" ? { sessions, registration, credentials, authOrigin } : undefined,
	);
	const server = await startTestApi(new Koa().use(ui.routes()).use(ui.allowedMethods()));
	const send = (suffix = "", body?: string, headers: Record<string, string> = {}) =>
		new Promise<{ status: number | undefined; cache: string | undefined; body: string }>((resolve, reject) => {
			const req = request(
				new URL(root + suffix, server.origin),
				{
					method: body === undefined ? "GET" : "POST",
					headers: {
						host: "example.test:8443",
						origin: managementOrigin,
						cookie: `${cookieName}=github`,
						"content-type": "application/json",
						...headers,
					},
				},
				(response) => {
					response.setEncoding("utf8");
					let data = "";
					response.on("data", (part: string) => {
						data += part;
					});
					response.on("error", reject);
					response.on("end", () =>
						resolve({
							status: response.statusCode,
							cache: response.headers["cache-control"],
							body: data,
						}),
					);
				},
			);
			req.on("error", reject);
			req.end(body);
		});
	return { ...server, send, registration, credentials, sessions };
};

test.each(["disabled", "storage-unavailable"] as const)("reports enrollment unavailable when %s", async (mode) => {
	const f = await fixture(mode);
	try {
		const response = await f.send();
		expect(response).toMatchObject({ status: 200, cache: "no-store" });
		expect(JSON.parse(response.body)).toEqual({
			...(mode === "storage-unavailable" ? { githubUsername: "owner" } : {}),
			enrollment: { state: "unavailable" },
		});
		expect(await f.send("/options", "{}")).toMatchObject({ status: 503, cache: "no-store" });
		expect(f.registration.begin).not.toHaveBeenCalled();
	} finally {
		await f.close();
	}
});

test.each(["passkey", "legacy"])("requires GitHub reauthentication for a %s session", async (token) => {
	const f = await fixture("enabled", () => "https://auth.example.test:9443");
	const headers = { cookie: `${cookieName}=${token}` };
	try {
		f.credentials.listDisplayMetadata.mockReturnValueOnce([{ transports: ["internal"] }]);
		const result = await f.send("?redirect_uri=https://attacker.test&username=other", undefined, headers);
		expect(result).toMatchObject({ status: 200, cache: "no-store" });
		const {
			githubUsername,
			passkeys,
			enrollment: { state, githubLoginUrl },
		} = JSON.parse(result.body);
		expect(githubUsername).toBe("owner");
		expect(passkeys).toEqual([{ transports: ["internal"] }]);
		expect(f.credentials.listDisplayMetadata).toHaveBeenCalledExactlyOnceWith("owner");
		expect(f.sessions.verifyEnrollmentSession).not.toHaveBeenCalled();
		expect(state).toBe("github-required");
		const login = new URL(githubLoginUrl);
		expect(login.origin + login.pathname).toBe("https://auth.example.test:9443/oauth/github/login");
		expect(login.searchParams.get("redirect_uri")).toBe(`${managementOrigin}/#/cluster/auth`);
		expect((await f.send("/options", "{}", headers)).status).toBe(403);
		expect((await f.send("/verify", JSON.stringify(registrationResponse), headers)).status).toBe(403);
		expect(f.registration.begin).not.toHaveBeenCalled();
		expect(f.registration.finish).not.toHaveBeenCalled();
	} finally {
		await f.close();
	}
});

test("rejects duplicate or absent sessions and POSTs with an incorrect authority or Origin", async () => {
	const f = await fixture();
	try {
		for (const cookie of ["", `${cookieName}=github; ${cookieName}=passkey`]) {
			expect((await f.send("", undefined, { cookie })).status).toBe(401);
			expect((await f.send("/options", "{}", { cookie })).status).toBe(401);
		}
		const invalidHeaders: Record<string, string>[] = [
			{ host: "workload.example.test:8443" },
			{ host: "example.test" },
			{ origin: "https://workload.example.test:8443" },
			{ origin: "" },
		];
		for (const headers of invalidHeaders) {
			expect((await f.send("/options", "{}", headers)).status).toBe(403);
			expect((await f.send("/verify", JSON.stringify(registrationResponse), headers)).status).toBe(403);
		}
		expect(f.registration.begin).not.toHaveBeenCalled();
		expect(f.registration.finish).not.toHaveBeenCalled();
	} finally {
		await f.close();
	}
});

test("rejects malformed and oversized JSON before starting or consuming an attempt", async () => {
	const f = await fixture();
	try {
		for (const body of ["", "{", "[]", '{"extra":true}']) {
			expect((await f.send("/options", body)).status).toBe(400);
		}
		expect((await f.send("/options", "{}", { "content-type": "text/plain" })).status).toBe(415);
		expect((await f.send("/verify", JSON.stringify({ oversized: "a".repeat(65_536) }))).status).toBe(413);
		expect((await f.send("/verify", "{}")).status).toBe(400);
		const invalidClientData = {
			...registrationResponse,
			response: { ...registrationResponse.response, clientDataJSON: "e30" },
		};
		expect((await f.send("/verify", JSON.stringify(invalidClientData))).status).toBe(400);
		const invalidTransports = {
			...registrationResponse,
			response: { ...registrationResponse.response, transports: ["invalid"] },
		};
		expect((await f.send("/verify", JSON.stringify(invalidTransports))).status).toBe(400);
		expect(f.registration.begin).not.toHaveBeenCalled();
		expect(f.registration.finish).not.toHaveBeenCalled();
	} finally {
		await f.close();
	}
});

test("returns creation options and reports success after registration completes", async () => {
	const f = await fixture();
	try {
		expect(await f.send()).toEqual({
			status: 200,
			cache: "no-store",
			body: '{"githubUsername":"owner","passkeys":[],"enrollment":{"state":"ready"}}',
		});
		expect(f.sessions.verifyEnrollmentSession).not.toHaveBeenCalled();
		expect(await f.send("/options", "{}")).toEqual({
			status: 200,
			cache: "no-store",
			body: JSON.stringify({ challenge }),
		});
		expect(f.registration.begin).toHaveBeenCalledWith("github", managementOrigin);
		f.registration.finish.mockRejectedValueOnce(
			new PasskeyRegistrationError("unavailable", { cause: new Error("private-value") }),
		);
		expect(await f.send("/verify", JSON.stringify({ ...registrationResponse, extra: true }))).toEqual({
			status: 503,
			cache: "no-store",
			body: '{"message":"Passkey enrollment is unavailable."}',
		});
		expect(await f.send("/verify", JSON.stringify(registrationResponse))).toEqual({
			status: 204,
			cache: "no-store",
			body: "",
		});
		expect(f.registration.finish).toHaveBeenCalledTimes(2);
		expect(f.registration.finish).toHaveBeenLastCalledWith("github", managementOrigin, {
			challenge,
			response: registrationResponse,
		});
	} finally {
		await f.close();
	}
});
