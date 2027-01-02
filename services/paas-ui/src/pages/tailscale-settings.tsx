import type { UiIngressDnsStatus, UiManagementCutover, UiTailscaleStatus } from "@homelab-paas/shared-contracts";
import { useEffect, useState } from "react";

import {
	applyManagementCutover,
	prepareManagementCutover,
	probeManagementCutover,
	readGatewayStatus,
	submitGatewayAction,
} from "../api.ts";

const enrollmentLabel: Record<UiTailscaleStatus["state"], string> = {
	disabled: "Disabled",
	"waiting-for-key": "Waiting for an enrollment key",
	enrolling: "Enrollment in progress",
	"pending-approval": "Waiting for device approval",
	enrolled: "Enrolled",
	outage: "Gateway unavailable",
	"recovery-required": "Replacement key required",
};

const dnsLabel: Record<UiIngressDnsStatus["code"], string> = {
	manual: "Operator-managed DNS",
	"waiting-for-route": "Waiting for route confirmation",
	"provider-retry": "Provider unavailable. The control plane will retry.",
	"ownership-conflict": "DNS ownership requires operator action",
	unknown: "Provider state unknown",
	verified: "Provider records verified. Client caches may still be stale.",
};

type EnrollmentAction = "enable" | "enroll" | "re-enroll";

export const GatewayEnrollmentActions = ({
	status,
	busy,
	submit,
}: {
	status: UiTailscaleStatus;
	busy: boolean;
	submit: (action: EnrollmentAction, key?: string) => Promise<void>;
}) => {
	const [key, setKey] = useState("");
	const enabled = !busy && Boolean(status.revision);
	if (status.state === "disabled")
		return (
			<button type='button' disabled={!enabled} onClick={() => void submit("enable")}>
				Enable gateway
			</button>
		);
	if (status.state === "pending-approval")
		return <p>Approve the device in the Tailscale console. Status refreshes automatically.</p>;
	if (status.state !== "waiting-for-key" && status.state !== "recovery-required") return null;
	const recovery = status.state === "recovery-required";
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (enabled && key) void submit(recovery ? "re-enroll" : "enroll", key).finally(() => setKey(""));
			}}
		>
			<label>
				Auth key{" "}
				<input
					type='password'
					autoComplete='off'
					required
					maxLength={1024}
					value={key}
					onChange={(event) => setKey(event.target.value)}
					disabled={busy}
				/>
			</label>
			<button type='submit' disabled={!enabled || !key}>
				{recovery ? "Submit replacement key" : "Enroll gateway"}
			</button>
		</form>
	);
};

