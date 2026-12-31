export interface ReleaseCandidate {
	version: string;
	image: string;
}

export interface ReleaseDetails {
	title: string;
	url: string;
}
export const stableVersionPattern = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
export const buildRevisionPattern = /^[a-f0-9]{40}$/;

export type CommitComparison = "ahead" | "behind" | "identical" | "diverged";
