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
const claim = { revision: "revision", authKey: "test-secret-sentinel" };

const setup = () => {
	let record: EnrollmentRecord | undefined;
	let time = 0;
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
		archiveState: vi.fn(async () => {}),
	} satisfies ITailscaleStorage;
	const consume = vi.fn(async () => true);
	const enrollment = new TailscaleEnrollment(
		docker,
		storage,
		consume,
		"test",
		() => time,
		() => "archive",
		async () => {},
	);
	return {
		docker,
		storage,
		consume,
		enrollment,
		advance: (ms: number) => {
			time += ms;
		},
	};
};

test("records intent before claiming the key and aborts submission on revision conflict", async () => {
	const { docker, storage, consume, enrollment } = setup();
	consume.mockResolvedValueOnce(false);
	await expect(enrollment.observe(claim)).rejects.toThrow("configuration changed");
	expect(docker.submit).not.toHaveBeenCalled();
	expect(storage.writeRecord).toHaveBeenCalledWith(expect.objectContaining({ phase: "claiming" }));
	expect(storage.writeRecord.mock.invocationCallOrder[0]).toBeLessThan(consume.mock.invocationCallOrder[0]!);
});

test("recovers a submitted key by observation after the exec connection is lost", async () => {
	const { docker, storage, enrollment } = setup();
	docker.submit.mockRejectedValueOnce(new Error(claim.authKey));
	expect(await enrollment.observe(claim)).toMatchObject({ state: "enrolling" });
	docker.observe.mockResolvedValueOnce(active);
	expect(await enrollment.observe({ revision: "consumed" })).toMatchObject({
		state: "enrolled",
		addresses: active.addresses,
	});
	expect(docker.submit).toHaveBeenCalledTimes(1);
	expect(JSON.stringify(storage.writeRecord.mock.calls)).not.toContain(claim.authKey);
});

test("persists approval evidence and ignores additional keys while pending", async () => {
	const { docker, storage, enrollment } = setup();
	docker.observe
		.mockResolvedValueOnce(initial)
		.mockResolvedValue({ ...initial, state: "NeedsMachineAuth", hasNodeKey: true });
	expect(await enrollment.observe(claim)).toMatchObject({ state: "pending-approval" });
	expect(await storage.readRecord()).toMatchObject({ phase: "approval" });
	expect(await enrollment.observe(claim, "another-key")).toMatchObject({ state: "pending-approval" });
	docker.observe.mockResolvedValueOnce(active);
	expect(await enrollment.observe({ revision: "consumed" })).toMatchObject({ state: "enrolled" });
	expect(await storage.readRecord()).toMatchObject({ phase: "registered", nodeId: active.nodeId });
	expect(docker.submit).toHaveBeenCalledTimes(1);
});

test("waits for the coordinator before making interrupted bootstrap eligible for recovery", async () => {
	const { docker, enrollment, advance } = setup();
	await enrollment.observe(claim);
	advance(61_000);
	docker.coordinatorAvailable.mockResolvedValueOnce(false);
	expect(await enrollment.observe({ revision: "consumed" })).toMatchObject({ state: "outage" });
	expect(await enrollment.observe({ revision: "consumed" })).toMatchObject({ reason: "enrollment-failed" });
	expect(docker.submit).toHaveBeenCalledTimes(1);
});

test("distinguishes unavailable coordination, rejection and missing state", async () => {
	const { docker, storage, enrollment } = setup();
	docker.observe.mockResolvedValueOnce(active);
	await enrollment.observe(claim);
	docker.observe.mockResolvedValueOnce({ ...initial, hasNodeKey: true });
	expect(await enrollment.observe(claim, "stale-request")).toMatchObject({ state: "outage" });
	docker.observe.mockResolvedValueOnce({ ...initial, hasNodeKey: true, hasAuthUrl: true });
	expect(await enrollment.observe(claim)).toMatchObject({ reason: "identity-rejected" });
	expect(docker.submit).not.toHaveBeenCalled();
	storage.hasState.mockResolvedValue(false);
	expect(await enrollment.observe(claim)).toMatchObject({ reason: "identity-lost" });
	docker.observe.mockResolvedValueOnce(initial).mockResolvedValueOnce(active);
	expect(await enrollment.observe(claim, "new-key")).toMatchObject({ state: "enrolled" });
	expect(storage.archiveState).toHaveBeenCalledWith("archive");
	expect(docker.submit).toHaveBeenCalledWith("gateway", "new-key", false);
});

test("reauthenticates a confirmed rejected identity in place", async () => {
	const { docker, storage, enrollment } = setup();
	docker.observe.mockResolvedValueOnce(active);
	await enrollment.observe({ revision: "keyless" });
	docker.observe
		.mockResolvedValueOnce({ ...initial, hasNodeKey: true, hasAuthUrl: true })
		.mockResolvedValueOnce(active);
	expect(await enrollment.observe({ revision: "keyless" }, "fresh-key")).toMatchObject({ state: "enrolled" });
	expect(docker.submit).toHaveBeenCalledWith("gateway", "fresh-key", true);
	expect(storage.archiveState).not.toHaveBeenCalled();
	expect(docker.remove).not.toHaveBeenCalled();
});
