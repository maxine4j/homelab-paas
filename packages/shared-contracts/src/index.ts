export { parseDescriptor, serviceDescriptorSchema } from "./service-descriptor.ts";
export { uiLiveTargetSchema, uiLiveClientSchema, uiLiveServerSchema, uiLiveTargetFromPath } from "./ui-live.ts";

export const maxPasskeyDestinationLength = 4096;

export type {
	ServiceDescriptor,
	Resource,
	WebResource,
	StaticResource,
	WorkerResource,
	PostgresResource,
	RabbitMqResource,
	DashboardResource,
	EnvironmentVariable,
	ResourceVolume,
	ResourceDevice,
	ResourceLimits,
	ResourceHostPort,
} from "./service-descriptor.ts";
export type {
	UiAuthSettings,
	UiPasskeyEligibility,
	UiSecrets,
	UiSecretsUpdate,
	JsonValue,
	UiLiveTarget,
	UiLiveData,
	UiLiveServerMessage,
	UiCluster,
	UiServiceSummary,
	UiServiceEvent,
	UiSecretFailure,
	UiContainer,
	UiResource,
	HealthStatus,
	UiHealthPeriod,
	UiHealthTimeline,
	SyncStatus,
	UiService,
	UiRevisionMetadata,
	UiLogs,
	UiEditableConfig,
	UiConfigField,
	UiConfigUpdate,
	UiGitRefresh,
	UiPaasVersions,
} from "./types.ts";
