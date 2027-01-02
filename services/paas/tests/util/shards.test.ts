import { expect, test } from "vitest";

import { balanceTests } from "../shards.mts";

test("balances execution time even when shards need different numbers of tests", () => {
	const tests = [
		{ name: "short one", seconds: 2 },
		{ name: "long", seconds: 6 },
		{ name: "short two", seconds: 2 },
		{ name: "short three", seconds: 2 },
	];
	const shards = balanceTests(tests, 2);

	expect(shards.map(({ seconds }) => seconds)).toEqual([6, 6]);
	expect(shards.map(({ tests }) => tests.length)).toEqual([1, 3]);
	expect(shards.flatMap(({ tests }) => tests).sort()).toEqual(tests.map(({ name }) => name).sort());
});
