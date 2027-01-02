import type { DockerContainerDetails, ServiceContainer } from "../docker/types.ts";
import type { ManagementSession } from "../ingress/auth/types.ts";
import type { PlatformAuthority } from "../ingress/types.ts";

export interface CutoverAttempt {
	sessionId: string;
	source: PlatformAuthority;
	probe: PlatformAuthority;
	revision: string;
	expiresAt: number;
	proved: boolean;
}

export interface ManagementRequestState {
	managementSession?: ManagementSession;
}

export interface UiDocker {
	listServiceContainers(serviceId: string, resourceId?: string): Promise<ServiceContainer[]>;
	inspectServiceContainer(serviceId: string, containerId: string): Promise<DockerContainerDetails | null>;
	readServiceContainerLogs(serviceId: string, containerId: string): Promise<string>;
}
