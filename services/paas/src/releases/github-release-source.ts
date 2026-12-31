import type { UiPaasVersions } from "@homelab-paas/shared-contracts";
import { z } from "zod";

import { buildRevisionPattern, type CommitComparison, type ReleaseCandidate, type ReleaseDetails } from "./types.ts";

const tagList = z.array(z.object({ name: z.string() })).max(100);
const recentCommitLimit = 10;
const commitList = z.array(z.object({ sha: z.string().regex(buildRevisionPattern) })).max(recentCommitLimit);
const comparisonResponse = z.object({ status: z.enum(["ahead", "behind", "identical", "diverged"]) });
const tokenResponse = z.object({ token: z.string().regex(/^[a-zA-Z0-9._~+/-]+=*$/) });
const releaseResponse = z.object({
	tag_name: z.string(),
	name: z.string().nullable(),
	draft: z.literal(false),
	prerelease: z.literal(false),
});
const manifestTypes = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

type Failure = Extract<UiPaasVersions, { status: "discovery-failed" }>["reason"];
const failureMessages: Record<Failure, string> = {
	"source-config":
		"Set PAAS_RELEASE_REPOSITORY to the trusted GitHub owner/repository and restart the control plane.",
	"release-source":
		"Could not list GitHub tags or commits. Check repository visibility, API rate limits, and control-plane connectivity.",
	"registry-access":
		"GHCR denied access. Check that the configured control-plane image package allows anonymous pulls.",
	"registry-unavailable":
		"GHCR could not complete the image check. Check control-plane connectivity, registry availability, and rate limits, then refresh.",
	"registry-digest": "GHCR returned an invalid image digest. Verify the published control-plane image, then refresh.",
};

export class ReleaseSourceError extends Error {
	constructor(
		readonly reason: Failure,
		options?: ErrorOptions,
	) {
		super(failureMessages[reason], options);
	}
}

export interface IGithubReleaseSource {
	listTags(signal: AbortSignal): Promise<string[]>;
	listMainCommits(signal: AbortSignal): Promise<string[]>;
	/** Compares head to base. Returns undefined when GitHub cannot establish a comparison. */
	compareCommits(base: string, head: string, signal: AbortSignal): Promise<CommitComparison | undefined>;
	/** Resolves the first published image tag in caller-supplied order. Registry failures abort the search. */
	findPublished(versions: readonly string[], signal: AbortSignal): Promise<ReleaseCandidate | undefined>;
	getRelease(version: string, signal: AbortSignal): Promise<ReleaseDetails | undefined>;
}

export class GithubReleaseSource implements IGithubReleaseSource {
	constructor(
		private readonly repository: string,
		private readonly request: typeof fetch,
	) {}

	async listTags(signal: AbortSignal): Promise<string[]> {
		this.checkRepository();
		try {
			const tags: string[] = [];
			for (let page = 1; page <= 10; page++) {
				const response = await this.request(
					`https://api.github.com/repos/${this.repository}/tags?per_page=100&page=${page}`,
					{ signal, redirect: "error" },
				);
				if (!response.ok) {
					await response.body?.cancel();
					throw new Error(`GitHub tags returned HTTP ${response.status}`);
				}
				const batch = tagList.parse(await response.json());
				tags.push(...batch.map(({ name }) => name));
				if (batch.length < 100 || !response.headers.get("link")?.includes('rel="next"')) return tags;
			}
			throw new Error("GitHub tag pagination limit exceeded");
		} catch (cause) {
			throw new ReleaseSourceError("release-source", { cause });
		}
	}

	async listMainCommits(signal: AbortSignal): Promise<string[]> {
		this.checkRepository();
		try {
			const response = await this.request(
				`https://api.github.com/repos/${this.repository}/commits?sha=main&per_page=${recentCommitLimit}`,
				{ signal, redirect: "error" },
			);
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(`GitHub commits returned HTTP ${response.status}`);
			}
			return commitList.parse(await response.json()).map(({ sha }) => sha);
		} catch (cause) {
			throw new ReleaseSourceError("release-source", { cause });
		}
	}

	async compareCommits(base: string, head: string, signal: AbortSignal): Promise<CommitComparison | undefined> {
		try {
			const response = await this.request(
				`https://api.github.com/repos/${this.repository}/compare/${base}...${head}?per_page=1`,
				{ signal, redirect: "error" },
			);
			if (!response.ok) {
				await response.body?.cancel();
				return undefined;
			}
			return comparisonResponse.parse(await response.json()).status;
		} catch {
			return undefined;
		}
	}

	async findPublished(versions: readonly string[], signal: AbortSignal): Promise<ReleaseCandidate | undefined> {
		try {
			const repository = this.repository.toLowerCase();
			const scope = encodeURIComponent(`repository:${repository}:pull`);
			const auth = await this.request(`https://ghcr.io/token?service=ghcr.io&scope=${scope}`, {
				signal,
				redirect: "error",
			});
			if (!auth.ok) {
				await auth.body?.cancel();
				this.checkRegistryResponse(auth);
			}
			const payload: unknown = await auth.json().catch(() => undefined);
			const parsed = tokenResponse.safeParse(payload);
			if (!parsed.success) throw new Error("GHCR returned an invalid bearer token response");
			for (const version of versions) {
				const response = await this.request(`https://ghcr.io/v2/${repository}/manifests/${version}`, {
					method: "HEAD",
					headers: { authorization: `Bearer ${parsed.data.token}`, accept: manifestTypes },
					redirect: "error",
					signal,
				});
				if (response.status === 404) continue;
				this.checkRegistryResponse(response);
				const digest = response.headers.get("docker-content-digest");
				if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) throw new ReleaseSourceError("registry-digest");
				return { version, image: `ghcr.io/${repository}@${digest}` };
			}
			return undefined;
		} catch (cause) {
			if (cause instanceof ReleaseSourceError) throw cause;
			throw new ReleaseSourceError("registry-unavailable", { cause });
		}
	}

	async getRelease(version: string, signal: AbortSignal): Promise<ReleaseDetails | undefined> {
		try {
			const response = await this.request(
				`https://api.github.com/repos/${this.repository}/releases/tags/${version}`,
				{ signal, redirect: "error" },
			);
			if (!response.ok) {
				await response.body?.cancel();
				return undefined;
			}
			const release = releaseResponse.parse(await response.json());
			if (release.tag_name !== version) return undefined;
			return {
				title: release.name?.trim().slice(0, 256) || version,
				url: `https://github.com/${this.repository}/releases/tag/${version}`,
			};
		} catch {
			return undefined;
		}
	}

	private checkRepository(): void {
		if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9_.-]+$/i.test(this.repository) || /\/\.{1,2}$/.test(this.repository))
			throw new ReleaseSourceError("source-config");
	}

	private checkRegistryResponse(response: Response): void {
		if (response.status === 200) return;
		throw new ReleaseSourceError(
			response.status === 401 || response.status === 403 ? "registry-access" : "registry-unavailable",
			{ cause: new Error(`GHCR returned HTTP ${response.status}`) },
		);
	}
}
