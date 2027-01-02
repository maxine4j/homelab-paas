import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

import type { IGitTransport } from "./git-transport.ts";
import { GitClientError } from "./types.ts";
import type { GitCommit, GitCredentials, GitDirectory } from "./types.ts";

/** All operations reject with GitClientError; paths refer to repositories on disk. */
export interface IGitClient {
	/** Reads regular committed files only; rejects symlinks, submodules and unsafe paths. */
	readDirectory(directory: string, revision: string, path: string): Promise<GitDirectory>;
	/** Reads one committed regular file as raw bytes at a full commit SHA; rejects missing paths, directories, symlinks and submodules. */
	readArtifact(directory: string, revision: string, path: string): Promise<Uint8Array>;
	initRepo(directory: string): Promise<void>;
	fetch(directory: string, remote: string, branch: string, credentials?: GitCredentials): Promise<void>;
	locateFile(path: string): Promise<{ directory: string; path: string }>;
	resolveRevision(directory: string, ref: string): Promise<string>;
	publishRevision(directory: string, revision: string, ref: string): Promise<void>;
	readFile(directory: string, revision: string, path: string): Promise<string>;
	readCommit(directory: string, revision: string): Promise<GitCommit>;
	fetchCommit(directory: string, remote: string, revision: string, credentials?: GitCredentials): Promise<void>;
}

const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** Git commands, filesystem discovery, and infrastructure failure translation. */
export class GitClient implements IGitClient {
	constructor(private readonly transport: IGitTransport) {}
	readDirectory(directory: string, revision: string, path: string): Promise<GitDirectory> {
		return this.operation(async () => {
			if (!commitId.test(revision) || (path && !this.safeTreePath(path))) throw new GitClientError();
			const tree = `${revision}:${path}`;
			const listing = await this.transport.execute(directory, ["ls-tree", "-r", "-z", tree]);
			const files: GitDirectory["files"] = [];
			const identity = createHash("sha256");
			for (const entry of listing.split("\0").filter(Boolean)) {
				const [, blob, filePath] =
					/^(?:100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(entry) ?? [];
				if (!blob || !filePath || !this.safeTreePath(filePath)) throw new GitClientError();
				identity.update(`${blob}\t${filePath}\0`);
				files.push({
					path: filePath,
					content: new Uint8Array(await this.transport.executeBytes(directory, ["cat-file", "blob", blob])),
				});
			}
			return { files, contentId: identity.digest("hex") };
		});
	}

	async initRepo(directory: string): Promise<void> {
		await this.operation(async () => {
			await this.transport.createDirectory(directory);
			await this.transport.execute(directory, ["init", "--bare"]);
		});
	}

	async fetch(directory: string, remote: string, branch: string, credentials?: GitCredentials): Promise<void> {
		await this.operation(() =>
			this.transport.execute(
				directory,
				["fetch", "--depth=1", "--", remote, `refs/heads/${branch}`],
				...this.authentication(directory, remote, credentials),
			),
		);
	}

	locateFile(path: string): Promise<{ directory: string; path: string }> {
		return this.operation(async () => {
			const directory = (await this.transport.execute(dirname(path), ["rev-parse", "--show-toplevel"])).trim();
			if (!isAbsolute(directory)) throw new GitClientError();
			const filePath = relative(directory, join(await this.transport.realPath(dirname(path)), basename(path)));
			if (filePath === ".." || filePath.startsWith("../")) throw new GitClientError();
			return { directory, path: filePath };
		});
	}

	resolveRevision(directory: string, ref: string): Promise<string> {
		return this.operation(async () => {
			const revision = (
				await this.transport.execute(directory, [
					"rev-parse",
					"--verify",
					"--end-of-options",
					`${ref}^{commit}`,
				])
			).trim();
			if (!commitId.test(revision)) throw new GitClientError();
			return revision;
		});
	}

	readFile(directory: string, revision: string, path: string): Promise<string> {
		return this.operation(() => {
			if (!commitId.test(revision)) throw new GitClientError();
			return this.transport.execute(directory, ["show", `${revision}:${path}`]);
		});
	}
	readArtifact(directory: string, revision: string, path: string): Promise<Uint8Array> {
		return this.operation(async () => {
			if (!commitId.test(revision) || !this.safeTreePath(path)) throw new GitClientError();
			const listing = await this.transport.execute(directory, ["ls-tree", "-z", revision, "--", path], {
				GIT_LITERAL_PATHSPECS: "1",
			});
			const entries = listing.split("\0").filter(Boolean);
			const entry =
				entries.length === 1 && entries[0] !== undefined
					? /^(?:100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t[\s\S]*$/.exec(entries[0])
					: undefined;
			if (!entry) throw new GitClientError();
			return new Uint8Array(await this.transport.executeBytes(directory, ["cat-file", "blob", entry[1]!]));
		});
	}

	async publishRevision(directory: string, revision: string, ref: string): Promise<void> {
		await this.operation(() => {
			if (!commitId.test(revision) || !/^refs\/paas\/descriptors\/[a-f0-9]{64}$/.test(ref))
				throw new GitClientError();
			return this.transport.execute(directory, ["update-ref", ref, revision]);
		});
	}

	readCommit(directory: string, revision: string): Promise<GitCommit> {
		return this.operation(async () => {
			if (!commitId.test(revision)) throw new GitClientError();
			const output = await this.transport.execute(directory, [
				"show",
				"--no-patch",
				"--format=%an%x00%aI%x00%B",
				revision,
				"--",
			]);
			const [authorName, authoredAt, message, extra] = output.split("\0");
			if (
				authorName === undefined
				|| !authoredAt
				|| !Number.isFinite(Date.parse(authoredAt))
				|| message === undefined
				|| extra !== undefined
			)
				throw new GitClientError();
			return { authorName, authoredAt, message: message.trimEnd() };
		});
	}

	async fetchCommit(
		directory: string,
		remote: string,
		revision: string,
		credentials?: GitCredentials,
	): Promise<void> {
		await this.operation(() => {
			if (!commitId.test(revision)) throw new GitClientError();
			return this.transport.execute(
				directory,
				["fetch", "--depth=1", "--no-write-fetch-head", "--", remote, revision],
				...this.authentication(directory, remote, credentials),
			);
		});
	}

	private safeTreePath(path: string): boolean {
		return (
			!/[\0\\]/.test(path)
			&& path.split("/").every((part) => Boolean(part) && ![".", "..", ".git"].includes(part))
		);
	}

	private authentication(
		directory: string,
		remote: string,
		credentials?: GitCredentials,
	): [] | [Record<string, string>] {
		if (credentials?.accessToken)
			return [
				{
					GIT_CONFIG_COUNT: "2",
					GIT_CONFIG_KEY_0: "credential.helper",
					GIT_CONFIG_VALUE_0: "",
					GIT_CONFIG_KEY_1: `http.${remote}.extraHeader`,
					GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from(`x-access-token:${credentials.accessToken}`).toString("base64")}`,
				},
			];
		if (/^ssh:\/\//i.test(remote) || (/^(?:[^@/:\s]+@)?[^/:\s]+:.+/.test(remote) && !remote.includes("://"))) {
			const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
			return [
				{
					GIT_SSH_COMMAND: `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${quote(join(directory, "known_hosts"))}${credentials?.privateKeyPath ? ` -o IdentitiesOnly=yes -i ${quote(credentials.privateKeyPath)}` : ""}`,
				},
			];
		}
		return [];
	}

	private async operation<T>(run: () => Promise<T>): Promise<T> {
		try {
			return await run();
		} catch (cause) {
			throw new GitClientError({ cause });
		}
	}
}
