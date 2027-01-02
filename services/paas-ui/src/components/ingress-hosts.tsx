import type { UiIngressHost } from "@homelab-paas/shared-contracts";
import { ExternalLink } from "lucide-react";

const networkLabel = { internet: "Internet", tailscale: "Tailnet" };
const authLabel = (auth: boolean) => (auth ? "PaaS authentication required" : "No PaaS authentication");

export const IngressHosts = ({ hosts }: { hosts: UiIngressHost[] }) => (
	<ul className='resource-ingress-observations'>
		{hosts.map(({ hostname, kind, active, desired }) => (
			<li key={kind}>
				<span>{kind === "primary" ? "Primary alias" : "Resource hostname"} </span>
				{active ? (
					<a href={active.url} target='_blank' rel='noreferrer'>
						{hostname} <ExternalLink aria-hidden='true' />
					</a>
				) : (
					<span>{hostname}</span>
				)}
				{active ? (
					<div>
						{networkLabel[active.network]} · {authLabel(active.auth)}
					</div>
				) : (
					<div>Route unavailable</div>
				)}
				{desired && (!active || active.network !== desired.network || active.auth !== desired.auth) && (
					<div>
						Configured for {networkLabel[desired.network]} · {authLabel(desired.auth)}
					</div>
				)}
				{!desired && <div>Alias withdrawal pending</div>}
			</li>
		))}
	</ul>
);
