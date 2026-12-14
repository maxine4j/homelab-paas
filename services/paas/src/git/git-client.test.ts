import { expect, test, vi } from "vitest";

import { GitClient } from "./git-client.ts";
import type { IGitTransport } from "./git-transport.ts";
import { GitClientError } from "./types.ts";

const revision = "a".repeat(40);

test("private fetches use per-operation credentials without putting tokens in arguments", async () => {
	const { client, transport } = fixture();
	const remote = "https://example.com/org/repo";
	await client.fetch("/repo", remote, "main", { accessToken: "secret-token" });
	const call = transport.execute.mock.calls.at(-1)!;
	expect(call[1]).toEqual(["fetch", "--depth=1", "--", remote, "refs/heads/main"]);
	expect(call[2]).toMatchObject({
		GIT_CONFIG_COUNT: "2",
		GIT_CONFIG_KEY_0: "credential.helper",
		GIT_CONFIG_VALUE_0: "",
		GIT_CONFIG_KEY_1: `http.${remote}.extraHeader`,
		GIT_CONFIG_VALUE_1: `Authorization: Basic ${Buffer.from("x-access-token:secret-token").toString("base64")}`,
	});
	await client.fetchCommit("/repo", remote, revision, { accessToken: "secret-token" });
	expect(transport.execute.mock.calls.at(-1)?.[2]).toEqual(call[2]);
	await client.fetch("/repo", "git@example.com:org/repo", "main", { privateKeyPath: "/keys/a ' key" });
	expect(transport.execute.mock.calls.at(-1)?.[2]?.["GIT_SSH_COMMAND"]).toContain("StrictHostKeyChecking=accept-new");
	expect(transport.execute.mock.calls.at(-1)?.[2]?.["GIT_SSH_COMMAND"]).toContain("IdentitiesOnly=yes");
	expect(transport.execute.mock.calls.at(-1)?.[2]?.["GIT_SSH_COMMAND"]).toContain("'/keys/a '\\'' key'");
	await client.fetch("/repo", "ssh://git@example.com/repo", "main");
	expect(transport.execute.mock.calls.at(-1)?.[2]?.["GIT_SSH_COMMAND"]).toContain("BatchMode=yes");
});

test("reads author, author date and full message from an exact commit without email addresses", async () => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValue(
		"Alex\u00002026-10-26T10:00:00+11:00\u0000Improve service details\n\nMore context.\n",
	);
	expect(await client.readCommit("/repo", revision)).toEqual({
		authorName: "Alex",
		authoredAt: "2026-10-26T10:00:00+11:00",
		message: "Improve service details\n\nMore context.",
	});
	expect(transport.execute).toHaveBeenCalledWith("/repo", [
		"show",
		"--no-patch",
		"--format=%an%x00%aI%x00%B",
		revision,
		"--",
	]);
});

test("fetches an exact missing commit for a shallow repository", async () => {
	const { client, transport } = fixture();
	await client.fetchCommit("/repo", "remote", revision);
	expect(transport.execute).toHaveBeenCalledWith("/repo", [
		"fetch",
		"--depth=1",
		"--no-write-fetch-head",
		"--",
		"remote",
		revision,
	]);
});

test("publishes the last successfully read descriptor under a durable ref", async () => {
	const { client, transport } = fixture();
	await client.publishRevision("/repo", revision, "refs/paas/descriptors/" + "a".repeat(64));
	expect(transport.execute).toHaveBeenCalledWith("/repo", [
		"update-ref",
		"refs/paas/descriptors/" + "a".repeat(64),
		revision,
	]);
});

test.each(["HEAD", "--output=/tmp/escape"])(
	"metadata operations reject unresolved revision %s before I/O",
	async (ref) => {
		const { client, transport } = fixture();
		await expect(client.readCommit("/repo", ref)).rejects.toEqual(new GitClientError());
		await expect(client.fetchCommit("/repo", "remote", ref)).rejects.toEqual(new GitClientError());
		expect(transport.execute).not.toHaveBeenCalled();
	},
);

