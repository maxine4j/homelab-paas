import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, expect, test } from "vitest";

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "../util/file.ts";
import { testConfig } from "../util/test/config.ts";
import { GitClient } from "./git-client.ts";
import { GitService } from "./git-service.ts";
import { NodeGitTransport } from "./git-transport.ts";
import { GitClientError } from "./types.ts";

const execute = promisify(execFile);
const roots: string[] = [];

test("exports binary committed files relative to descriptors or repository root, ignoring dirty files", async () => {
	const { repo, git, service } = await fixture();
	await mkdir(join(repo, "bundle"));
	const bytes = new Uint8Array([0, 255, 128, 10]);
	await writeFile(join(repo, "bundle/image.bin"), bytes);
	await git("add", ".");
	await git("commit", "-m", "bundle");
	const source = { remote: "local", descriptorPath: join(repo, "nested/file.yaml") };
	const { revision } = await service.fetchFile("demo", source);
	await writeFile(join(repo, "bundle/image.bin"), "dirty");
	await writeFile(join(repo, "bundle/untracked"), "untracked");
	const bundle = await service.readDirectory("demo", source, revision, "../bundle");
	expect(bundle.files).toEqual([{ path: "image.bin", content: bytes }]);
	for (const path of ["/bundle", "../nested/../bundle"])
		expect(await service.readDirectory("demo", source, revision, path)).toEqual(bundle);
	await writeFile(join(repo, "bundle/image.bin"), bytes);
	await git("update-index", "--chmod=+x", "bundle/image.bin");
	await git("commit", "-m", "make bundle file executable");
	expect(await service.readDirectory("demo", source, await git("rev-parse", "HEAD"), "../bundle")).toEqual(bundle);
	await git("mv", "bundle/image.bin", "bundle/renamed.bin");
	await git("commit", "-m", "rename bundle file");
	const renamed = await service.readDirectory("demo", source, await git("rev-parse", "HEAD"), "../bundle");
	expect(renamed.files).toEqual([{ path: "renamed.bin", content: bytes }]);
	expect(renamed.contentId).not.toBe(bundle.contentId);
});

test.each(["../../outside", "../..", "/../outside", "/bundle/../../bundle", "..\\outside", "bad\0path"])(
	"rejects escaping static path %j",
	async (path) => {
		const { repo, git, service } = await fixture();
		await expect(
			service.readDirectory(
				"demo",
				{ remote: "local", descriptorPath: join(repo, "nested/file.yaml") },
				await git("rev-parse", "HEAD"),
				path,
			),
		).rejects.toThrow();
	},
);

test("rejects committed symlinks and missing directories", async () => {
	const { repo, git, service } = await fixture();
	await symlink("/etc/passwd", join(repo, "nested/link"));
	await git("add", ".");
	await git("commit", "-m", "link");
	const source = { remote: "local", descriptorPath: join(repo, "nested/file.yaml") };
	const revision = await git("rev-parse", "HEAD");
	await expect(service.readDirectory("demo", source, revision, ".")).rejects.toThrow();
	await expect(service.readDirectory("demo", source, revision, "link")).rejects.toThrow();
	await expect(service.readDirectory("demo", source, revision, "missing")).rejects.toThrow();
});

test("artifact reads return committed regular files at the exact revision and reject every other entry kind", async () => {
	const { repo, git, service } = await fixture();
	const source = { remote: "local", descriptorPath: join(repo, "nested/file.yaml") };
	await mkdir(join(repo, "dashboards"));
	await writeFile(join(repo, "dashboards/overview.json"), '{"title":"Overview"}\n');
	await symlink("../../dashboards/overview.json", join(repo, "dashboards/link.json"));
	await git("add", ".");
	await git("commit", "-m", "dashboards");
	const first = await git("rev-parse", "HEAD");
	expect(
		new TextDecoder().decode(await service.readArtifact("demo", source, first, "dashboards/overview.json")),
	).toBe('{"title":"Overview"}\n');
	await writeFile(join(repo, "dashboards/overview.json"), '{"title":"Changed"}\n');
	await git("commit", "-am", "changed");
	expect(
		new TextDecoder().decode(await service.readArtifact("demo", source, first, "dashboards/overview.json")),
	).toBe('{"title":"Overview"}\n');
	await expect(service.readArtifact("demo", source, first, "dashboards/missing.json")).rejects.toThrow();
	await expect(service.readArtifact("demo", source, first, "dashboards")).rejects.toThrow();
	await expect(service.readArtifact("demo", source, first, "dashboards/link.json")).rejects.toThrow();
	await git("update-index", "--add", "--cacheinfo", `160000,${first},dashboards/module`);
	await git("commit", "-m", "gitlink");
	await expect(
		service.readArtifact("demo", source, await git("rev-parse", "HEAD"), "dashboards/module"),
	).rejects.toThrow();
	await expect(service.readArtifact("demo", source, "HEAD", "dashboards/overview.json")).rejects.toThrow();
});

