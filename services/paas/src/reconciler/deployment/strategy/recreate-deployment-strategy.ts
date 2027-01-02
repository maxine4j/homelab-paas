import type { IDockerService } from "../../../docker/docker-service.ts";
import type { INetworkingService } from "../../networking/networking-service.ts";
import type { IResourceRoutingPolicy } from "../../networking/resource-routing-policy.ts";
import type { IResourceSpecification } from "../../resource-specification.ts";
import type { IDeploymentContainers } from "../deployment-containers.ts";
import type { DeploymentRequest } from "../types.ts";
import type { DeploymentStrategy } from "./types.ts";

const DEFAULT_TERMINATION_TIMEOUT_SEC = 30;

/** Recreate owns replacement sequencing; callers own serialization and retries. */
export class RecreateDeploymentStrategy implements DeploymentStrategy {
	readonly resourceType = "web";
	readonly name = "recreate";

	constructor(
		private readonly routing: IResourceRoutingPolicy,
		private readonly docker: IDockerService,
		private readonly networking: INetworkingService,
		private readonly containers: IDeploymentContainers,
		private readonly generateInstanceId: () => string,
		private readonly specification: IResourceSpecification,
	) {}

	async deploy(request: DeploymentRequest): Promise<void> {
		const { serviceId, resourceId, resource } = request;
		const current = await this.docker.listServiceContainers(serviceId, resourceId);
		await this.docker.prepareServiceNetwork(serviceId);
		const network = await this.docker.inspectServiceNetwork(serviceId);
		if (!network) throw new Error("Service network is unavailable");
		const running = current.filter(({ state }) => state === "running");
		const active = running.at(0);
		const retained =
			!request.force
			&& running.length === 1
			&& active?.spec === request.spec
			&& this.specification.matchesRuntime(
				resourceId,
				resource,
				await this.docker.inspectServiceContainer(serviceId, active.id),
				network,
			)
				? active
				: undefined;
		const hostname = `${resourceId}.${serviceId}`;
		const predecessors = current.filter(({ id }) => id !== retained?.id).map(({ id }) => id);
		const timeoutSeconds = resource.termination?.timeoutSeconds ?? DEFAULT_TERMINATION_TIMEOUT_SEC;
		let address: string;
		if (retained) {
			await this.containers.stop(serviceId, predecessors, timeoutSeconds, "Failed to stop previous containers");
			address = await this.containers.waitReady({
				serviceId,
				containerId: retained.id,
				networkName: network.name,
				resource,
			});
		} else {
			const imageId = await this.docker.resolveImage(resource.image);
			await this.networking.withdraw(hostname);
			await this.containers.stop(serviceId, predecessors, timeoutSeconds, "Failed to stop previous containers");
			({ address } = await this.containers.startReady({
				serviceId,
				resourceId,
				revision: request.revision,
				spec: request.spec,
				instanceId: this.generateInstanceId(),
				imageId,
				networkName: network.name,
				resource,
			}));
		}
		// Publication may succeed before confirmation fails. Keep the ready container.
		await this.networking.routeTo(hostname, this.routing.webEndpoint(resource, address));
		await this.containers.removeStopped(serviceId, predecessors, "Container retirement failed");
	}
}
