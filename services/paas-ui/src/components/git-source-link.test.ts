import type { JsonValue } from "@homelab-paas/shared-contracts";
import { expect, test } from "vitest";

import { gitCommitLink, gitRepositoryLink, gitSourceLink } from "./git-source-link.ts";

test("commit links use the full revision and support HTTPS and SSH GitHub sources", () => {
	for (const remote of ["https://github.com/owner/repo.git", "git@github.com:owner/repo.git"])
		expect(gitCommitLink({ remote }, "abc1234def")).toBe("https://github.com/owner/repo/commit/abc1234def");
	for (const remote of ["local", "https://token@github.com/owner/repo.git", "https://example.com/owner/repo.git"])
		expect(gitCommitLink({ remote }, "abc1234def")).toBeUndefined();
	expect(gitCommitLink({ remote: "https://github.com/owner/repo.git" })).toBeUndefined();
});

test("provider remotes resolve to normalized repository and commit destinations for every transport", () => {
	const cases = [
		{ remote: "https://github.com/owner/repo.git", repository: "https://github.com/owner/repo", route: "commit" },
		{ remote: "https://github.com/owner/repo", repository: "https://github.com/owner/repo", route: "commit" },
		{ remote: "git@github.com:owner/repo.git", repository: "https://github.com/owner/repo", route: "commit" },
		{
			remote: "ssh://git@github.com:22/owner/repo.git",
			repository: "https://github.com/owner/repo",
			route: "commit",
		},
		{ remote: "https://github.com/owner/repo/", repository: "https://github.com/owner/repo", route: "commit" },
		{
			remote: "https://bitbucket.org/team/repo.git",
			repository: "https://bitbucket.org/team/repo",
			route: "commits",
		},
		{
			remote: "ssh://git@bitbucket.org:29418/team/repo.git",
			repository: "https://bitbucket.org/team/repo",
			route: "commits",
		},
		{
			remote: "https://gitlab.com/group/subgroup/repo.git",
			repository: "https://gitlab.com/group/subgroup/repo",
			route: "-/commit",
		},
		{
			remote: "ssh://git@gitlab.com/group/repo.git",
			repository: "https://gitlab.com/group/repo",
			route: "-/commit",
		},
	];
	const revision = "0123456789abcdef0123456789abcdef01234567";
	for (const { remote, repository, route } of cases) {
		expect(gitRepositoryLink({ remote })).toBe(repository);
		expect(gitCommitLink({ remote }, revision)).toBe(`${repository}/${route}/${revision}`);
	}
});

test("each provider appends its own commit route", () => {
	const revision = "0123456789abcdef0123456789abcdef01234567";
	expect(gitCommitLink({ remote: "https://github.com/owner/repo.git" }, revision)).toBe(
		`https://github.com/owner/repo/commit/${revision}`,
	);
	expect(gitCommitLink({ remote: "git@bitbucket.org:team/repo.git" }, revision)).toBe(
		`https://bitbucket.org/team/repo/commits/${revision}`,
	);
	expect(gitCommitLink({ remote: "ssh://git@gitlab.com/group/sub/repo.git" }, revision)).toBe(
		`https://gitlab.com/group/sub/repo/-/commit/${revision}`,
	);
});

test("provider hostnames take precedence over the Forge project path rule", () => {
	expect(gitRepositoryLink({ remote: "https://github.com/projects/acme" })).toBe("https://github.com/projects/acme");
	expect(gitCommitLink({ remote: "https://github.com/projects/acme", branch: "main" }, "abc")).toBe(
		"https://github.com/projects/acme/commit/abc",
	);
	expect(gitCommitLink({ remote: "ssh://git@bitbucket.org:29418/projects/acme.git", branch: "main" }, "abc")).toBe(
		"https://bitbucket.org/projects/acme/commits/abc",
	);
	expect(gitCommitLink({ remote: "https://gitlab.com/group/sub/projects/acme" }, "abc")).toBe(
		"https://gitlab.com/group/sub/projects/acme/-/commit/abc",
	);
	// A single GitLab segment cannot identify a project, so it falls back to the exact remote.
	expect(gitRepositoryLink({ remote: "https://gitlab.com/projects/acme" })).toBe("https://gitlab.com/projects/acme");
});

