import type { IPaasConfig } from "../config/paas-config.ts";
import { createLogger } from "../util/logger.ts";
import type { IDockerClient } from "./docker-client.ts";
import type { DockerNetwork, Labels } from "./types.ts";

export interface IScraperNetworking {
	/** Serialized, coalesced fresh inventory. Failures are logged and retried by later hints/audits. */
	reconcile(): Promise<void>;
	/** Discard pending work and settle active mutations. */
	stop(): Promise<void>;
}

export interface IScraperDocker {
	listNetworks(): Promise<DockerNetwork[]>;
	listContainers: IDockerClient["listContainers"];
	inspectContainer: IDockerClient["inspectContainer"];
	inspectNetwork: IDockerClient["inspectNetwork"];
	connectNetwork: IDockerClient["connectNetwork"];
	disconnectNetwork: IDockerClient["disconnectNetwork"];
}

export class ScraperNetworking implements IScraperNetworking {
	private readonly log = createLogger(ScraperNetworking.name);
	private running: Promise<void> | undefined;
	private pending = false;
	private stopped = false;

	constructor(
		private readonly docker: IScraperDocker,
		private readonly config: IPaasConfig,
	) {}

	reconcile(): Promise<void> {
		if (this.stopped) return Promise.resolve();
		this.pending = true;
		this.running ??= Promise.resolve().then(() => this.drain());
		return this.running;
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.pending = false;
		await this.running;
	}

	private async drain(): Promise<void> {
		try {
			while (this.pending && !this.stopped) {
				this.pending = false;
				try {
					await this.scan();
				} catch (err) {
					this.log.error({ err }, "Scraper network inventory failed; next event or audit will retry");
				}
			}
		} finally {
			this.running = undefined;
		}
	}

	private ownedNetwork(network: DockerNetwork): boolean {
		const serviceId = network.labels["homelab-paas.service"];
		return Boolean(
			serviceId
			&& network.driver === "bridge"
			&& network.labels["homelab-paas.cluster"] === this.config.getClusterId()
			&& !network.labels["homelab-paas.role"]
			&& network.name === `paas-${this.config.getClusterId()}-${serviceId}`,
		);
	}

	private scraper(labels: Labels): boolean {
		return (
			labels["homelab-paas.cluster"] === this.config.getClusterId()
			&& labels["homelab-paas.metrics-scraper"] === "true"
			&& !labels["homelab-paas.role"]
			&& ["service", "resource", "revision", "spec"].every((key) => Boolean(labels[`homelab-paas.${key}`]))
		);
	}

	private async scan(): Promise<void> {
		const candidates = await this.docker.listContainers({
			all: false,
			labels: {
				"homelab-paas.cluster": this.config.getClusterId(),
				"homelab-paas.metrics-scraper": "true",
			},
		});
		if (!candidates.length) return;
		const networks = await this.docker.listNetworks();
		for (const candidate of candidates) {
			if (this.stopped) return;
			if (!this.scraper(candidate.labels)) continue;
			try {
				const scraper = await this.docker.inspectContainer(candidate.id);
				if (!scraper?.running || !this.scraper(scraper.labels)) continue;
				const home = `paas-${this.config.getClusterId()}-${scraper.labels["homelab-paas.service"]}`;
				for (const entry of networks) {
					if (this.stopped) return;
					if (entry.name === home || !this.ownedNetwork(entry)) continue;
					try {
						const network = await this.docker.inspectNetwork(entry.id);
						if (!network || !this.ownedNetwork(network)) continue;
						const endpoint = scraper.networks[network.name];
						const wanted = Object.hasOwn(
							this.config.getServices(),
							network.labels["homelab-paas.service"]!,
						);
						if (
							endpoint
							&& (!wanted || endpoint.aliases.includes(scraper.labels["homelab-paas.resource"]!))
						) {
							await this.docker.disconnectNetwork(network.id, scraper.id);
							if (wanted) await this.docker.connectNetwork(network.id, scraper.id, []);
						} else if (!endpoint && wanted) await this.docker.connectNetwork(network.id, scraper.id, []);
					} catch (err) {
						this.log.error(
							{ err, containerId: scraper.id, networkId: entry.id },
							"Scraper network attachment failed; next event or audit will retry",
						);
					}
				}
			} catch (err) {
				this.log.error(
					{ err, containerId: candidate.id },
					"Cannot inspect scraper; next event or audit will retry",
				);
			}
		}
	}
}
