import Koa from "koa";

import { DockerClient } from "./dist/docker/docker-client.js";
import { DockerService } from "./dist/docker/docker-service.js";
import { createDockerTelemetryListener, dockerTelemetryPort } from "./dist/docker/docker-telemetry-listener.js";
import { NodeDockerTransport } from "./dist/docker/docker-transport.js";
import { createDiscoveryRouter } from "./dist/metrics/discovery-router.js";
import { createMetricsRouter } from "./dist/metrics/metrics-router.js";
import { MetricsService } from "./dist/metrics/metrics-service.js";
import { TargetDiscovery } from "./dist/metrics/target-discovery.js";
import { readFileBytes } from "./dist/util/file.js";
import { sleep } from "./dist/util/sleep.js";

const [ca, cert, key] = await Promise.all(
	["ca.pem", "cert.pem", "key.pem"].map((name) => readFileBytes(`/telemetry-server/${name}`)),
);
const transport = new NodeDockerTransport(
	{
		socketPath: "/var/run/docker.sock",
		timeoutMs: 4_000,
		maxResponseBytes: 4 * 1024 * 1024,
	},
	sleep,
);
createDockerTelemetryListener({ ca, cert, key }, transport).listen(dockerTelemetryPort, "0.0.0.0");

const metrics = new MetricsService("fixture", process.env.BUILD_SHA, async () => [
	{
		serviceId: "demo",
		activeRevision: "abcdef012345",
		desiredRevision: "abcdef012345",
		health: "Healthy",
		sync: "Synced",
	},
]);
metrics.request("GET", 200, 0.1);
metrics.reconciliation("demo", "abcdef012345", "success", 0.2);
const client = new DockerClient(transport);
const inventory = new DockerService(client, { getClusterId: () => "fixture" });
new Koa()
	.use(createMetricsRouter(metrics).routes())
	.use(
		createDiscoveryRouter(
			new TargetDiscovery(inventory, "fixture"),
			process.env.PAAS_METRICS_DISCOVERY_TOKEN,
		).routes(),
	)
	.listen(9090, "0.0.0.0");
