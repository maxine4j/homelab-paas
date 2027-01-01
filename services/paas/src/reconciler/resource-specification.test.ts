import { expect, test } from "vitest";

import { telemetryClientDirectory } from "../docker/docker-telemetry-certificates.ts";
import type { DeploymentWebResource, DeploymentWorkerResource } from "./deployment/types.ts";
import { ResourceSpecification } from "./resource-specification.ts";

const specification = new ResourceSpecification();

test("metrics opt-in, endpoint and scraper role replace workloads; default paths are equivalent", () => {
	const resource = { type: "worker" as const, image: "app:1", healthcheckPort: 8080 };
	const hash = (settings: object) => specification.get("app", { ...resource, ...settings });
	expect(hash({ metrics: { port: 9091 } })).toBe(hash({ metrics: { port: 9091, path: "/metrics" } }));
	expect(hash({ metricsScraper: false })).toBe(hash({}));
	const hashes = [
		{},
		{ metrics: { port: 9091 } },
		{ metrics: { port: 9092 } },
		{ metrics: { port: 9091, path: "/stats" } },
		{ metricsScraper: true },
	].map(hash);
	expect(new Set(hashes).size).toBe(hashes.length);
});
const web: DeploymentWebResource = {
	type: "web",
	image: "app:1",
	ingress: { network: "internet", auth: false, port: 8080 },
};
const worker: DeploymentWorkerResource = { type: "worker", image: "app:1", healthcheckPort: 9090 };

test("renewing the telemetry credentials replaces only workloads mounting them", () => {
	let fingerprint = "first";
	const managed = new ResourceSpecification(() => fingerprint);
	const collector = {
		...worker,
		volumes: [{ hostPath: telemetryClientDirectory, mountPath: "/tls", readOnly: true }],
	};
	const first = managed.get("telegraf", collector);
	const ordinary = managed.get("ordinary", worker);
	fingerprint = "second";
	expect(managed.get("telegraf", collector)).not.toBe(first);
	expect(managed.get("ordinary", worker)).toBe(ordinary);
});

test("changing a named volume changes the workload specification", () => {
	const original = { ...worker, volumes: [{ name: "data", mountPath: "/data" }] };
	expect(specification.get("app", { ...original, volumes: [{ name: "other", mountPath: "/data" }] })).not.toBe(
		specification.get("app", original),
	);
});
const settings = {
	selinuxLabeling: false,
	command: ["app", "--serve"],
	env: [
		{ name: "Z", value: "last" },
		{ name: "A", value: "old" },
		{ name: "A", value: "resolved-secret" },
	],
	volumes: [
		{ hostPath: "/srv/default", mountPath: "/default" },
		{ hostPath: "/srv/owned", mountPath: "/owned", ownership: { uid: 123, gid: 456 } },
		{ hostPath: "/srv/unowned", mountPath: "/unowned", ownership: false },
		{ hostPath: "/srv/readonly", mountPath: "/readonly", readOnly: true, ownership: { uid: 7, gid: 8 } },
	],
	devices: [
		{ hostPath: "/dev/dri", mountPath: "/dev/dri" },
		{ hostPath: "/dev/video0", mountPath: "/dev/video1", permissions: "rw" },
	],
	supplementaryGroups: [44, 7],
	hostPorts: [{ protocol: "tcp", containerPort: 8080, hostPort: 18080, bindAddress: "127.0.0.1" }],
	limits: { cpus: 1.5, memoryMiB: 512 },
	replicas: 1,
	rolloutStrategy: "recreate",
	healthcheckUrl: "/ready",
	termination: { timeoutSeconds: 60 },
} satisfies Partial<DeploymentWorkerResource>;

test.each([
	["web defaults", web, "bdcfff8665a7d41fea79d56d64039b802ad3dec5fb565f0d07d387ac301586ac"],
	["worker defaults", worker, "a16525387caa645120bc53469810ea9ef16985a2b0306f9c52e72fe89f68d78e"],
	[
		"web settings",
		{ ...web, ...settings, primary: true },
		"3ff70433406eb738b041866fb7f3e30028fd93b8477bdff0c2b94a048873cb11",
	],
	["worker settings", { ...worker, ...settings }, "7668dd5cb031f8ff8c61a8de8d51acee5fa1b2532e3f4080bb77412387b932a6"],
])("retains the persisted hash for %s", (_name, resource, hash) => {
	expect(specification.get("app", resource)).toBe(hash);
});

test.each([web, worker])("normalizes explicit defaults for $type", (resource) => {
	expect(
		specification.get("app", {
			...resource,
			privileged: false,
			selinuxLabeling: true,
			env: [],
			volumes: [],
			devices: [],
			supplementaryGroups: [],
			hostPorts: [],
			limits: {},
			replicas: 1,
			rolloutStrategy: "recreate",
			healthcheckUrl: null,
			termination: { timeoutSeconds: 30 },
		}),
	).toBe(specification.get("app", resource));
});

test.each([web, worker])("privileged mode changes the $type workload specification", (resource) => {
	expect(specification.get("app", { ...resource, privileged: true })).not.toBe(specification.get("app", resource));
});

test.each([web, worker])("normalizes equivalent settings for $type", (resource) => {
	expect(
		specification.get("app", {
			...resource,
			...settings,
			env: [
				{ name: "A", value: "resolved-secret" },
				{ name: "Z", value: "last" },
			],
			supplementaryGroups: [7, 44],
			devices: settings.devices.map((device) => ({ permissions: "rwm", ...device })),
			volumes: settings.volumes.map((volume) => ({ readOnly: false, ...volume })),
		}),
	).toBe(specification.get("app", { ...resource, ...settings }));
});

test("primary selection does not change the container hash", () => {
	expect(specification.get("app", { ...web, primary: true })).toBe(specification.get("app", web));
	expect(specification.get("app", { ...web, primary: false })).toBe(specification.get("app", web));
});
