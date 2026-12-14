import type { JsonValue } from "@homelab-paas/shared-contracts";

/** Provider commit routes; only these exact hostnames are recognized as providers. */
const providerRules: Record<string, { minimum: number; exact: boolean; route: string }> = {
	"github.com": { minimum: 2, exact: true, route: "commit" },
	"bitbucket.org": { minimum: 2, exact: true, route: "commits" },
	"gitlab.com": { minimum: 2, exact: false, route: "-/commit" },
};

const scpRemote = /^(?:[^@/:\s]+@)?([^:/\s]+):(.+)$/;
const forgeProject = /^\/projects\/[^/]+$/;

interface ParsedRemote {
	hostname: string;
	/** Web origin for the link; SSH transports convert to HTTPS and drop their user and port. */
	origin: string;
	pathname: string;
	/** SCP-style SSH exposes a hostname only; it is recognized solely for known providers. */
	scp: boolean;
}

type ResolvedRemote =
	| { kind: "provider"; base: string; route: string }
	| { kind: "forge"; code: string; branch: string }
	| { kind: "exact"; remote: string };

/** Accepts HTTPS, HTTP and explicit ssh:// URLs plus SCP-style SSH; rejects every other transport. */
const parseRemote = (remote: string): ParsedRemote | undefined => {
	if (remote.includes("://")) {
		let url: URL;
		try {
			url = new URL(remote);
		} catch {
			return undefined;
		}
		if (url.protocol !== "https:" && url.protocol !== "http:" && url.protocol !== "ssh:") return undefined;
		if (url.search || url.hash) return undefined;
		if (url.protocol !== "ssh:" && (url.username || url.password)) return undefined;
		return {
			hostname: url.hostname,
			origin: url.protocol === "ssh:" ? `https://${url.hostname}` : url.origin,
			pathname: url.pathname,
			scp: false,
		};
	}
	const scp = scpRemote.exec(remote);
	if (!scp) return undefined;
	const hostname = scp[1]!.toLowerCase();
	const path = scp[2]!;
	return { hostname, origin: `https://${hostname}`, pathname: path.startsWith("/") ? path : `/${path}`, scp: true };
};

/** Provider repositories drop a terminal `.git` and trailing slashes; GitLab also accepts nested groups. */
const providerBase = (
	origin: string,
	segments: string[],
	rule: { minimum: number; exact: boolean },
): string | undefined => {
	if (segments.length < rule.minimum || (rule.exact && segments.length !== rule.minimum)) return undefined;
	const project = segments[segments.length - 1]!;
	const repository = project.endsWith(".git") ? project.slice(0, -".git".length) : project;
	if (!repository) return undefined;
	return `${origin}${segments
		.slice(0, -1)
		.map((segment) => `/${segment}`)
		.join("")}/${repository}`;
};

/** Single resolution point for repository and commit destinations; undefined means no link. */
const resolveRemote = (source: JsonValue): ResolvedRemote | undefined => {
	if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
	const remote = source["remote"];
	if (typeof remote !== "string" || !remote || remote.includes("[redacted]")) return undefined;
	const parsed = parseRemote(remote);
	if (!parsed) return undefined;
	const pathname = parsed.pathname.replace(/\/+$/, "");
	const provider = providerRules[parsed.hostname];
	if (provider) {
		const base = providerBase(parsed.origin, pathname.split("/").filter(Boolean), provider);
		if (base !== undefined) return { kind: "provider", base, route: provider.route };
	} else if (!parsed.scp && forgeProject.test(pathname)) {
		const branch = source["branch"];
		return {
			kind: "forge",
			code: `${parsed.origin}${pathname}/code`,
			branch: typeof branch === "string" && branch ? branch : "main",
		};
	}
	// SCP-style SSH has no verbatim web equivalent, so it never reaches the exact-URL fallback.
	if (parsed.scp) return undefined;
	return { kind: "exact", remote };
};

/** Provider repositories normalize their path; other safe remotes keep their configured URL verbatim. */
export const gitRepositoryLink = (source: JsonValue): string | undefined => {
	const resolved = resolveRemote(source);
	if (!resolved) return undefined;
	if (resolved.kind === "provider") return resolved.base;
	if (resolved.kind === "forge") return resolved.code;
	return resolved.remote;
};

/** Providers link a commit view; every other source renders the revision hash as plain text. */
export const gitCommitLink = (source: JsonValue, revision?: string): string | undefined => {
	if (!revision) return undefined;
	const resolved = resolveRemote(source);
	if (!resolved || resolved.kind === "exact") return undefined;
	if (resolved.kind === "provider") return `${resolved.base}/${resolved.route}/${encodeURIComponent(revision)}`;
	return `${resolved.code}?${new URLSearchParams({ branch: resolved.branch, view: "commit", sha: revision })}`;
};

/** Links only recognized Git web hosts; local sources have no browser equivalent. */
export const gitSourceLink = (source: JsonValue, revision?: string): string | undefined => {
	if (!revision || !source || typeof source !== "object" || Array.isArray(source)) return undefined;
	const remote = source["remote"];
	const path = source["descriptorPath"];
	if (typeof remote !== "string" || typeof path !== "string" || !path || path.startsWith("/")) return undefined;
	if (path.split("/").some((part) => part === ".." || part === "." || !part)) return undefined;
	try {
		const url = new URL(remote.replace(/^git@([^:]+):/, "https://$1/"));
		if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port)
			return undefined;
		const routes: Record<string, string> = { "github.com": "blob", "gitlab.com": "-/blob", "bitbucket.org": "src" };
		const route = routes[url.hostname];
		if (!route || url.pathname.includes("[redacted]")) return undefined;
		const repository = url.pathname.replace(/\.git\/?$/, "").replace(/\/$/, "");
		if (repository.split("/").filter(Boolean).length < 2) return undefined;
		return `${url.origin}${repository}/${route}/${encodeURIComponent(revision)}/${path.split("/").map(encodeURIComponent).join("/")}`;
	} catch {
		return undefined;
	}
};
