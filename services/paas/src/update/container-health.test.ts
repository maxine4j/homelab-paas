import { expect, it, vi } from "vitest";

import type { DockerControlPlaneContainer } from "../docker/types.ts";
import { ContainerHealth } from "./container-health.ts";

const started = Date.parse("2026-01-01T00:00:00Z");
const observation = (completedAt?: string): DockerControlPlaneContainer => ({
	id: "candidate",
	imageId: "image",
	imageReference: "digest",
	name: "paas",
	running: true,
	startedAt: new Date(started).toISOString(),
	health: completedAt
		? { status: "healthy", probes: [{ completedAt, exitCode: 0 }] }
		: { status: "starting", probes: [] },
	config: {},
	host: {},
	networks: {},
});

it.each([
	["2026-01-01T00:00:59.999999999Z", undefined],
	["2026-01-01T00:01:00.000000000Z", "health-timeout"],
	["2026-01-01T00:01:00.000000001Z", "health-timeout"],
] as const)("uses Docker probe completion precision for %s", async (completedAt, result) => {
	let now = started + 59_999;
	const health = new ContainerHealth(
		{ inspectControlPlane: async () => observation(completedAt) },
		() => now,
		async (delay) => {
			now += delay;
		},
	);
	await expect(health.wait("candidate", "image")).resolves.toBe(result);
});

it("bounds the last inspection and ends at the deadline while Docker is starting", async () => {
	let now = started;
	const inspect = vi.fn(async (_id: string, timeout?: number) => {
		if (timeout === 1) now += timeout;
		return observation();
	});
	const health = new ContainerHealth(
		{ inspectControlPlane: inspect },
		() => now,
		async (delay) => {
			now += delay;
		},
	);
	await expect(health.wait("candidate", "image")).resolves.toBe("health-timeout");
	expect(now).toBe(started + 60_000);
	expect(inspect).toHaveBeenLastCalledWith("candidate", 1);
});

it("ends at the deadline when the transport's bounded inspection times out", async () => {
	let now = started + 58_999;
	const inspect = vi.fn(async (_id: string, _timeout?: number) => observation());
	inspect
		.mockImplementationOnce(async () => observation())
		.mockImplementationOnce(async (_id, timeout) => {
			now += timeout ?? 0;
			throw new Error("timed out");
		});
	const health = new ContainerHealth(
		{ inspectControlPlane: inspect },
		() => now,
		async (delay) => {
			now += delay;
		},
	);
	await expect(health.wait("candidate", "image")).resolves.toBe("health-timeout");
	expect(now).toBe(started + 60_000);
});
