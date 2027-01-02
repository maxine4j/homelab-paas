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
		async () => true,
	);
	await expect(health.wait("candidate", "image")).resolves.toBe(result);
});

it.each([
	["2026-01-01T00:00:00.100000000Z", "health-timeout"],
	["2026-01-01T00:01:00.899900000Z", undefined],
	["2026-01-01T00:01:00.900000000Z", "health-timeout"],
] as const)("retains milliseconds in the Docker start and probe timestamps (%s)", async (completedAt, result) => {
	let now = started + 60_899;
	const healthy = { ...observation(completedAt), startedAt: "2026-01-01T00:00:00.900000000Z" };
	const probe = vi.fn(async () => true);
	const health = new ContainerHealth(
		{ inspectControlPlane: async () => healthy },
		() => now,
		async (delay) => {
			now += delay;
		},
		probe,
	);
	await expect(health.wait("candidate", "image")).resolves.toBe(result);
	expect(probe).toHaveBeenCalledTimes(result === undefined ? 1 : 0);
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
		async () => {
			throw new Error("Management is checked only after Docker health");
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
		async () => false,
	);
	await expect(health.wait("candidate", "image")).resolves.toBe("health-timeout");
	expect(now).toBe(started + 60_000);
});

it("allows time for management HTTPS within the replacement deadline after Docker health", async () => {
	let now = started + 57_000;
	const management = vi
		.fn(async (_id: string, _timeoutMs: number) => false)
		.mockResolvedValueOnce(false)
		.mockResolvedValueOnce(true);
	const health = new ContainerHealth(
		{ inspectControlPlane: async () => observation("2026-01-01T00:00:55Z") },
		() => now,
		async (delay) => {
			now += delay;
		},
		management,
	);
	await expect(health.wait("candidate", "image")).resolves.toBeUndefined();
	expect(management.mock.calls).toEqual([
		["candidate", 3000],
		["candidate", 2000],
	]);
});

it("rejects management HTTPS that answers only after the deadline", async () => {
	let now = started + 59_500;
	const health = new ContainerHealth(
		{ inspectControlPlane: async () => observation("2026-01-01T00:00:55Z") },
		() => now,
		async (delay) => {
			now += delay;
		},
		async (_id, timeoutMs) => {
			expect(timeoutMs).toBe(500);
			now += timeoutMs;
			return true;
		},
	);
	await expect(health.wait("candidate", "image")).resolves.toBe("health-timeout");
});

it("confirms the HTTPS response still belongs to the same container start", async () => {
	const healthy = observation("2026-01-01T00:00:55Z");
	const inspect = vi
		.fn(async () => healthy)
		.mockResolvedValueOnce(healthy)
		.mockResolvedValueOnce({ ...healthy, startedAt: "2026-01-01T00:00:55Z" });
	const health = new ContainerHealth(
		{ inspectControlPlane: inspect },
		() => started + 56_000,
		async () => {},
		async () => true,
	);
	await expect(health.wait("candidate", "image")).resolves.toBe("health-failed");
});