test.each([
	"malformed",
	"Alex\u0000invalid-date\u0000Message",
	"Alex\u00002026-10-26T00:00:00Z\u0000Message\u0000extra",
])("rejects malformed metadata %s", async (output) => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValue(output);
	await expect(client.readCommit("/repo", revision)).rejects.toEqual(new GitClientError());
});
function fixture() {
	const transport = {
		executeBytes: vi.fn<IGitTransport["executeBytes"]>().mockResolvedValue(new Uint8Array()),
		execute: vi.fn<IGitTransport["execute"]>().mockResolvedValue(""),
		createDirectory: vi.fn<IGitTransport["createDirectory"]>().mockResolvedValue(undefined),
		realPath: vi.fn<IGitTransport["realPath"]>().mockResolvedValue("/repo/nested"),
	} satisfies IGitTransport;
	return { transport, client: new GitClient(transport) };
}

test("initializes a reusable bare repository and fetches only the requested branch", async () => {
	const { client, transport } = fixture();
	await client.initRepo("/cache/demo");
	expect(transport.createDirectory).toHaveBeenCalledWith("/cache/demo");
	expect(transport.execute).toHaveBeenCalledWith("/cache/demo", ["init", "--bare"]);
	await client.fetch("/cache/demo", "remote", "release");
	expect(transport.execute).toHaveBeenLastCalledWith("/cache/demo", [
		"fetch",
		"--depth=1",
		"--",
		"remote",
		"refs/heads/release",
	]);
});

test("discovers the repository using the parent directory, so a missing working file is readable", async () => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValue("/repo\n");
	expect(await client.locateFile("/mount/nested/file.yaml")).toEqual({
		directory: "/repo",
		path: "nested/file.yaml",
	});
	expect(transport.execute).toHaveBeenCalledWith("/mount/nested", ["rev-parse", "--show-toplevel"]);
	expect(transport.realPath).toHaveBeenCalledWith("/mount/nested");
});

test("resolves refs to validated commit IDs and reads exact file contents", async () => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValueOnce(`${revision}\n`).mockResolvedValueOnce("content\n\n");
	expect(await client.resolveRevision("/repo", "HEAD")).toBe(revision);
	expect(transport.execute).toHaveBeenCalledWith("/repo", [
		"rev-parse",
		"--verify",
		"--end-of-options",
		"HEAD^{commit}",
	]);
	expect(await client.readFile("/repo", revision, "file.yaml")).toBe("content\n\n");
	expect(transport.execute).toHaveBeenLastCalledWith("/repo", ["show", `${revision}:file.yaml`]);
});

test.each(["", "HEAD", "secret credential", "a".repeat(39)])("rejects invalid commit responses %s", async (output) => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValue(output);
	await expect(client.resolveRevision("/repo", "HEAD")).rejects.toBeInstanceOf(GitClientError);
});

test.each(["initRepo", "fetch", "locateFile", "resolveRevision", "readFile", "readCommit", "fetchCommit"] as const)(
	"wraps %s command failures without credentials or output",
	async (operation) => {
		const { client, transport } = fixture();
		transport.execute.mockRejectedValue(new Error("https://user:secret@example.com private content"));
		const calls = {
			initRepo: () => client.initRepo("/repo"),
			fetch: () => client.fetch("/repo", "remote", "main"),
			locateFile: () => client.locateFile("/repo/file.yaml"),
			resolveRevision: () => client.resolveRevision("/repo", "HEAD"),
			readFile: () => client.readFile("/repo", revision, "file.yaml"),
			readCommit: () => client.readCommit("/repo", revision),
			fetchCommit: () => client.fetchCommit("/repo", "remote", revision),
		};
		await expect(calls[operation]()).rejects.toEqual(new GitClientError());
	},
);

