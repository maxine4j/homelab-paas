export interface EnrollmentRecord {
	version: 1;
	clusterId: string;
	phase: "claiming" | "submitted" | "approval" | "registered" | "lost" | "failed";
	settleAfter?: number;
	nodeId?: string;
}

export interface DaemonStatus {
	state: string;
	addresses: string[];
	nodeId?: string;
	hasNodeKey: boolean;
	hasAuthUrl: boolean;
	keyExpiry?: number;
	online: boolean;
}

export interface GatewayEndpoint {
	id: string;
	envoyAddress: string;
}
