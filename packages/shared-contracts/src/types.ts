import type { IngressNetwork } from "./service-descriptor.ts";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface UiConfigField {
	path: string;
	kind: "text" | "number" | "list" | "json" | "secret";
	value?: JsonValue;
	configured?: boolean;
	readOnly: boolean;
	managedByEnvironment: boolean;
}

export interface UiEditableConfig {
	config: JsonValue;
	revision: string;
	fields: UiConfigField[];
}

export interface UiConfigUpdate {
	revision: string;
	changes: { path: string; value: JsonValue }[];
}

export interface UiCluster extends UiEditableConfig {
	clusterId: string;
}

export type UiPasskeyEligibility =
	| { state: "ready" }
	| { state: "github-required"; githubLoginUrl: string }
	| { state: "unavailable" };

export interface UiAuthSettings {
	githubUsername?: string;
	/** Absent when passkey storage is unavailable. */
	passkeys?: { transports: string[] }[];
	enrollment: UiPasskeyEligibility;
}

export interface UiServiceSummary {
	serviceId: string;
	description?: string;
	/** Desired primary web or static ingress; presence does not imply readiness. */
	primaryUrl?: string;
	sync: SyncStatus;
	health: HealthStatus;
	desiredRevision?: string;
	activeRevision?: string;
	activeRevisionMetadata?: UiRevisionMetadata;
	desiredRevisionMetadata?: UiRevisionMetadata;
	failures?: number;
	retryAt?: number;
}

/** Git fetch outcomes only; deployment readiness remains in service snapshots and events. */
export interface UiGitRefresh {
	results: { serviceId: string; refreshed: boolean }[];
}

export interface UiServiceEvent {
	timestamp: number;
	level: "info" | "error";
	event:
		| "service.paused"
		| "service.resumed"
		| "deployment.started"
		| "reconciliation.failed"
		| "reconciliation.state-failed"
		| "reconciliation.recovered"
		| "deployment.succeeded";
	message: string;
	/** Redacted error chain, stack and operation context; JSON-encoded text is bounded to 32 KiB. */
	diagnostics?: string;
	resourceId?: string;
	revision?: string;
	failures?: number;
	retryAt?: number;
	secretFailure?: UiSecretFailure;
}

export interface UiSecretFailure {
	reason: "missing-file" | "unreadable-file" | "invalid-file" | "missing-variables";
	/** Path read inside the control-plane container. */
	filePath: string;
	/** Actual Docker host path, only when a bind mount mapping is known. */
	hostFilePath?: string;
	missingVariables?: string[];
	line?: number;
}

export interface UiContainer {
	id: string;
	resourceId: string;
	imageId: string;
	state: string;
	revision: string;
	running?: boolean;
	networks?: Record<string, { address: string; aliases: string[] }>;
}

export type SyncStatus = "Synced" | "OutOfSync" | "Unknown";
export type HealthStatus = "Healthy" | "Progressing" | "Degraded" | "Missing" | "Unknown" | "Paused";

export interface UiHealthPeriod {
	start: number;
	end: number;
	health: HealthStatus;
}

export interface UiHealthTimeline {
	/** Observation intervals, oldest first; gaps represent unknown health. */
	periods: UiHealthPeriod[];
	observedAt: number;
}

export interface UiIngressHost {
	hostname: string;
	kind: "resource" | "primary";
	desired?: { network: IngressNetwork; auth: boolean };
	active?: { network: IngressNetwork; auth: boolean; url: string };
}

export interface UiResource {
	healthTimeline?: UiHealthTimeline;
	resourceId: string;
	sync: SyncStatus;
	health: HealthStatus;
	type: string;
	ingressHosts?: UiIngressHost[];
	url?: string;
	primaryUrl?: string;
	config?: JsonValue;
	/** YAML rendering of the same sanitized resource configuration. */
	configYaml?: string;
	containers: UiContainer[];
}

export interface UiRevisionMetadata {
	authorName: string;
	authoredAt: string;
	message: string;
}

export interface UiService extends UiServiceSummary {
	healthTimeline?: UiHealthTimeline;
	source: JsonValue;
	descriptorRevision?: string;
	descriptorRevisionMetadata?: UiRevisionMetadata;
	descriptorStatus: "available" | "unavailable";
	/** Complete parsed descriptor with literal environment values visible; credentials and commands redacted. */
	descriptor?: JsonValue;
	/** YAML rendering of the same sanitized descriptor. */
	descriptorYaml?: string;
	resources: UiResource[];
}

export interface UiLogs {
	containerId: string;
	content: string;
	tail: 200;
}

export type UiLiveTarget =
	| { kind: "cluster" | "services" }
	| { kind: "cluster-logs" }
	| { kind: "ingress-logs" }
	| { kind: "service" | "events"; serviceId: string }
	| { kind: "resource"; serviceId: string; resourceId: string }
	| { kind: "logs"; serviceId: string; resourceId: string; containerId: string };
