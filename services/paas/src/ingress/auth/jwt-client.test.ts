import jwt from "jsonwebtoken";
import { expect, test } from "vitest";

import { testConfig } from "../../util/test/config.ts";
import { JwtClient } from "./jwt-client.ts";

test("preserves authenticated identity and rejects unsafe header values", () => {
	const client = new JwtClient(testConfig(), () => 10_000);
	const user = { userId: "alice", name: "Alice Smith", email: "alice@example.test" };
	expect(client.verify(client.issue(user, "session"), "session")).toEqual(user);
	for (const change of [{ name: "Alice\r\nX-Injected: yes" }, { email: "invalid" }, { userId: "alice\n" }])
		expect(client.verify(client.issue({ ...user, ...change }, "session"), "session")).toBeUndefined();
});

test("verifies session provenance and rejects invalid provider and session ID claims", () => {
	const client = new JwtClient(testConfig(), () => 10_000);
	for (const provider of ["github", "passkey"] as const) {
		const claims = { userId: "alice", provider, sessionId: "random-id" };
		expect(client.verify(client.issue(claims, "session"), "session")).toEqual(claims);
	}
	const config = testConfig().getAuthConfig()!.session;
	const claims = { iss: config.issuer, aud: config.audience, exp: 70, purpose: "session", userId: "alice" };
	for (const change of [{ provider: "unknown" }, { sessionId: "" }, { sessionId: 123 }]) {
		expect(client.verify(jwt.sign({ ...claims, ...change }, config.signingKey), "session")).toBeUndefined();
	}
	const state = { nonce: "nonce", redirectUri: "https://example.test/" };
	expect(
		client.verify(client.issue({ ...state, provider: "github", sessionId: "random-id" }, "state"), "state"),
	).toEqual({
		...state,
		purpose: "state",
		exp: 610,
	});
});

test("validates algorithm, issuer, audience, expiration, purpose and user payload", () => {
	const config = { issuer: "issuer", audience: "audience", signingKey: "a".repeat(32), ttlSeconds: 60 };
	const client = new JwtClient(
		testConfig({ auth: { ...testConfig().getAuthConfig()!, session: config } }),
		() => 10_000,
	);
	const valid = { iss: "issuer", aud: "audience", exp: 70, purpose: "session", userId: "alice" };
	for (const change of [{ iss: "other" }, { aud: "other" }, { exp: 10 }, { purpose: "state" }, { userId: 42 }]) {
		expect(
			client.verify(jwt.sign({ ...valid, ...change }, config.signingKey, { algorithm: "HS256" }), "session"),
		).toBeUndefined();
	}
	const { exp: _exp, ...withoutExpiry } = valid;
	expect(client.verify(jwt.sign(withoutExpiry, config.signingKey), "session")).toBeUndefined();
	expect(client.verify(jwt.sign(valid, config.signingKey, { algorithm: "HS384" }), "session")).toBeUndefined();
	expect(client.verify(jwt.sign(valid, "other"), "session")).toBeUndefined();
});