export const TailscaleSettings = ({ baseDomain }: { baseDomain?: string }) => {
	const [status, setStatus] = useState<UiTailscaleStatus>();
	const [readFailed, setReadFailed] = useState(false);
	const [refresh, setRefresh] = useState(0);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const [attempt, setAttempt] = useState<UiManagementCutover & { revision: string }>();
	const [destination, setDestination] = useState<UiManagementCutover>();
	const [proven, setProven] = useState(false);

	useEffect(() => {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout>;
		const read = async () => {
			try {
				const next = await readGatewayStatus(controller.signal);
				if (!controller.signal.aborted) {
					setStatus(next);
					setReadFailed(false);
				}
			} catch {
				if (!controller.signal.aborted) {
					setStatus(undefined);
					setReadFailed(true);
				}
			}
			if (!controller.signal.aborted) timer = setTimeout(() => void read(), 5_000);
		};
		void read();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [refresh]);

	useEffect(() => {
		if (!attempt) return;
		const timer = setTimeout(() => setProven(false), Math.max(0, attempt.expiresAt - Date.now()));
		return () => clearTimeout(timer);
	}, [attempt]);

	const active = status?.management?.active;
	const target = active?.network === "tailscale" ? "internet" : "tailscale";
	const verification =
		typeof window === "undefined"
			? undefined
			: new URLSearchParams(window.location.search).get("verify-management");
	const confirmed =
		verification
		&& verification === active?.network
		&& active.origin === window.location.origin
		&& status?.management?.route === "confirmed";
	const canTest =
		!busy
		&& Boolean(
			active
			&& status?.revision
			&& status.management?.route === "confirmed"
			&& (target === "internet" || status.forwardingReady),
		);
	const canApply = canTest && proven && attempt?.network === target && attempt.revision === status?.revision;
	const refreshStatus = () => setRefresh((value) => value + 1);
	const enroll = async (action: EnrollmentAction, authKey?: string) => {
		if (!status?.revision) return;
		setBusy(true);
		setMessage("");
		try {
			await submitGatewayAction(action, status.revision, authKey);
			setMessage("Gateway request accepted. Check the updated enrollment state.");
		} catch {
			setMessage("Could not confirm the gateway request. Refresh status before retrying.");
		} finally {
			setBusy(false);
			refreshStatus();
		}
	};
	const test = async () => {
		if (!status?.revision) return;
		setBusy(true);
		setProven(false);
		setAttempt(undefined);
		setMessage("");
		try {
			const prepared = await prepareManagementCutover(status.revision, target);
			setAttempt({ ...prepared, revision: status.revision });
			try {
				await probeManagementCutover(prepared);
				setProven(true);
				setMessage("Browser reachability verified for two minutes from preparation.");
			} catch {
				setMessage(
					"Browser probe failed. Check probe DNS, TLS, the target port and tailnet grants, then test again.",
				);
			}
		} catch {
			setMessage("Could not prepare cutover. Refresh status, check the target listener and test again.");
		} finally {
			setBusy(false);
		}
	};
	const apply = async () => {
		if (!attempt || !canApply || Date.now() >= attempt.expiresAt) return;
		setBusy(true);
		setProven(false);
		try {
			if (await applyManagementCutover(attempt.attemptId)) {
				setDestination(attempt);
				setMessage("Switch accepted. Open the canonical destination to verify authenticated access.");
			} else {
				setMessage("Switch declined. Refresh status and run a new browser test.");
			}
		} catch {
			setDestination(attempt);
			setMessage("Switch outcome unknown. Check the canonical destination before attempting another switch.");
		} finally {
			setBusy(false);
			refreshStatus();
		}
	};

	return (
		<section aria-label='Tailscale gateway'>
			<h2>Tailscale gateway</h2>
			{verification && (
				<p role='status'>
					{confirmed
						? "Confirmed"
						: "Management access unconfirmed. Check canonical DNS, client caches and sign-in."}
				</p>
			)}
			{status ? (
				<>
					<dl className='summary'>
						<div>
							<dt>Enrollment</dt>
							<dd>{status.observedAt ? enrollmentLabel[status.state] : "Unknown"}</dd>
						</div>
						<div>
							<dt>Node addresses</dt>
							<dd>{status.addresses.join(", ") || "Unavailable"}</dd>
						</div>
						<div>
							<dt>Local forwarding</dt>
							<dd>
								{status.observedAt ? (status.forwardingReady ? "Ready" : "Unavailable") : "Unknown"}
							</dd>
						</div>
						<div>
							<dt>Last observation</dt>
							<dd>{status.observedAt ?? "Unavailable"}</dd>
						</div>
						<div>
							<dt>Management</dt>
							<dd>
								{active?.origin ?? "Unavailable"} · {status.management?.route ?? "unknown"}
							</dd>
						</div>
						<div>
							<dt>Requested network</dt>
							<dd>{status.management?.requested ?? "Unknown"}</dd>
						</div>
						<div>
							<dt>Authentication</dt>
							<dd>{status.management?.auth?.origin ?? "Unavailable"}</dd>
						</div>
						<div>
							<dt>DNS</dt>
							<dd>
								{status.dns?.hostname && `${status.dns.hostname} · `}
								{dnsLabel[status.dns?.code ?? "unknown"]}
							</dd>
						</div>
					</dl>
					{status.state === "outage" && (
						<p>
							Reconciliation will retry. Check daemon connectivity and local forwarding. Reported reason{" "}
							{status.reason}.
						</p>
					)}
					{status.dns?.code === "ownership-conflict" && (
						<p>
							Inspect the exact DNS records and resolve ownership using the host-local DNS actions file.
						</p>
					)}
					{status.observedAt && (
						<GatewayEnrollmentActions key={status.state} status={status} busy={busy} submit={enroll} />
					)}
				</>
			) : (
				<p role='status'>
					{readFailed
						? "Gateway status unavailable. Check management access or sign in again."
						: "Loading gateway status…"}
				</p>
			)}
			<button type='button' onClick={refreshStatus}>
				Refresh gateway status
			</button>
			{active && (
				<>
					<h3>Move management to {target === "internet" ? "the Internet" : "the tailnet"}</h3>
					<p>
						Before testing, point {target === "internet" ? "paas-internet-probe" : "paas-tailnet-probe"}.
						{baseDomain} at the target listener. Keep canonical DNS on the source until apply.
					</p>
					<p>
						After apply, update canonical DNS if you manage it manually and allow caches to expire. Check
						GitHub OAuth permits the active auth hostname and port at /auth/callback.
					</p>
					<button type='button' disabled={!canTest} onClick={() => void test()}>
						Test browser access
					</button>
					<button type='button' disabled={!canApply} onClick={() => void apply()}>
						Apply
					</button>
				</>
			)}
			{message && <p role='status'>{message}</p>}
			{destination && (
				<p>
					<a
						href={`${destination.targetOrigin}/?verify-management=${destination.network}#/cluster`}
						target='_blank'
						rel='noreferrer'
					>
						Open {destination.targetOrigin} to verify management access
					</a>
				</p>
			)}
			{(destination || readFailed || (status?.management && status.management.route !== "confirmed")) && (
				<p>
					If management is unreachable, edit <code>/etc/homelab-paas/config.yaml</code> on the host and
					restart the control plane.
				</p>
			)}
		</section>
	);
};
