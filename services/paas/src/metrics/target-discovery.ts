import { isIPv4 } from "node:net";

import type { IClusterWorkloads, IDockerService } from "../docker/docker-service.ts";
import type { ScrapeTargetGroup } from "./types.ts";

export interface ITargetDiscovery {
	/** Fresh inventory of opted-in running workloads. Docker failures reject the snapshot. */
	listTargets(): Promise<ScrapeTargetGroup[]>;
}

interface DiscoveryInventory extends IClusterWorkloads {
	inspectServiceContainer: IDockerService["inspectServiceContainer"];
}

export class TargetDiscovery implements ITargetDiscovery {
	constructor(
		private readonly inventory: DiscoveryInventory,
		private readonly clusterId: string,
	) {}

	async listTargets(): Promise<ScrapeTargetGroup[]> {
		const workloads = await this.inventory.listClusterWorkloads({ metricsOnly: true });
		const targets = await Promise.all(workloads.map(({ id, serviceId }) => this.target(id, serviceId)));
		return targets.filter((target) => target !== undefined);
	}

	private async target(id: string, serviceId: string): Promise<ScrapeTargetGroup | undefined> {
		const workload = await this.inventory.inspectServiceContainer(serviceId, id);
		if (!workload?.running) return;
		const { labels, networks } = workload;
		const resourceId = labels["homelab-paas.resource"];
		const revision = labels["homelab-paas.revision"];
		const port = Number(labels["homelab-paas.metrics.port"]);
		const path = labels["homelab-paas.metrics.path"];
		const ip = networks[`paas-${this.clusterId}-${serviceId}`]?.address;
		if (
			labels["homelab-paas.cluster"] !== this.clusterId
			|| labels["homelab-paas.role"]
			|| !resourceId
			|| !revision
			|| !labels["homelab-paas.spec"]
			|| labels["homelab-paas.metrics.scrape"] !== "true"
			|| !Number.isInteger(port)
			|| port < 1
			|| port > 65535
			|| !path
			|| !/^\/(?!\/)[^\s?#]*$/.test(path)
			|| /\p{Cc}/u.test(path)
			|| !ip
			|| !isIPv4(ip)
		)
			return;
		return {
			targets: [`${ip}:${port}`],
			labels: {
				cluster: this.clusterId,
				serviceId,
				resourceId,
				revision: /^[a-f\d]{7}/i.test(revision) ? revision.slice(0, 7).toLowerCase() : "unknown",
				containerId: id,
				__metrics_path__: path,
			},
		};
	}
}
