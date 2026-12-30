import type { DockerContainerDetails, ServiceContainer } from "../docker/types.ts";
import type { ManagementSession } from "../ingress/auth/types.ts";

export interface ManagementRequestState {
	managementSession?: ManagementSession;
}

export interface UiDocker {
	listServiceContainers(serviceId: string, resourceId?: string): Promise<ServiceContainer[]>;
	inspectServiceContainer(serviceId: string, containerId: string): Promise<DockerContainerDetails | null>;
	readServiceContainerLogs(serviceId: string, containerId: string): Promise<string>;
}
