import type { UiPaasUpdateAttempt, UiPaasUpdateHistory, UiPaasVersions } from "@homelab-paas/shared-contracts";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { canSubmitPaasUpdate, watchPaasUpdate } from "./use-paas-update.ts";

const image = `ghcr.io/example/paas@sha256:${"a".repeat(64)}`;
const versions = {
	status: "update-available",
	installed: { version: "v1.0.0" },
	candidate: { version: "v2.0.0", image },
} satisfies UiPaasVersions;
const attempt = {
	attemptId: "accepted-attempt",
	image,
	phase: "checking-health",
	startedAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
} satisfies UiPaasUpdateAttempt;
const idle = { latest: null, recent: [], admission: "idle" } satisfies UiPaasUpdateHistory;
const active = { latest: attempt, recent: [], admission: "active" } satisfies UiPaasUpdateHistory;
type View = Parameters<Parameters<typeof watchPaasUpdate>[0]>[0];
type Api = NonNullable<Parameters<typeof watchPaasUpdate>[1]>;

const fixture = (acceptedId?: string) => {
	const setView = vi.fn<(view: View) => void>();
	const api = {
		readHistory: vi.fn<Api["readHistory"]>().mockResolvedValue(idle),
		readVersions: vi.fn<Api["readVersions"]>().mockResolvedValue(versions),
		submit: vi.fn<Api["submit"]>().mockResolvedValue({ attemptId: attempt.attemptId }),
		readAcceptedId: () => acceptedId,
		rememberAcceptedId: vi.fn(),
	};
	return { api, setView, view: () => setView.mock.lastCall![0] };
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test("recovers an interrupted submission without retrying POST", async () => {
	const { api, setView, view } = fixture();
	api.submit.mockRejectedValueOnce(new Error("transport closed"));
	const watcher = watchPaasUpdate(setView, api);
	await vi.advanceTimersByTimeAsync(0);
	expect(canSubmitPaasUpdate(view())).toBe(true);
	api.readHistory.mockRejectedValueOnce(new Error("restarting")).mockResolvedValueOnce(active);
	await Promise.all([watcher.submit(image), watcher.submit(image)]);
	await vi.advanceTimersByTimeAsync(0);
	expect(view()).toMatchObject({ reconnecting: true, unverified: true, versions });
	expect(canSubmitPaasUpdate(view())).toBe(false);
	await vi.advanceTimersByTimeAsync(2_000);
	expect(view()).toMatchObject({ history: active, reconnecting: false });
	expect(api.submit).toHaveBeenCalledTimes(1);
	expect(canSubmitPaasUpdate(view())).toBe(false);
	watcher.stop();
});

test("resumes by tab ID, refreshes the running version after completion, and cancels on navigation", async () => {
	const { api, setView, view } = fixture(attempt.attemptId);
	api.readHistory.mockResolvedValueOnce(active).mockRejectedValueOnce(new Error("offline"));
	const watcher = watchPaasUpdate(setView, api);
	await vi.advanceTimersByTimeAsync(2_000);
	expect(view()).toMatchObject({
		acceptedId: attempt.attemptId,
		history: active,
		unverified: true,
		reconnecting: true,
	});
	api.readHistory.mockResolvedValue({ ...idle, latest: { ...attempt, phase: "succeeded" } });
	api.readVersions.mockResolvedValue({ ...versions, status: "up-to-date", installed: { version: "v2.0.0" } });
	await vi.advanceTimersByTimeAsync(2_000);
	expect(view()).toMatchObject({
		history: { latest: { attemptId: attempt.attemptId, phase: "succeeded" } },
		versions: { installed: { version: "v2.0.0" } },
		unverified: false,
	});
	expect(canSubmitPaasUpdate(view())).toBe(false);
	await vi.advanceTimersByTimeAsync(9_999);
	expect(api.readHistory).toHaveBeenCalledTimes(3);
	watcher.stop();
	expect(api.readHistory.mock.lastCall?.[0].aborted).toBe(true);
	await vi.advanceTimersByTimeAsync(20_000);
	expect(api.readHistory).toHaveBeenCalledTimes(3);
});

test("requires idle admission and rediscovers an ineligible candidate", async () => {
	const { api, setView, view } = fixture();
	api.readHistory.mockResolvedValueOnce(undefined).mockResolvedValueOnce(active);
	const watcher = watchPaasUpdate(setView, api);
	await vi.advanceTimersByTimeAsync(0);
	expect(canSubmitPaasUpdate(view())).toBe(false);
	await vi.advanceTimersByTimeAsync(10_000);
	expect(canSubmitPaasUpdate(view())).toBe(false);
	await vi.advanceTimersByTimeAsync(2_000);
	expect(canSubmitPaasUpdate(view())).toBe(true);
	const refreshed = { ...versions, candidate: { ...versions.candidate, image: `${image}-new` } };
	api.submit.mockResolvedValueOnce({ code: "ineligible", message: "The selected image changed" });
	api.readVersions.mockResolvedValueOnce(refreshed);
	await watcher.submit(image);
	await vi.advanceTimersByTimeAsync(0);
	expect(view().versions).toEqual(refreshed);
	expect(canSubmitPaasUpdate(view())).toBe(true);
	watcher.stop();
});

test("switches tracks during discovery and refreshes and submits the selected track", async () => {
	const { api, setView, view } = fixture();
	const latest = { ...versions, candidate: { version: "b".repeat(40), image } };
	api.readVersions
		.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve(versions), 1)))
		.mockResolvedValue(latest);
	const watcher = watchPaasUpdate(setView, api);
	await vi.advanceTimersByTimeAsync(0);
	expect(api.readVersions).toHaveBeenLastCalledWith(expect.any(AbortSignal), "stable");
	watcher.selectTrack("latest");
	expect(view()).toMatchObject({ track: "latest", loading: true });
	await vi.advanceTimersByTimeAsync(1);
	expect(view().versions).toEqual(latest);
	expect(setView.mock.calls.some(([state]) => state.versions === versions)).toBe(false);
	watcher.refresh();
	await vi.advanceTimersByTimeAsync(0);
	expect(api.readVersions).toHaveBeenLastCalledWith(expect.any(AbortSignal), "latest");
	await watcher.submit(image);
	expect(api.submit).toHaveBeenCalledWith(image, expect.any(AbortSignal), "latest");
	watcher.stop();
});
