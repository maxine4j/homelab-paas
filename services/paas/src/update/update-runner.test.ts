import type { UiPaasUpdateAttempt } from "@homelab-paas/shared-contracts";
import { expect, it, vi } from "vitest";

import type { DockerControlPlaneContainer } from "../docker/types.ts";
import { UpdateRunner } from "./update-runner.ts";

const image = "ghcr.io/example/paas@sha256:" + "a".repeat(64);
const priorId = "b".repeat(64);
const helperId = "c".repeat(64);
const oldImage = "sha256:" + "d".repeat(64);
const newImage = "sha256:" + "e".repeat(64);
const pin = "ghcr.io/example/paas:v1";
const time = "2026-01-01T00:00:00.000Z";
const reservation = { attemptId: "attempt", priorId, clusterId: "test", helperHostname: helperId.slice(0, 12) };

const fixture = () => {
	const events: string[] = [];
	const prior: DockerControlPlaneContainer = {
		id: priorId,
		name: "paas",
		imageId: oldImage,
		imageReference: pin,
		running: true,
		startedAt: time,
		config: { labels: { "homelab-paas.cluster": "test", "homelab-paas.role": "control-plane" } },
		health: { status: "healthy", probes: [] },
		host: {},
		networks: {},
	};
	const docker = {
		inspectControlPlane: vi.fn(async (id: string) => {
			if (id === priorId) return { ...prior };
			if (id === "paas-test-control-plane-updater")
				return {
					...prior,
					id: helperId,
					name: id,
					config: {
						labels: {
							"homelab-paas.cluster": "test",
							"homelab-paas.role": "control-plane-updater",
						},
					},
				};
			return null;
		}),
		inspectControlPlaneImage: vi.fn(async (ref: string) => ({
			id: ref === image ? newImage : oldImage,
			config: {},
		})),
		pullImage: vi.fn(async () => {
			events.push("pull");
		}),
		stopContainer: vi.fn(async (id: string) => {
			events.push(id === priorId ? "stop-prior" : "stop-candidate");
			if (id === priorId) prior.running = false;
		}),
		renameContainer: vi.fn(async (_id: string, name: string) => {
			events.push(name === "paas" ? "rename-back" : "retire");
			prior.name = name;
		}),
		startContainer: vi.fn(async (id: string) => {
			events.push(id === priorId ? "start-prior" : "start-candidate");
			if (id === priorId) prior.running = true;
		}),
		removeContainer: vi.fn(async (id: string) => {
			events.push(id === priorId ? "remove-prior" : "remove-candidate");
		}),
	};
	const store = {
		readLatest: vi.fn(async (): Promise<UiPaasUpdateAttempt | undefined> => ({
			attemptId: "attempt",
			image,
			startedAt: time,
			updatedAt: time,
			phase: "preparing",
		})),
		writeLatest: vi.fn(async (attempt: UiPaasUpdateAttempt) => {
			events.push(attempt.phase);
		}),
		readRecovery: vi.fn(async () => undefined),
		isReleased: vi.fn(async (_id: string) => true),
		removeRelease: vi.fn(async (_id: string) => {}),
		writeRecovery: vi.fn(async () => {
			events.push("snapshot");
		}),
		removeRecovery: vi.fn(async () => {
			events.push("remove-recovery");
		}),
	};
	const bootstrap = {
		snapshot: vi.fn(async () => ({ image: pin, bytes: Buffer.from("services:\n  paas:\n    image: " + pin) })),
		writePin: vi.fn(async () => {
			events.push("pin");
		}),
		restore: vi.fn(async () => {
			events.push("restore-pin");
		}),
	};
	const create = vi.fn(async () => {
		events.push("create");
		return "candidate";
	});
	const health = {
		wait: vi.fn(async (id: string): Promise<"health-failed" | "health-timeout" | undefined> => {
			events.push(id === priorId ? "health-prior" : "health-candidate");
			return undefined;
		}),
	};
	let now = Date.parse(time);
	const sleep = vi.fn(async (ms: number) => {
		now += ms;
	});
	const runner = new UpdateRunner(
		docker,
		async () => ({ createControlPlaneReplacement: create }),
		store,
		bootstrap,
		health,
		() => now,
		sleep,
	);
	return { runner, events, docker, store, bootstrap, health, create, sleep };
};

it("does no replacement work while waiting for the matching response release", async () => {
	const { runner, store, events, sleep } = fixture();
	const sleeping = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	store.isReleased.mockResolvedValueOnce(false);
	sleep.mockImplementationOnce(async () => {
		sleeping.resolve();
		await release.promise;
	});
	const run = runner.run(reservation);
	await sleeping.promise;
	expect(events).toEqual([]);
	expect(store.isReleased).toHaveBeenCalledWith(reservation.attemptId);
	release.resolve();
	await expect(run).resolves.toBe("succeeded");
});

