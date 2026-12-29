import { expect, test } from "vitest";

import { PasskeyAttempts } from "./passkey-attempts.ts";

test("consumes a matching attempt only once, leaving mismatched attempts available", async () => {
	const attempts = new PasskeyAttempts<string>(() => 0);
	expect(attempts.add("challenge", "session")).toBe(true);
	expect(attempts.add("challenge", "other")).toBe(false);
	expect(attempts.consume("challenge", (session) => session === "other")).toBeUndefined();
	const consume = async () => attempts.consume("challenge", (session) => session === "session");
	expect(await Promise.all([consume(), consume()])).toEqual(["session", undefined]);
});

test("refuses new attempts at capacity and expires entries before admitting more", () => {
	let now = 0;
	const attempts = new PasskeyAttempts<number>(() => now);
	const loginAttempts = new PasskeyAttempts<string>(() => now);
	for (let index = 0; index < 1024; index++) {
		expect(attempts.add(String(index), index)).toBe(true);
	}
	now = 299_999;
	expect(attempts.add("new", 1)).toBe(false);
	expect(attempts.add("replacement", 2, "2")).toBe(true);
	expect(attempts.add("second replacement", 3, "2")).toBe(false);
	expect(attempts.add("still full", 3)).toBe(false);
	expect(loginAttempts.add("cookie", "https://example.test")).toBe(true);
	expect(attempts.consume("0")).toBe(0);
	expect(attempts.add("new", 1)).toBe(true);
	now = 300_000;
	expect(attempts.consume("1")).toBeUndefined();
	expect(attempts.add("renewed", 2)).toBe(true);
	expect(attempts.consume("new")).toBe(1);
});
