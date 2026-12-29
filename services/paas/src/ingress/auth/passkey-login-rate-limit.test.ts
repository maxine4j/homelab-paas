import { expect, test } from "vitest";

import { PasskeyLoginRateLimit } from "./passkey-login-rate-limit.ts";

test("bounds tracked addresses and recovers space when their windows expire", () => {
	let now = 0;
	const limit = new PasskeyLoginRateLimit(() => now);
	for (let index = 0; index < 1024; index++) {
		expect(limit.allow(`2001:db8::${index.toString(16)}`)).toBe(true);
	}
	expect(limit.allow("192.0.2.1")).toBe(false);
	expect(limit.allow("2001:db8::1")).toBe(true);
	now = 300_000;
	expect(limit.allow("192.0.2.1")).toBe(true);
});
