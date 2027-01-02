import { expect, test, vi } from "vitest";

import { EnvoyReconciler } from "./envoy-reconciler.ts";

test("coalesces event bursts and retains a queued health check", async () => {
	const first = Promise.withResolvers<string>();
	const ensure = vi.fn(async (_options?: { checkHealth?: boolean }) => "same").mockReturnValueOnce(first.promise);
	const repaired = vi.fn(async () => {});
	const reconciler = new EnvoyReconciler({ ensure, managementReady: async () => true }, repaired);
	reconciler.trigger();
	for (let index = 0; index < 15; index++) reconciler.trigger();
	reconciler.trigger(true);
	expect(ensure.mock.calls).toEqual([[{ checkHealth: false }]]);
	first.resolve("same");
	await vi.waitFor(() => expect(ensure.mock.calls).toEqual([[{ checkHealth: false }], [{ checkHealth: true }]]));
	await reconciler.stop();
	expect(repaired).toHaveBeenCalledOnce();
});
