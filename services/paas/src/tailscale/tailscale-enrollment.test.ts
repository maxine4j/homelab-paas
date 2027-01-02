import { expect, test, vi } from "vitest";

import type { ITailscaleDocker } from "./tailscale-docker.ts";
import { TailscaleEnrollment } from "./tailscale-enrollment.ts";
import type { ITailscaleStorage } from "./tailscale-storage.ts";
import type { DaemonStatus, EnrollmentRecord } from "./types.ts";

const initial: DaemonStatus = {
	state: "NeedsLogin",
	addresses: [],
	hasNodeKey: false,
	hasAuthUrl: false,
	online: false,
};
const active: DaemonStatus = {
	state: "Running",
	addresses: ["100.64.0.8"],
	nodeId: "known-node",
	hasNodeKey: true,
	hasAuthUrl: false,
	online: true,
};
const authKey = "test-secret-sentinel";

const setup = () => {
	let record: EnrollmentRecord | undefined;
	let time = 0;
	let key: string | undefined = authKey;
	const docker = {
		ensure: vi.fn(async () => ({ id: "gateway", envoyAddress: "172.22.1.9" })),
		remove: vi.fn(async () => {}),
		observe: vi.fn(async (): Promise<DaemonStatus> => initial),
		submit: vi.fn(async () => {}),
		coordinatorAvailable: vi.fn(async () => true),
		forwardingReady: vi.fn(async () => true),
	} satisfies ITailscaleDocker;
	const storage = {
		readRecord: vi.fn(async () => record),
		writeRecord: vi.fn(async (next: EnrollmentRecord) => {
			record = next;
		}),
		hasState: vi.fn(async () => true),
		prepare: vi.fn(async () => {}),
		hasEnrollmentKey: vi.fn(async () => key !== undefined),
		takeEnrollmentKey: vi.fn(async () => {
			const original = key;
			key = undefined;
			return original;
		}),
	} satisfies ITailscaleStorage;
	const mayEnroll = vi.fn(() => true);
	const enrollment = new TailscaleEnrollment(docker, storage, "test", () => time, mayEnroll);
	return {
		docker,
		storage,
		mayEnroll,
		enrollment,
		stage: (next: string) => {
			key = next;
		},
		advance: (ms: number) => {
			time += ms;
		},
	};
};

test("claims the key only after reaching the coordinator and records submission before sending it", async () => {
	const { docker, storage, enrollment } = setup();
	docker.coordinatorAvailable.mockResolvedValueOnce(false);
	await expect(enrollment.observe()).resolves.toMatchObject({ state: "outage" });
	expect(docker.submit).not.toHaveBeenCalled();
	expect(storage.takeEnrollmentKey).not.toHaveBeenCalled();
	await enrollment.observe();
	expect(storage.writeRecord).toHaveBeenCalledWith(expect.objectContaining({ phase: "submitted" }));
	expect(storage.takeEnrollmentKey.mock.invocationCallOrder.at(0)).toBeLessThan(
		storage.writeRecord.mock.invocationCallOrder.at(0)!,
	);
	expect(storage.writeRecord.mock.invocationCallOrder.at(0)).toBeLessThan(
		docker.submit.mock.invocationCallOrder.at(0)!,
	);
});

test("recovers a submitted key by observation after the exec connection is lost", async () => {
	const { docker, storage, enrollment } = setup();
	docker.submit.mockRejectedValueOnce(new Error(authKey));
	expect(await enrollment.observe()).toMatchObject({ state: "enrolling" });
	docker.observe.mockResolvedValueOnce(active);
	expect(await enrollment.observe()).toMatchObject({
		state: "enrolled",
		addresses: active.addresses,
	});
	expect(docker.submit).toHaveBeenCalledTimes(1);
	expect(JSON.stringify(storage.writeRecord.mock.calls)).not.toContain(authKey);
});

test("persists approval evidence and ignores additional keys while pending", async () => {
	const { docker, storage, enrollment, stage } = setup();
	docker.observe
		.mockResolvedValueOnce(initial)
		.mockResolvedValue({ ...initial, state: "NeedsMachineAuth", hasNodeKey: true });
	expect(await enrollment.observe()).toMatchObject({ state: "pending-approval" });
	expect(await storage.readRecord()).toMatchObject({ phase: "approval" });
	stage("another-key");
	expect(await enrollment.observe()).toMatchObject({ state: "pending-approval" });
	docker.observe.mockResolvedValueOnce(active);
	expect(await enrollment.observe()).toMatchObject({ state: "enrolled" });
	expect(await storage.readRecord()).toMatchObject({ phase: "registered", nodeId: active.nodeId });
	expect(docker.submit).toHaveBeenCalledTimes(1);
});

test("accepts a replacement initial key only after the previous submission has settled", async () => {
	const { docker, enrollment, advance, stage } = setup();
	await enrollment.observe();
	stage("new-key");
	expect(await enrollment.observe()).toMatchObject({ state: "enrolling" });
	advance(61_000);
	docker.coordinatorAvailable.mockResolvedValueOnce(false);
	expect(await enrollment.observe()).toMatchObject({ state: "outage" });
	expect(await enrollment.observe()).toMatchObject({ state: "waiting-for-key", reason: "enrollment-failed" });
	expect(docker.submit).toHaveBeenCalledTimes(1);
	await enrollment.observe();
	expect(docker.submit).toHaveBeenLastCalledWith("gateway", "new-key");
});

test("distinguishes unavailable coordination, rejection and missing state", async () => {
	const { docker, storage, enrollment } = setup();
	docker.observe.mockResolvedValueOnce(active);
	await enrollment.observe();
	docker.observe.mockResolvedValueOnce({ ...initial, hasNodeKey: true });
	expect(await enrollment.observe()).toMatchObject({ state: "outage" });
	docker.observe.mockResolvedValueOnce({ ...initial, hasNodeKey: true, hasAuthUrl: true });
	expect(await enrollment.observe()).toMatchObject({ reason: "identity-rejected" });
	expect(docker.submit).not.toHaveBeenCalled();
	storage.hasState.mockResolvedValue(false);
	expect(await enrollment.observe()).toMatchObject({ reason: "identity-lost" });
	docker.observe.mockResolvedValueOnce(initial).mockResolvedValueOnce(active);
	expect(await enrollment.observe()).toMatchObject({ reason: "identity-lost" });
	expect(storage.takeEnrollmentKey).not.toHaveBeenCalled();
	expect(docker.remove).toHaveBeenCalled();
});

test("an appliance with completed onboarding cannot enroll after losing all gateway storage", async () => {
	const { docker, storage, enrollment, mayEnroll } = setup();
	mayEnroll.mockReturnValue(false);
	expect(await enrollment.observe()).toMatchObject({ reason: "identity-lost" });
	expect(storage.takeEnrollmentKey).not.toHaveBeenCalled();
	expect(docker.submit).not.toHaveBeenCalled();
});
