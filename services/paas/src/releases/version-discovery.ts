import type { UiPaasReleaseTrack, UiPaasVersions } from "@homelab-paas/shared-contracts";

import { createLogger } from "../util/logger.ts";
import { ReleaseSourceError, type IGithubReleaseSource } from "./github-release-source.ts";
import { buildRevisionPattern, stableVersionPattern } from "./types.ts";

export interface IVersionDiscovery {
	/** Reads release state. Only an update-available result identifies an eligible upgrade image. */
	discover(track?: UiPaasReleaseTrack): Promise<UiPaasVersions>;
}

export class VersionDiscovery implements IVersionDiscovery {
	private readonly log = createLogger(VersionDiscovery.name);
	private readonly pending = new Map<UiPaasReleaseTrack, Promise<UiPaasVersions>>();

	constructor(
		private readonly source: IGithubReleaseSource,
		private readonly buildVersion: string | undefined,
		private readonly buildRevision: string,
	) {}

	discover(track: UiPaasReleaseTrack = "latest"): Promise<UiPaasVersions> {
		const active = this.pending.get(track);
		if (active) return active;
		const pending = this.read(track).finally(() => {
			this.pending.delete(track);
		});
		this.pending.set(track, pending);
		return pending;
	}

	private async read(track: UiPaasReleaseTrack): Promise<UiPaasVersions> {
		const version =
			this.buildVersion && stableVersionPattern.test(this.buildVersion) ? this.buildVersion : undefined;
		const installed = {
			version,
			revision: buildRevisionPattern.test(this.buildRevision) ? this.buildRevision : undefined,
		};
		const signal = AbortSignal.timeout(6500);
		try {
			const versions =
				track === "latest"
					? await this.source.listMainCommits(signal)
					: [...new Set(await this.source.listTags(signal))]
							.filter((tag) => tag.length <= 128 && stableVersionPattern.test(tag))
							.sort((left, right) => this.compare(right, left));
			const newest = versions.at(0);
			if (!newest) return { installed, status: "no-releases" };
			const candidate = await this.source.findPublished(versions, signal);
			if (!candidate) return { installed, status: "image-unpublished", unpublishedVersion: newest };
			const unpublishedVersion = newest === candidate.version ? undefined : newest;
			if (track === "latest") {
				const status = await this.compareLatest(installed.revision, candidate.version, signal);
				return { installed, status, candidate, unpublishedVersion };
			}
			const release = await this.source.getRelease(
				candidate.version,
				AbortSignal.any([signal, AbortSignal.timeout(1500)]),
			);
			return {
				installed,
				status: !version
					? installed.revision
						? "update-available"
						: "comparison-unavailable"
					: this.compare(candidate.version, version) > 0
						? "update-available"
						: "up-to-date",
				candidate: { ...candidate, release },
				unpublishedVersion,
			};
		} catch (cause) {
			const error =
				cause instanceof ReleaseSourceError ? cause : new ReleaseSourceError("release-source", { cause });
			this.log.warn({ err: error, reason: error.reason, track }, "PaaS version discovery failed");
			return { installed, status: "discovery-failed", reason: error.reason, message: error.message };
		}
	}

	private async compareLatest(
		installed: string | undefined,
		candidate: string,
		signal: AbortSignal,
	): Promise<"comparison-unavailable" | "update-available" | "up-to-date"> {
		if (!installed) return "comparison-unavailable";
		if (installed === candidate) return "up-to-date";
		const comparison = await this.source.compareCommits(installed, candidate, signal);
		if (comparison === "ahead") return "update-available";
		if (comparison === "behind" || comparison === "identical") return "up-to-date";
		return "comparison-unavailable";
	}

	private compare(left: string, right: string): number {
		const rightParts = right.slice(1).split(".");
		for (const [index, part] of left.slice(1).split(".").entries()) {
			const difference = BigInt(part) - BigInt(rightParts.at(index)!);
			if (difference !== 0n) return difference > 0n ? 1 : -1;
		}
		return 0;
	}
}
