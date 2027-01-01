import { expect, test, vi } from "vitest";

import type { ITailscaleDocker } from "./tailscale-docker.ts";
import type { ITailscaleEnrollment } from "./tailscale-enrollment.ts";
import { TailscaleReconciler } from "./tailscale-reconciler.ts";

const setup = () => {
	let now = 0;
	const config = {
		getTailscaleClaim: vi.fn<() => { revision: string } | undefined>(() => ({ revision: "one" })),
		getReconciliationConfig: () => ({ retryBackoffSeconds: 2, maxRetryBackoffSeconds: 3 }),
	};
	const remove = vi.fn(async () => {});
	const docker = { forwardingReady: vi.fn(), remove } as unknown as ITailscaleDocker;
	const observe = vi.fn<ITailscaleEnrollment["observe"]>().mockResolvedValue({
		state: "recovery-required",
		reason: "identity-lost",
		addresses: [],
	});
	const sleep = vi.fn((_ms: number, _signal?: AbortSignal) => new Promise<void>(() => {}));
	const network = { setGatewayAddress: vi.fn(async () => {}) };
	const reconciler = new TailscaleReconciler(config, docker, { observe }, network, sleep, () => now);
	return {
		config,
		remove,
		network,
		observe,
		reconciler,
		sleep,
		advance: (ms: number) => {
			now += ms;
		},
	};
};

test("disabling removes the gateway even if Envoy publication fails", async () => {
	const { config, network, reconciler, remove, sleep } = setup();
	config.getTailscaleClaim.mockReturnValue(undefined);
	network.setGatewayAddress.mockRejectedValueOnce(new Error("Envoy unavailable"));
	reconciler.trigger();
	await vi.waitFor(() => expect(sleep).toHaveBeenLastCalledWith(2000, expect.any(AbortSignal)));
	expect(remove).toHaveBeenCalledOnce();
	expect(reconciler.getStatus().state).toBe("outage");
	expect(reconciler.requestRecovery({ authKey: "unused" })).toBe(false);
	await reconciler.stop();
});

test("coalesces overlapping hints and admits only one fresh recovery request", async () => {
	const { observe, reconciler, sleep } = setup();
	const first = Promise.withResolvers<Awaited<ReturnType<ITailscaleEnrollment["observe"]>>>();
	observe.mockReturnValueOnce(first.promise);
	reconciler.trigger();
	await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(1));
	for (let index = 0; index < 10; index++) reconciler.trigger();
	first.resolve({ state: "recovery-required", reason: "identity-lost", addresses: [] });
	await vi.waitFor(() => expect(sleep).toHaveBeenCalledWith(30_000, expect.any(AbortSignal)));
	expect(observe).toHaveBeenCalledTimes(2);
	expect(reconciler.requestRecovery({ authKey: "test-sentinel" })).toBe(true);
	expect(reconciler.requestRecovery({ authKey: "second" })).toBe(false);
	await vi.waitFor(() => expect(observe).toHaveBeenCalledTimes(3));
	expect(observe).toHaveBeenLastCalledWith({ revision: "one" }, "test-sentinel");
	expect(JSON.stringify(reconciler.getStatus())).not.toContain("test-sentinel");
	await reconciler.stop();
});

test("preserves bounded retry across bursts and returns to regular polling on convergence", async () => {
	const { observe, reconciler, sleep, advance } = setup();
	observe
		.mockRejectedValueOnce(new Error("Docker unavailable"))
		.mockRejectedValueOnce(new Error("Docker unavailable"));
	reconciler.trigger();
	await vi.waitFor(() => expect(sleep).toHaveBeenLastCalledWith(2000, expect.any(AbortSignal)));
	for (let index = 0; index < 10; index++) reconciler.trigger();
	expect(observe).toHaveBeenCalledTimes(1);
	advance(2000);
	reconciler.trigger();
	await vi.waitFor(() => expect(sleep).toHaveBeenLastCalledWith(3000, expect.any(AbortSignal)));
	advance(3000);
	reconciler.trigger();
	await vi.waitFor(() => expect(sleep).toHaveBeenLastCalledWith(30_000, expect.any(AbortSignal)));
	expect(observe).toHaveBeenCalledTimes(3);
	await reconciler.stop();
});
