import type { HealthStatus, UiHealthTimeline } from "@homelab-paas/shared-contracts";

import type { DockerContainerDetails, DockerNetwork, ServiceContainer } from "../docker/types.ts";

export const maximumHealthPeriods = 2000;
export type HealthHistory = Record<string, UiHealthTimeline>;

export interface HealthDocker {
	listServiceContainers(serviceId: string): Promise<ServiceContainer[]>;
	inspectServiceContainer(serviceId: string, containerId: string): Promise<DockerContainerDetails | null>;
	inspectServiceNetwork(serviceId: string): Promise<DockerNetwork | null>;
}

export interface HealthObservation {
	health: HealthStatus;
	signature: string;
}

/** An absent running flag means the listed container disappeared during inspection. */
export interface HealthContainerInspection {
	running?: boolean;
}
