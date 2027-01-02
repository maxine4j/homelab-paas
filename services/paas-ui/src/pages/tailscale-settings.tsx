import type { UiIngressDnsStatus, UiTailscaleStatus } from "@homelab-paas/shared-contracts";
import { useEffect, useState } from "react";

import { readGatewayStatus } from "../api.ts";

const enrollmentLabel: Record<UiTailscaleStatus["state"], string> = {
	"waiting-for-key": "Waiting for the installer",
	enrolling: "Enrollment in progress",
	"pending-approval": "Waiting for device approval",
	enrolled: "Enrolled",
	outage: "Gateway unavailable",
	"recovery-required": "Gateway identity unavailable",
};

const dnsLabel: Record<UiIngressDnsStatus["code"], string> = {
	manual: "Record managed outside the appliance",
	"waiting-for-route": "Waiting for route confirmation",
	"provider-retry": "Provider unavailable. Retrying.",
	"ownership-conflict": "DNS ownership requires operator action",
	unknown: "Provider state unknown",
	verified: "Provider records verified",
};

export const GatewayStatus = ({ status }: { status: UiTailscaleStatus }) => (
	<>
		<dl className='summary'>
			<div>
				<dt>Enrollment</dt>
				<dd>{enrollmentLabel[status.state]}</dd>
			</div>
			{status.addresses.length > 0 && (
				<div>
					<dt>Tailscale addresses</dt>
					<dd>{status.addresses.join(", ")}</dd>
				</div>
			)}
			<div>
				<dt>HTTPS forwarding</dt>
				<dd>{status.forwardingReady ? "Ready" : "Unavailable"}</dd>
			</div>
			{status.dns && (
				<div>
					<dt>DNS</dt>
					<dd>{dnsLabel[status.dns.code]}</dd>
				</div>
			)}
		</dl>
		{status.state === "pending-approval" && <p>Approve the device in the Tailscale admin console.</p>}
	</>
);

export const TailscaleSettings = () => {
	const [status, setStatus] = useState<UiTailscaleStatus>();
	const [readFailed, setReadFailed] = useState(false);
	const [revision, setRevision] = useState(0);
	useEffect(() => {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const read = async () => {
			try {
				const next = await readGatewayStatus(controller.signal);
				if (!controller.signal.aborted) {
					setStatus(next);
					setReadFailed(false);
				}
			} catch {
				if (!controller.signal.aborted) setReadFailed(true);
			}
			if (!controller.signal.aborted) timer = setTimeout(() => void read(), 5_000);
		};
		void read();
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [revision]);

	return (
		<section className='card' aria-labelledby='tailscale-gateway'>
			<h2 id='tailscale-gateway'>Tailscale gateway</h2>
			{readFailed ? (
				<>
					<p role='alert'>Gateway status is unavailable.</p>
					<button type='button' onClick={() => setRevision((value) => value + 1)}>
						Refresh status
					</button>
				</>
			) : status ? (
				<GatewayStatus status={status} />
			) : (
				<p role='status'>Loading gateway status…</p>
			)}
		</section>
	);
};
