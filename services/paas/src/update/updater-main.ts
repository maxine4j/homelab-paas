import { hostname } from "node:os";

import { FileConfigStore } from "../config/config-store.ts";
import { PaasConfig } from "../config/paas-config.ts";
import { DockerClient } from "../docker/docker-client.ts";
import { DockerService } from "../docker/docker-service.ts";
import { NodeDockerTransport } from "../docker/docker-transport.ts";
import * as files from "../util/file.ts";
import { createLogger } from "../util/logger.ts";
import { sleep } from "../util/sleep.ts";
import { BootstrapStore } from "./bootstrap-store.ts";
import { ContainerHealth } from "./container-health.ts";
import { updateAttemptIdPattern } from "./types.ts";
import { UpdateRunner } from "./update-runner.ts";
import { UpdateStore } from "./update-store.ts";

const log = createLogger("updater");

try {
	// Launch contract: node dist/update/updater-main.js <attempt-id> <cluster-id> <prior-container-id>
	const [attemptId, clusterId, priorId, ...extra] = process.argv.slice(2);
	if (
		!attemptId
		|| !updateAttemptIdPattern.test(attemptId)
		|| !clusterId
		|| clusterId.length > 63
		|| !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(clusterId)
		|| !priorId
		|| !/^[a-f0-9]{64}$/.test(priorId)
		|| extra.length
	) {
		throw new Error("Expected update attempt, cluster and prior container IDs");
	}
	const transport = new NodeDockerTransport(
		{ socketPath: "/var/run/docker.sock", timeoutMs: 120_000, maxResponseBytes: 16 * 1024 * 1024 },
		sleep,
	);
	const docker = new DockerClient(transport);
	const runner = new UpdateRunner(
		docker,
		async (cluster, prior) => {
			// Read configuration with the original process's environment before stopping it.
			const config = new PaasConfig(new FileConfigStore(files.readFile, files.atomicWriteFile), prior.config.env);
			await config.load();
			if (config.getClusterId() !== cluster) throw new Error("Updater cluster does not match configuration");
			return new DockerService(docker, config);
		},
		new UpdateStore(files),
		new BootstrapStore(files),
		new ContainerHealth(docker, Date.now, sleep, async (id, timeoutMs) => {
			const { exitCode } = await docker.exec(
				id,
				["node", "dist/bootstrap/install-main.js", "verify-management"],
				undefined,
				Math.min(8_000, timeoutMs),
			);
			return exitCode === 0;
		}),
		Date.now,
		sleep,
	);
	const outcome = await runner.run({ attemptId, clusterId, priorId, helperHostname: hostname() });
	process.exitCode = outcome === "succeeded" ? 0 : 1;
} catch (err) {
	log.error({ err }, "Control-plane updater exited");
	process.exitCode = 1;
}
