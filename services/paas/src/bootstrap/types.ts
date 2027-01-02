export interface BootstrapInput {
	baseDomain: string;
	token: string;
}

export interface BootstrapIdentity {
	clusterId: string;
	hostname: string;
	setupStatus: "incomplete" | "complete";
}

export interface BootstrapPaths {
	config: string;
	stagedConfig: string;
	database: string;
	initialized: string;
}
