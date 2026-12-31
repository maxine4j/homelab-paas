import {
	isTerminalPaasUpdate,
	type UiPaasReleaseTrack,
	type UiPaasUpdateHistory,
	type UiPaasVersions,
} from "@homelab-paas/shared-contracts";
import { useEffect, useRef, useState } from "react";

import { fetchUi, readPaasUpdateHistory, submitPaasUpdate } from "../api.ts";

const storageKey = "paas-update-attempt";
const candidateFreshnessMs = 5 * 60_000;
const readAcceptedId = (): string | undefined => {
	try {
		return sessionStorage.getItem(storageKey) ?? undefined;
	} catch {
		return undefined;
	}
};

const rememberAcceptedId = (attemptId: string): void => {
	try {
		sessionStorage.setItem(storageKey, attemptId);
	} catch {
		// Persisted server status also works when tab storage is disabled.
	}
};

interface UpdateView {
	track: UiPaasReleaseTrack;
	versions?: UiPaasVersions;
	history?: UiPaasUpdateHistory;
	acceptedId?: string;
	loading: boolean;
	reconnecting: boolean;
	unverified: boolean;
	submitting: boolean;
	checkingAdmission?: boolean;
	versionError?: string;
	updateMessage?: string;
}

const initialView: UpdateView = {
	track: "stable",
	loading: true,
	reconnecting: false,
	submitting: false,
	unverified: true,
};

const browserUpdate = {
	readHistory: readPaasUpdateHistory,
	readVersions: (signal: AbortSignal, track: UiPaasReleaseTrack) =>
		fetchUi<UiPaasVersions>(`/cluster/versions?track=${track}`, signal),
	submit: submitPaasUpdate,
	readAcceptedId,
	rememberAcceptedId,
};

export const watchPaasUpdate = (setView: (view: UpdateView) => void, api = browserUpdate) => {
	const controller = new AbortController();
	const { signal } = controller;
	let current: UpdateView = {
		...initialView,
		acceptedId: api.readAcceptedId(),
	};
	let refreshVersions = true;
	let candidateCheckedAt = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const publish = (change: Partial<UpdateView>) => {
		current = { ...current, ...change };
		if (!signal.aborted) setView(current);
	};

	const poll = async () => {
		if (signal.aborted || current.checkingAdmission || current.submitting) return;
		clearTimeout(timer);
		let checkedTrack = current.track;
		publish({ checkingAdmission: true });
		try {
			const history = await api.readHistory(signal);
			if (signal.aborted) return;
			if (!history && (current.history || current.acceptedId)) throw new Error("Update status is unavailable.");
			const latest = history?.latest;
			const prior = current.history?.latest;
			const changed = latest?.attemptId !== prior?.attemptId || latest?.phase !== prior?.phase;
			const admissionChanged = history?.admission !== current.history?.admission;
			const terminal = latest !== null && latest !== undefined && isTerminalPaasUpdate(latest.phase);
			const inProgress =
				history?.admission === "active" && (!terminal || latest?.attemptId !== history.attemptId);
			const verifyVersion =
				refreshVersions
				|| current.reconnecting
				|| (changed && terminal)
				|| (history?.admission !== "active" && admissionChanged)
				|| (history?.admission === "idle"
					&& current.versions?.status === "update-available"
					&& Date.now() - candidateCheckedAt >= candidateFreshnessMs);
			publish({ history, unverified: verifyVersion || inProgress });
			if (verifyVersion) {
				checkedTrack = current.track;
				refreshVersions = false;
				try {
					const versions = await api.readVersions(signal, checkedTrack);
					if (signal.aborted || checkedTrack !== current.track) return;
					candidateCheckedAt = Date.now();
					publish({ versions, versionError: undefined, unverified: inProgress });
				} catch (error) {
					if (signal.aborted || checkedTrack !== current.track) return;
					refreshVersions = true;
					if (history || current.acceptedId) throw error;
					publish({
						versionError: error instanceof Error ? error.message : "Version discovery is unavailable.",
					});
				}
			}
			publish({ reconnecting: false, loading: refreshVersions && !current.versionError });
		} catch {
			refreshVersions = true;
			publish({ reconnecting: true, unverified: true, loading: false });
		} finally {
			publish({ checkingAdmission: false });
			if (!signal.aborted && !current.submitting) {
				if (checkedTrack !== current.track) {
					void poll();
				} else {
					const fast = current.reconnecting || current.history?.admission === "active";
					timer = setTimeout(() => void poll(), fast ? 2_000 : 10_000);
				}
			}
		}
	};

	const refresh = () => {
		refreshVersions = true;
		publish({ loading: true });
		void poll();
	};
	const selectTrack = (track: UiPaasReleaseTrack) => {
		if (current.submitting || current.track === track || signal.aborted) return;
		refreshVersions = true;
		publish({ track, versions: undefined, versionError: undefined, loading: true });
		void poll();
	};
	const submit = async (image: string) => {
		if (signal.aborted || !canSubmitPaasUpdate(current) || current.versions.candidate.image !== image) return;
		if (Date.now() - candidateCheckedAt >= candidateFreshnessMs) {
			refresh();
			return;
		}
		clearTimeout(timer);
		publish({ submitting: true, updateMessage: undefined });
		try {
			const result = await api.submit(image, signal, current.track);
			if ("code" in result) publish({ updateMessage: result.message });
			if (result.attemptId) {
				api.rememberAcceptedId(result.attemptId);
				publish({ acceptedId: result.attemptId });
			}
		} catch {
			publish({ updateMessage: "Could not confirm the update request. Check the saved status below." });
		} finally {
			refreshVersions = true;
			publish({ submitting: false, loading: true, unverified: true });
			void poll();
		}
	};
	void poll();
	return {
		refresh,
		selectTrack,
		submit,
		stop: () => {
			controller.abort();
			clearTimeout(timer);
		},
	};
};

export const usePaasUpdate = () => {
	const [view, setView] = useState(initialView);
	const actions = useRef<ReturnType<typeof watchPaasUpdate>>(undefined);
	useEffect(() => {
		const watcher = watchPaasUpdate(setView);
		actions.current = watcher;
		return () => {
			actions.current = undefined;
			watcher.stop();
		};
	}, []);

	return {
		...view,
		canSubmit: canSubmitPaasUpdate(view),
		refresh: () => actions.current?.refresh(),
		selectTrack: (track: UiPaasReleaseTrack) => actions.current?.selectTrack(track),
		submit: (image: string) => void actions.current?.submit(image),
	};
};

export const canSubmitPaasUpdate = (
	view: UpdateView,
): view is UpdateView & {
	versions: Extract<UiPaasVersions, { candidate: unknown }>;
} =>
	view.versions?.status === "update-available"
	&& view.history?.admission === "idle"
	&& !view.loading
	&& !view.reconnecting
	&& !view.submitting
	&& !view.unverified
	&& !view.checkingAdmission;