test("wraps directory creation and canonicalization failures", async () => {
	const { client, transport } = fixture();
	transport.createDirectory.mockRejectedValue(new Error("private directory"));
	await expect(client.initRepo("/repo")).rejects.toEqual(new GitClientError());
	expect(transport.execute).not.toHaveBeenCalled();
	transport.execute.mockResolvedValue("/repo\n");
	transport.realPath.mockRejectedValue(new Error("private path"));
	await expect(client.locateFile("/repo/file.yaml")).rejects.toEqual(new GitClientError());
});

test.each(["", "relative/repo"])("rejects invalid repository roots returned by Git: %s", async (directory) => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValue(directory);
	await expect(client.locateFile("/repo/file.yaml")).rejects.toEqual(new GitClientError());
});

test("artifact reads resolve a literal committed path and return regular blob bytes", async () => {
	const { client, transport } = fixture();
	const blob = "b".repeat(40);
	transport.execute.mockResolvedValue(`100644 blob ${blob}\tdashboards/overview.json\0`);
	transport.executeBytes.mockResolvedValue(new Uint8Array([0, 255, 128, 10]));
	expect(await client.readArtifact("/repo", revision, "dashboards/overview.json")).toEqual(
		new Uint8Array([0, 255, 128, 10]),
	);
	expect(transport.execute).toHaveBeenCalledWith(
		"/repo",
		["ls-tree", "-z", revision, "--", "dashboards/overview.json"],
		{ GIT_LITERAL_PATHSPECS: "1" },
	);
	expect(transport.executeBytes).toHaveBeenCalledWith("/repo", ["cat-file", "blob", blob]);
});

test("artifact reads accept executable committed files", async () => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValue(`100755 blob ${"c".repeat(40)}\tscript.json\0`);
	transport.executeBytes.mockResolvedValue(new Uint8Array([1]));
	expect(await client.readArtifact("/repo", revision, "script.json")).toEqual(new Uint8Array([1]));
});

test.each([
	["a missing path", ""],
	["a directory", `040000 tree ${"d".repeat(40)}\tdashboards\0`],
	["a symlink", `120000 blob ${"e".repeat(40)}\tlink.json\0`],
	["a submodule", `160000 commit ${"f".repeat(40)}\tmodule\0`],
])("artifact reads reject %s without reading blobs", async (_label, listing) => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValue(listing);
	await expect(client.readArtifact("/repo", revision, "dashboards/overview.json")).rejects.toEqual(
		new GitClientError(),
	);
	expect(transport.executeBytes).not.toHaveBeenCalled();
});

test.each(["HEAD", "--output=/tmp/escape"])("artifact reads reject unresolved revision %s before I/O", async (ref) => {
	const { client, transport } = fixture();
	await expect(client.readArtifact("/repo", ref, "dashboards/overview.json")).rejects.toEqual(new GitClientError());
	expect(transport.execute).not.toHaveBeenCalled();
});

test.each(["", "a//b.json", "./a.json", "../a.json", ".git/a.json", "a\\.git/b.json", "a\\b.json", "a\0.json"])(
	"artifact reads reject unsafe path %j before I/O",
	async (path) => {
		const { client, transport } = fixture();
		await expect(client.readArtifact("/repo", revision, path)).rejects.toEqual(new GitClientError());
		expect(transport.execute).not.toHaveBeenCalled();
	},
);

test("rejects files whose canonical parent escapes the discovered repository", async () => {
	const { client, transport } = fixture();
	transport.execute.mockResolvedValue("/repo\n");
	transport.realPath.mockResolvedValue("/outside");
	await expect(client.locateFile("/repo/link/file.yaml")).rejects.toEqual(new GitClientError());
});

test.each(["HEAD", "--output=/tmp/escape"])(
	"file reads require a resolved commit, rejecting %s before I/O",
	async (ref) => {
		const { client, transport } = fixture();
		await expect(client.readFile("/repo", ref, "file.yaml")).rejects.toEqual(new GitClientError());
		expect(transport.execute).not.toHaveBeenCalled();
	},
);