test("repository-root bundles include only tracked files and reject submodules", async () => {
	const { repo, git, service } = await fixture();
	const source = { remote: "local", descriptorPath: join(repo, "nested/file.yaml") };
	const revision = await git("rev-parse", "HEAD");
	for (const path of ["/", ".."])
		expect((await service.readDirectory("demo", source, revision, path)).files).toEqual([
			{ path: "nested/file.yaml", content: new TextEncoder().encode("committed\n") },
		]);
	await git("update-index", "--add", "--cacheinfo", `160000,${revision},nested/module`);
	await git("commit", "-m", "gitlink");
	await expect(service.readDirectory("demo", source, await git("rev-parse", "HEAD"), ".")).rejects.toThrow();
});

test("operation environment reaches Git without leaking into subsequent commands", async () => {
	const { repo, transport } = await fixture();
	expect(
		await transport.execute(repo, ["config", "--get", "paas.marker"], {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "paas.marker",
			GIT_CONFIG_VALUE_0: "private",
		}),
	).toBe("private\n");
	await expect(transport.execute(repo, ["config", "--get", "paas.marker"])).rejects.toThrow();
});
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "paas-git-layers-"));
	roots.push(root);
	const repo = join(root, "repo");
	await mkdir(repo);
	const git = async (...args: string[]) => (await execute("git", ["-C", repo, ...args])).stdout.trim();
	await git("init", "-b", "main");
	await git("config", "user.name", "Test");
	await git("config", "user.email", "test@example.com");
	await mkdir(join(repo, "nested"));
	await writeFile(join(repo, "nested/file.yaml"), "committed\n");
	await git("add", ".");
	await git("commit", "-m", "initial");
	const transport = new NodeGitTransport(
		testConfig({ git: { pollIntervalSeconds: 5, operationTimeoutSeconds: 5000 / 1000 } }, process.env),
	);
	const client = new GitClient(transport);
	return { root, repo, git, transport, client, service: new GitService(client, join(root, "cache")) };
}

test("Node transport creates directories, resolves symlinks and preserves Git output", async () => {
	const { root, repo, transport } = await fixture();
	const directory = join(root, "parent/child");
	await transport.createDirectory(directory);
	await writeFile(join(directory, "file"), "created");
	expect(await readFile(join(directory, "file"))).toBe("created");
	await symlink(repo, join(root, "linked"));
	expect(await transport.realPath(join(root, "linked"))).toBe(await transport.realPath(repo));
	expect(await transport.execute(repo, ["show", "HEAD:nested/file.yaml"])).toBe("committed\n");
});

test("remote workflows reuse their bare repository and fetch defaults, updates and explicit branches", async () => {
	const { root, repo, git, service, client } = await fixture();
	const source = { remote: repo, descriptorPath: "nested/file.yaml" };
	const initial = await git("rev-parse", "HEAD");
	expect(await service.fetchFile("demo", source)).toEqual({ revision: initial, content: "committed\n" });
	await git("branch", "release");
	await writeFile(join(repo, "nested/file.yaml"), "updated\n");
	await git("commit", "-am", "update");
	expect(await service.fetchFile("demo", source)).toEqual({ revision: initial, content: "committed\n" });
	expect(await service.refreshFile("demo", source)).toEqual({
		revision: await git("rev-parse", "HEAD"),
		content: "updated\n",
	});
	expect(await service.fetchFile("demo", { ...source, branch: "release" })).toEqual({
		revision: initial,
		content: "committed\n",
	});
	await service.readCommit("demo", source, initial);
	const restarted = new GitService(client, join(root, "cache"));
	expect(await restarted.fetchFile("demo", source)).toEqual({
		revision: await git("rev-parse", "HEAD"),
		content: "updated\n",
	});
	await expect(service.fetchFile("demo", { ...source, branch: "missing" })).rejects.toBeInstanceOf(GitClientError);
	await expect(service.fetchFile("demo", { ...source, descriptorPath: "missing.yaml" })).rejects.toBeInstanceOf(
		GitClientError,
	);
	await restarted.refreshFile("demo", source);
});

