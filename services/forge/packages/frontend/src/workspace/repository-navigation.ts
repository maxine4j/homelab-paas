import { gitShaSchema } from "@homelab-paas/forge-contracts";

export const commitHref = (projectId: string, search: string, sha: string, mode = "unified", anchor = ""): string => {
	const query = new URLSearchParams(search);
	query.set("view", "commit");
	query.set("commit", sha);
	query.delete("sha");
	query.delete("diff");
	if (mode === "split") query.set("diff", "split");
	return `/projects/${projectId}/code?${query}${anchor ? `#${anchor}` : ""}`;
};
export const commitSelection = (
	search: string,
): { kind: "browse" } | { kind: "invalid" } | { kind: "commit"; sha: string; mode: "unified" | "split" } => {
	const query = new URLSearchParams(search);
	const shaValues = query.getAll("sha");
	const commitValues = query.getAll("commit");
	const selectors = shaValues.length + commitValues.length;
	if (query.get("view") !== "commit" && selectors === 0) return { kind: "browse" };
	const value = selectors === 1 ? (shaValues.length === 1 ? shaValues[0]! : commitValues[0]!) : null;
	const sha = gitShaSchema.safeParse(value);
	const mode = query.get("diff") ?? "unified";
	if (
		query.get("view") !== "commit"
		|| !sha.success
		|| (mode !== "unified" && mode !== "split")
		|| ["view", "commit", "sha", "diff"].some((key) => query.getAll(key).length > 1)
	)
		return { kind: "invalid" };
	return { kind: "commit", sha: sha.data, mode };
};