it("records a pre-replacement launch failure after 30 seconds without a release", async () => {
	const { runner, store, events, sleep } = fixture();
	store.isReleased.mockResolvedValue(false);
	await expect(runner.run(reservation)).resolves.toBe("failed");
	expect(sleep.mock.calls.flat().reduce((total, ms) => total + ms, 0)).toBe(30_000);
	expect(events).toEqual(["failed"]);
	expect(store.writeLatest).toHaveBeenCalledWith(expect.objectContaining({ failureCode: "launch-failed" }));
});

it("snapshots before pulling and commits the pin only after candidate health", async () => {
	const { runner, events, create } = fixture();
	await runner.run(reservation);
	expect(events).toEqual([
		"snapshot",
		"pulling",
		"pull",
		"replacing",
		"stop-prior",
		"retire",
		"create",
		"start-candidate",
		"checking-health",
		"health-candidate",
		"pin",
		"succeeded",
		"remove-prior",
		"remove-recovery",
	]);
	expect(create).toHaveBeenCalledWith(
		expect.objectContaining({ name: "paas", imageId: oldImage }),
		{ id: oldImage, config: {} },
		image,
		expect.anything(),
	);
});

it("leaves the original running and the pin untouched after pull failure", async () => {
	const { runner, docker, events, store } = fixture();
	docker.pullImage.mockRejectedValueOnce(new Error());
	await runner.run(reservation);
	expect(events).toEqual(["snapshot", "pulling", "failed", "remove-recovery"]);
	expect(store.writeLatest).toHaveBeenLastCalledWith(expect.objectContaining({ failureCode: "pull-failed" }));
});

it("starts rollback immediately when the candidate fails to start", async () => {
	const { runner, docker, events } = fixture();
	docker.startContainer.mockRejectedValueOnce(new Error());
	await runner.run(reservation);
	expect(events.slice(events.indexOf("create"))).toEqual([
		"create",
		"rolling-back",
		"stop-candidate",
		"remove-candidate",
		"rename-back",
		"start-prior",
		"restore-pin",
		"health-prior",
		"rolled-back",
		"remove-recovery",
	]);
});

it("rolls back on a pin write failure and retains recovery when the original fails health", async () => {
	const { runner, bootstrap, health, store, events } = fixture();
	bootstrap.writePin.mockRejectedValueOnce(new Error());
	health.wait.mockResolvedValueOnce(undefined).mockResolvedValueOnce("health-failed");
	await runner.run(reservation);
	expect(events).toContain("restore-pin");
	expect(store.writeLatest).toHaveBeenLastCalledWith(
		expect.objectContaining({
			phase: "rollback-failed",
			failureCode: "restore-failed",
		}),
	);
	expect(store.removeRecovery).not.toHaveBeenCalled();
});

it("attempts to restore the pin even when restarting the original fails", async () => {
	const { runner, docker, health, events } = fixture();
	health.wait.mockResolvedValueOnce("health-timeout");
	docker.startContainer.mockImplementationOnce(async () => {}).mockRejectedValueOnce(new Error());
	await runner.run(reservation);
	expect(events.slice(-2)).toEqual(["restore-pin", "rollback-failed"]);
});

it("verifies restored container health independently of pin restoration", async () => {
	const { runner, bootstrap, docker, events, store } = fixture();
	docker.startContainer.mockRejectedValueOnce(new Error());
	bootstrap.restore.mockImplementationOnce(async () => {
		events.push("restore-pin");
		throw new Error("pin is no longer writable");
	});
	await runner.run(reservation);
	expect(events.slice(-3)).toEqual(["restore-pin", "health-prior", "rollback-failed"]);
	expect(store.removeRecovery).not.toHaveBeenCalled();
});

it("preserves an unrelated container that takes the original name", async () => {
	const { runner, docker, create, events } = fixture();
	const prior = await docker.inspectControlPlane(priorId);
	const inspect = docker.inspectControlPlane.getMockImplementation();
	docker.inspectControlPlane.mockImplementation(async (id) =>
		id === "paas" && prior ? { ...prior, id: "unrelated", imageId: newImage } : ((await inspect?.(id)) ?? null),
	);
	create.mockRejectedValueOnce(new Error());
	const rename = docker.renameContainer.getMockImplementation();
	docker.renameContainer
		.mockImplementationOnce(async (id, name) => rename?.(id, name))
		.mockRejectedValueOnce(new Error("name in use"));
	await runner.run(reservation);
	expect(events).toContain("rollback-failed");
	expect(docker.removeContainer).not.toHaveBeenCalled();
});

it("leaves a different attempt untouched", async () => {
	const { runner, events } = fixture();
	await expect(runner.run({ ...reservation, attemptId: "different" })).rejects.toThrow();
	expect(events).toEqual([]);
});
