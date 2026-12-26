import { expect, test, vi } from "vitest";

import type { DockerContainerDetails } from "../docker/types.ts";
import { TargetDiscovery } from "./target-discovery.ts";

const workload = (id: string, ip: string, overrides: Partial<DockerContainerDetails> = {}): DockerContainerDetails => ({
	id,
	imageId: "image",
	running: true,
	networks: {
		"paas-local-demo": { address: ip, aliases: ["app"] },
		"paas-local-other": { address: "192.0.2.1", aliases: [] },
	},
	labels: {
		"homelab-paas.cluster": "local",
		"homelab-paas.service": "demo",
		"homelab-paas.resource": "app",
		"homelab-paas.revision": "ABCDEF012345",
		"homelab-paas.spec": "private-spec",
		"homelab-paas.metrics.scrape": "true",
		"homelab-paas.metrics.port": "9091",
		"homelab-paas.metrics.path": "/custom",
		"arbitrary-label": "private-label",
	},
	env: { PASSWORD: "private-password" },
	...overrides,
});

test("refreshes targets as workloads are added, replaced, opted out and removed", async () => {
	const current = new Map<string, DockerContainerDetails | null>();
	const docker = {
		listClusterWorkloads: vi.fn(async () => [...current.keys()].map((id) => ({ id, serviceId: "demo" }))),
		inspectServiceContainer: vi.fn(async (_serviceId: string, id: string) => current.get(id) ?? null),
	};
	const discovery = new TargetDiscovery(docker, "local");
	expect(await discovery.listTargets()).toEqual([]);
	current.set("one", workload("one", "10.0.0.1"));
	current.set("two", workload("two", "10.0.0.2"));
	expect(await discovery.listTargets()).toEqual(
		["one", "two"].map((containerId, index) => ({
			targets: [`10.0.0.${index + 1}:9091`],
			labels: {
				cluster: "local",
				serviceId: "demo",
				resourceId: "app",
				revision: "abcdef0",
				containerId,
				__metrics_path__: "/custom",
			},
		})),
	);
	const next = workload("next", "10.0.0.3");
	next.labels["homelab-paas.revision"] = "0123456789";
	next.labels["homelab-paas.metrics.port"] = "9293";
	next.labels["homelab-paas.metrics.path"] = "/changed";
	current.set(next.id, next);
	expect((await discovery.listTargets()).map(({ labels }) => labels.containerId)).toEqual(["one", "two", "next"]);
	current.set("one", null);
	current.set("two", workload("two", "10.0.0.2", { running: false }));
	const disabled = workload("disabled", "10.0.0.4");
	delete disabled.labels["homelab-paas.metrics.scrape"];
	current.set(disabled.id, disabled);
	current.set("detached", workload("detached", "", { networks: { other: { address: "10.0.0.5", aliases: [] } } }));
	expect(await discovery.listTargets()).toEqual([
		{
			targets: ["10.0.0.3:9293"],
			labels: {
				cluster: "local",
				serviceId: "demo",
				resourceId: "app",
				revision: "0123456",
				containerId: "next",
				__metrics_path__: "/changed",
			},
		},
	]);
	current.delete(next.id);
	expect(await discovery.listTargets()).toEqual([]);
	expect(docker.listClusterWorkloads).toHaveBeenLastCalledWith({ metricsOnly: true });
});