test("provider repositories keep a configured HTTPS port and drop the repository suffix", () => {
	expect(gitRepositoryLink({ remote: "https://github.com:8443/owner/repo.git" })).toBe(
		"https://github.com:8443/owner/repo",
	);
	expect(gitRepositoryLink({ remote: "ssh://git@github.com:2222/owner/repo.git" })).toBe(
		"https://github.com/owner/repo",
	);
});

test("unknown hosts with an exact project path resolve to the Forge Code view", () => {
	const revision = "0123456789abcdef0123456789abcdef01234567";
	expect(gitRepositoryLink({ remote: "https://forge.internal/projects/acme" })).toBe(
		"https://forge.internal/projects/acme/code",
	);
	expect(gitCommitLink({ remote: "https://forge.internal/projects/acme" }, revision)).toBe(
		`https://forge.internal/projects/acme/code?branch=main&view=commit&sha=${revision}`,
	);
	expect(
		gitCommitLink({ remote: "ssh://git@forge.internal:22/projects/acme", branch: "feature/my branch" }, revision),
	).toBe(`https://forge.internal/projects/acme/code?branch=feature%2Fmy+branch&view=commit&sha=${revision}`);
	expect(gitCommitLink({ remote: "https://forge.internal/projects/acme" })).toBeUndefined();
});

test("unusable provider paths and unknown hosts fall back to the exact configured remote", () => {
	for (const remote of [
		"https://github.com/owner",
		"ssh://git@github.com:22/owner",
		"https://git.example.com/team/repo.git",
		"ssh://git@example.com:2222/team/repo.git",
		"https://forge.internal/team/repo.git",
	]) {
		expect(gitRepositoryLink({ remote })).toBe(remote);
		expect(gitCommitLink({ remote }, "abc")).toBeUndefined();
	}
});

test("repository links reject local, malformed, credentialed, redacted and SCP-only sources", () => {
	for (const remote of [
		"local",
		"/srv/repos/app.git",
		"./app",
		"file:///srv/repos/app",
		"git://github.com/owner/repo.git",
		"javascript:alert(1)",
		"https://",
		"https://token@github.com/owner/repo.git",
		"https://user:pass@github.com/owner/repo.git",
		"https://github.com/owner/repo?next=/x",
		"https://github.com/owner/repo#readme",
		"https://github.com/[redacted]/repo.git",
		"git@unknown.example:owner/repo.git",
		"C:\\repos\\app",
	]) {
		expect(gitRepositoryLink({ remote })).toBeUndefined();
		expect(gitCommitLink({ remote }, "abc1234def")).toBeUndefined();
	}
	const invalidSources: JsonValue[] = [null, "local", [], {}, { remote: "" }, { remote: 7 }];
	for (const source of invalidSources) expect(gitRepositoryLink(source)).toBeUndefined();
});

test("GitHub descriptor links pin the fetched revision and encode path segments", () => {
	expect(
		gitSourceLink(
			{ remote: "https://github.com/owner/repo.git", branch: "main", descriptorPath: "config/my service.yaml" },
			"abc123",
		),
	).toBe("https://github.com/owner/repo/blob/abc123/config/my%20service.yaml");
	expect(gitSourceLink({ remote: "git@github.com:owner/repo.git", descriptorPath: "service.yaml" }, "abc123")).toBe(
		"https://github.com/owner/repo/blob/abc123/service.yaml",
	);
});

test("source links require a supported web host, safe path and a known revision", () => {
	for (const remote of [
		"local",
		"javascript:alert(1)",
		"https://token@github.com/owner/repo.git",
		"https://example.com/owner/repo.git",
	])
		expect(gitSourceLink({ remote, descriptorPath: "service.yaml" }, "abc123")).toBeUndefined();
	expect(
		gitSourceLink({ remote: "https://github.com/owner/repo.git", descriptorPath: "../service.yaml" }, "abc123"),
	).toBeUndefined();
	expect(
		gitSourceLink({ remote: "https://github.com/owner/repo.git", descriptorPath: "service.yaml" }),
	).toBeUndefined();
});
