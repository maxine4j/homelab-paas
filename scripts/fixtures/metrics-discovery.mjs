import assert from "node:assert/strict";

import { DockerClient } from "./dist/docker/docker-client.js";
import { DockerService } from "./dist/docker/docker-service.js";
import { NodeDockerTransport } from "./dist/docker/docker-transport.js";
import { ScraperNetworking } from "./dist/docker/scraper-networking.js";
import { sleep } from "./dist/util/sleep.js";

const client = new DockerClient(
	new NodeDockerTransport(
		{ socketPath: "/var/run/docker.sock", timeoutMs: 10000, maxResponseBytes: 16777216 },
		sleep,
	),
);
const config = { getClusterId: () => "fixture", getServices: () => ({ metrics: {}, late: {}, other: {} }) };
const networking = new ScraperNetworking(client, config);
const [action, ...args] = process.argv.slice(2);
if (action === "create") {
	const [resourceId, serviceId, port, path, image, enabled = "true", instanceId = "one"] = args;
	const id = await new DockerService(client, config).createResourceContainer({
		serviceId,
		resourceId,
		revision: "abcdef0123456789abcdef0123456789abcdef01",
		spec: `${port}-${path.replaceAll("/", "")}-${enabled}`,
		instanceId,
		imageId: image,
		metrics: enabled === "true" ? { port: Number(port), path } : undefined,
		command: [
			"node",
			"-e",
			`require('node:http').createServer((req,res)=>{res.statusCode=req.url===${JSON.stringify(path)}?200:404;res.end('task37_endpoint 37\\n')}).listen(${Number(port)},'0.0.0.0');setInterval(()=>{console.log('late-stdout');console.error('late-stderr')},1000)`,
		],
	});
	await client.startContainer(id);
	console.log(id);
} else if (action === "reconcile") {
	await networking.reconcile();
} else if (action === "targets" || action === "stack") {
	const expected = action === "stack" ? 3 : Number(args[0]);
	const services = action === "stack" ? ["metrics"] : ["late", "other"];
	const deadline = Date.now() + 100000;
	for (;;) {
		const response = await fetch("http://victoriametrics:8428/api/v1/targets");
		const body = await response.json();
		const targets = body.data.activeTargets.filter(
			(target) => target.labels.job === "workloads" && services.includes(target.labels.serviceId),
		);
		const unique = new Set(targets.map((target) => target.labels.containerId));
		if (
			targets.length === expected
			&& unique.size === expected
			&& targets.every((target) => target.health === "up")
		)
			break;
		if (Date.now() > deadline) assert.fail(JSON.stringify({ expected, targets }));
		await sleep(1000);
	}
} else throw new Error("Unknown discovery fixture action");
await networking.stop();