export type UiLiveData = UiCluster | UiServiceSummary[] | UiService | UiServiceEvent[] | UiResource | UiLogs;
export type UiLiveServerMessage =
	| { type: "snapshot"; id: string; target: UiLiveTarget; data: UiLiveData }
	| {
			type: "error";
			id: string;
			message: "Requested item was not found" | "Cluster data is unavailable; retry shortly";
	  }
	| { type: "event"; serviceId: string; event: UiServiceEvent };
/** Secret values are write-only. Names and configured status are safe metadata. */
export interface UiSecrets {
	revision: string;
	variables: { name: string; configured: boolean; used: boolean }[];
}

export interface UiSecretsUpdate {
	revision: string;
	changes: { name: string; value: string }[];
}
export const uiPaasReleaseTracks = ["stable", "latest"] as const;
export type UiPaasReleaseTrack = (typeof uiPaasReleaseTracks)[number];

export type UiPaasVersions = {
	installed: { version?: string; revision?: string };
} & (
	| {
			status: "up-to-date" | "update-available" | "comparison-unavailable";
			candidate: { version: string; image: string; release?: { title: string; url: string } };
			unpublishedVersion?: string;
	  }
	| { status: "image-unpublished"; unpublishedVersion: string }
	| { status: "no-releases" }
	| {
			status: "discovery-failed";
			reason: "source-config" | "release-source" | "registry-access" | "registry-unavailable" | "registry-digest";
			message: string;
	  }
);

export const uiPaasUpdatePhases = [
	"preparing",
	"pulling",
	"replacing",
	"checking-health",
	"rolling-back",
	"succeeded",
	"failed",
	"rolled-back",
	"rollback-failed",
] as const;

export const uiPaasUpdateFailureCodes = [
	"bootstrap-unavailable",
	"bootstrap-changed",
	"bootstrap-write-failed",
	"storage-failed",
	"docker-unavailable",
	"launch-failed",
	"pull-failed",
	"stop-failed",
	"rename-failed",
	"create-failed",
	"start-failed",
	"health-failed",
	"health-timeout",
	"restore-failed",
] as const;

export type UiPaasUpdatePhase = (typeof uiPaasUpdatePhases)[number];
export type UiPaasUpdateFailureCode = (typeof uiPaasUpdateFailureCodes)[number];

export const isTerminalPaasUpdate = (phase: UiPaasUpdatePhase): boolean =>
	phase === "succeeded" || phase === "failed" || phase === "rolled-back" || phase === "rollback-failed";

export interface UiPaasUpdateAttempt {
	attemptId: string;
	image: string;
	targetVersion?: string;
	phase: UiPaasUpdatePhase;
	startedAt: string;
	updatedAt: string;
	failureCode?: UiPaasUpdateFailureCode;
}

export type UiPaasUpdateAdmission = "idle" | "active" | "recovery-required";

export interface UiPaasUpdateHistory {
	latest: UiPaasUpdateAttempt | null;
	recent: UiPaasUpdateAttempt[];
	admission: UiPaasUpdateAdmission;
	attemptId?: string;
}

export interface UiPaasUpdateConflict {
	code: Exclude<UiPaasUpdateAdmission, "idle"> | "ineligible";
	message: string;
	attemptId?: string;
}
export interface UiTailscaleRecoveryRequest {
	revision: string;
	authKey: string;
}

export interface UiIngressDnsStatus {
	code: "manual" | "waiting-for-route" | "provider-retry" | "ownership-conflict" | "unknown" | "verified";
	hostname?: string;
}

export interface UiManagementCutover {
	attemptId: string;
	probeUrl: string;
	targetOrigin: string;
	network: IngressNetwork;
	expiresAt: number;
}

export interface UiTailscaleStatus {
	state:
		| "disabled"
		| "waiting-for-key"
		| "enrolling"
		| "pending-approval"
		| "enrolled"
		| "outage"
		| "recovery-required";
	reason:
		| "disabled"
		| "bootstrap-key-required"
		| "enrollment-unsettled"
		| "device-approval"
		| "ready"
		| "coordinator-unavailable"
		| "daemon-unavailable"
		| "identity-lost"
		| "identity-rejected"
		| "enrollment-failed"
		| "forwarding-unavailable"
		| "unsafe-topology"
		| "name-collision"
		| "unexpected-attachment"
		| "gateway-unavailable";
	addresses: string[];
	forwardingReady: boolean;
	observedAt?: string;
	revision?: string;
	management?: {
		requested: IngressNetwork;
		route: "confirmed" | "pending" | "unavailable";
		active?: { origin: string; network: IngressNetwork };
		auth?: { origin: string; network: IngressNetwork };
	};
	dns?: UiIngressDnsStatus;
}
