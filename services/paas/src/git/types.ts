export interface GitCommit {
	authorName: string;
	authoredAt: string;
	message: string;
}

export interface GitFile {
	revision: string;
	content: string;
}

export interface GitDirectoryFile {
	path: string;
	content: Uint8Array;
}

export interface GitDirectory {
	files: GitDirectoryFile[];
	/** Identifies the exported paths and blob IDs regardless of commit and file mode. */
	contentId: string;
}

export interface GitRefreshResult {
	serviceId: string;
	refreshed: boolean;
}

export interface GitCredentials {
	privateKeyPath?: string;
	accessToken?: string;
}

export interface GitFileSource extends GitCredentials {
	remote: string;
	branch?: string;
	descriptorPath: string;
}

export class GitClientError extends Error {
	override readonly name = "GitClientError";
	constructor(options?: ErrorOptions) {
		super("Git operation failed; check repository, branch and committed file path", options);
	}
}

export class GitServiceError extends Error {
	override readonly name = "GitServiceError";
	constructor() {
		super("Invalid Git service identity or file path");
	}
}