test("multiple services share one bare repository and restore independent branches and descriptor paths", async () => {
	const { root, repo, git, service, client } = await fixture();
	await writeFile(join(repo, "other.yaml"), "other initial\n");
	await git("add", ".");
	await git("commit", "-m", "other descriptor");
	const initial = await git("rev-parse", "HEAD");
	await git("branch", "release");
	await writeFile(join(repo, "nested/file.yaml"), "main update\n");
	await git("commit", "-am", "main update");
	const latest = await git("rev-parse", "HEAD");
	const main = { remote: repo, descriptorPath: "nested/file.yaml" };
	const release = { remote: repo, branch: "release", descriptorPath: "other.yaml" };
	await Promise.all([service.refreshFile("demo", main), service.refreshFile("other", release)]);
	expect(await readdir(join(root, "cache"))).toHaveLength(1);
	const restarted = new GitService(client, join(root, "cache"));
	expect(await restarted.fetchFile("demo", main)).toEqual({ revision: latest, content: "main update\n" });
	expect(await restarted.fetchFile("other", release)).toEqual({ revision: initial, content: "other initial\n" });
	await Promise.all([restarted.refreshFile("demo", main), restarted.refreshFile("other", release)]);
});

test("local workflows use HEAD or an explicit ref and ignore modified and deleted working files through a symlink", async () => {
	const { root, repo, git, service } = await fixture();
	const initial = await git("rev-parse", "HEAD");
	await git("branch", "release");
	await symlink(repo, join(root, "linked"));
	const source = { remote: "local", descriptorPath: join(root, "linked/nested/file.yaml") };
	await writeFile(join(repo, "nested/file.yaml"), "updated\n");
	expect(await service.fetchFile("demo", source)).toEqual({ revision: initial, content: "committed\n" });
	await git("commit", "-am", "update");
	expect((await service.fetchFile("demo", source)).content).toBe("updated\n");
	await rm(join(repo, "nested/file.yaml"));
	expect((await service.fetchFile("demo", source)).content).toBe("updated\n");
	expect(await service.fetchFile("demo", { ...source, branch: "release" })).toEqual({
		revision: initial,
		content: "committed\n",
	});
});

test("Node transport uses the injected environment without mutating it and disables prompting and system configuration", async () => {
	const { root, repo } = await fixture();
	const systemConfig = join(root, "system.config");
	await writeFile(systemConfig, "[paas]\n\tmarker = system\n");
	const environment = {
		...process.env,
		GIT_TERMINAL_PROMPT: "1",
		GIT_CONFIG_NOSYSTEM: "0",
		GIT_CONFIG_SYSTEM: systemConfig,
		PAAS_TEST_MARKER: "forwarded",
	};
	const transport = new NodeGitTransport(
		testConfig({ git: { pollIntervalSeconds: 5, operationTimeoutSeconds: 5000 / 1000 } }, environment),
	);
	const output = await transport.execute(repo, [
		"-c",
		"alias.environment=!printenv GIT_TERMINAL_PROMPT",
		"environment",
	]);
	expect(output).toBe("0\n");
	expect(await transport.execute(repo, ["-c", "alias.marker=!printenv PAAS_TEST_MARKER", "marker"])).toBe(
		"forwarded\n",
	);
	await expect(transport.execute(repo, ["config", "--get", "paas.marker"])).rejects.toThrow();
	expect(environment.GIT_TERMINAL_PROMPT).toBe("1");
	expect(environment.GIT_CONFIG_NOSYSTEM).toBe("0");
});

test("Node transport bounds command duration and output; client sanitizes those failures", async () => {
	const { repo, git, service } = await fixture();
	const transport = new NodeGitTransport(
		testConfig({ git: { pollIntervalSeconds: 5, operationTimeoutSeconds: 20 / 1000 } }, process.env),
	);
	await expect(transport.execute(repo, ["-c", "alias.wait=!sleep 1", "wait"])).rejects.toMatchObject({
		killed: true,
	});
	await writeFile(join(repo, "nested/file.yaml"), "x".repeat(1024 * 1024 + 1));
	await git("commit", "-am", "oversized");
	await expect(
		new NodeGitTransport(
			testConfig({ git: { pollIntervalSeconds: 5, operationTimeoutSeconds: 5000 / 1000 } }, process.env),
		).execute(repo, ["show", "HEAD:nested/file.yaml"]),
	).rejects.toMatchObject({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
	await expect(
		service.fetchFile("demo", { remote: "local", descriptorPath: join(repo, "nested/file.yaml") }),
	).rejects.toEqual(new GitClientError());
});
