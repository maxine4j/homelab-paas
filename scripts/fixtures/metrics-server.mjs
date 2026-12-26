import Koa from "koa";

import { createDockerTelemetryListener, dockerTelemetryPort } from "./dist/docker/docker-telemetry-listener.js";
import { NodeDockerTransport } from "./dist/docker/docker-transport.js";
import { createMetricsRouter } from "./dist/metrics/metrics-router.js";
import { MetricsService } from "./dist/metrics/metrics-service.js";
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
new Koa().use(createMetricsRouter(metrics).routes()).listen(9090, "0.0.0.0");
