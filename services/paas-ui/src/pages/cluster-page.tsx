import type { UiCluster, UiLogs } from "@homelab-paas/shared-contracts";
import { Network, Package, ScrollText, Settings } from "lucide-react";

import { ConfigEditor } from "../components/config-editor.tsx";
import { ContainerLogs } from "../components/container-logs.tsx";
import { DetailTabs } from "../components/detail-tabs.tsx";
import type { Route } from "../types.ts";
import { PaasVersions } from "./paas-versions.tsx";
import { TailscaleSettings } from "./tailscale-settings.tsx";

export const ClusterPage = ({
	cluster,
	tab = "config",
	logs,
	logError,
	error,
}: {
	cluster?: UiCluster;
	tab?: Extract<Route, { page: "cluster" }>["tab"];
	logs?: UiLogs;
	logError?: string;
	error?: string;
}) => (
	<>
		<div className='page-heading'>
			<div>
				<h1>Cluster</h1>
			</div>
		</div>
		<DetailTabs
			base='#/cluster'
			label='Cluster detail'
			current={tab === "config" ? "" : `/${tab}`}
			tabs={[
				{ path: "", label: "Config", icon: Settings },
				{ path: "/logs", label: "PaaS logs", icon: ScrollText },
				{ path: "/ingress-logs", label: "Ingress logs", icon: Network },
				{ path: "/versions", label: "Versions", icon: Package },
			]}
		/>
		{tab === "versions" ? (
			<PaasVersions />
		) : tab !== "config" ? (
			<section aria-label={tab === "logs" ? "PaaS logs" : "Ingress logs"}>
				<h2>{tab === "logs" ? "PaaS logs" : "Ingress logs"}</h2>
				{logError ? (
					<p role='alert'>{logError}</p>
				) : (
					<ContainerLogs key={logs?.containerId} content={logs?.content} />
				)}
			</section>
		) : cluster ? (
			<>
				<p>Save live settings to the host configuration. Credentials remain private.</p>
				<section aria-label='Cluster details'>
					<dl className='summary'>
						<div>
							<dt>Cluster ID</dt>
							<dd>{cluster.clusterId}</dd>
						</div>
						<div>
							<dt>Base domain</dt>
							<dd>
								{String(
									cluster.fields.find((field) => field.path === "ingress.baseDomain")?.value
										?? "Unavailable",
								)}
							</dd>
						</div>
					</dl>
				</section>
				<TailscaleSettings />
				<ConfigEditor snapshot={cluster} />
			</>
		) : (
			<p role={error ? "alert" : "status"}>{error ?? "Loading cluster data…"}</p>
		)}
	</>
);
