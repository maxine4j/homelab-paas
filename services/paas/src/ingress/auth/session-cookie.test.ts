import { describe, expect, it } from "vitest";

import { readSessionCookie, sessionCookie, stripPlatformCookies } from "./session-cookie.ts";

const origin = "example.test";
const token = "a".repeat(43);

describe("session cookies", () => {
	it("uses a host-only management cookie and distinct network scopes", () => {
		expect(sessionCookie("management", origin, token, 604800)).toBe(
			`__Host-paas_management=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`,
		);
		expect(sessionCookie("internal", origin, token, 2592000)).toContain("Domain=internal.example.test;");
		expect(sessionCookie("public", origin, token, 604800)).toContain("Domain=public.example.test;");
		expect(sessionCookie("internal", origin)).toContain("Max-Age=0");
	});

	it("reads only the selected audience and rejects ambiguous duplicate names", () => {
		const header = `__Host-paas_management=${token}; __Secure-paas_internal=${token}`;
		expect(readSessionCookie(header, "management")).toBe(token);
		expect(readSessionCookie(header, "internal")).toBe(token);
		expect(readSessionCookie(header, "public")).toBeUndefined();
		expect(readSessionCookie(`${header}; __Host-paas_management = other`, "management")).toBeUndefined();
	});

	it("strips all platform cookies from workload requests", () => {
		expect(
			stripPlatformCookies(
				"app=1; __Host-paas_management=a; __Secure-paas_internal=b; __Secure-paas_public=c; __Host-paas_passkey=d; __Host-paas_setup=e; retained=2",
			),
		).toBe("app=1; retained=2");
	});
});
