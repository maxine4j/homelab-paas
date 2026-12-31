import type { UiPaasVersions } from "@homelab-paas/shared-contracts";

import { createLogger } from "../util/logger.ts";
import { ReleaseSourceError, type IGithubReleaseSource } from "./github-release-source.ts";

const versionPattern = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

export interface IVersionDiscovery {
	/** Reads release state. Only an update-available result identifies an eligible upgrade image. */
	discover(): Promise<UiPaasVersions>;
}

export class VersionDiscovery implements IVersionDiscovery {
	private readonly log = createLogger(VersionDiscovery.name);
	private pending: Promise<UiPaasVersions> | undefined;

	constructor(
		private readonly source: IGithubReleaseSource,
		private readonly buildVersion: string | undefined,
		private readonly buildRevision: string,
	) {}

	discover(): Promise<UiPaasVersions> {
		this.pending ??= this.read().finally(() => {
			this.pending = undefined;
		});
		return this.pending;
	}

	private async read(): Promise<UiPaasVersions> {
		const version = this.buildVersion && versionPattern.test(this.buildVersion) ? this.buildVersion : undefined;
		const installed = {
			version,
			revision: /^[a-f0-9]{40}$/.test(this.buildRevision) ? this.buildRevision : undefined,
		};
		const signal = AbortSignal.timeout(6500);
		try {
			const versions = [...new Set(await this.source.listTags(signal))]
				.filter((tag) => tag.length <= 128 && versionPattern.test(tag))
				.sort((left, right) => this.compare(right, left));
			const newest = versions.at(0);
			if (!newest) return { installed, status: "no-releases" };
			const candidate = await this.source.findPublished(versions, signal);
			if (!candidate) return { installed, status: "image-unpublished", unpublishedVersion: newest };
			const release = await this.source.getRelease(
				candidate.version,
				AbortSignal.any([signal, AbortSignal.timeout(1500)]),
			);
			return {
				installed,
				status: !version
					? "comparison-unavailable"
					: this.compare(candidate.version, version) > 0
						? "update-available"
						: "up-to-date",
				candidate: { ...candidate, release },
				unpublishedVersion: newest === candidate.version ? undefined : newest,
			};
		} catch (cause) {
			const error =
				cause instanceof ReleaseSourceError ? cause : new ReleaseSourceError("release-source", { cause });
			this.log.warn({ err: error, reason: error.reason }, "PaaS version discovery failed");
			return { installed, status: "discovery-failed", reason: error.reason, message: error.message };
		}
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
