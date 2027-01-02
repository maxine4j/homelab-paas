// Runs inside the fixture control-plane container. Commits the real
// metrics.sd.yaml and its referenced dashboard sources into a disposable Git
// fixture, then publishes them through the compiled descriptor decoder, Git
// reader and dashboard reconciler to the platform dashboard directory.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { parseDescriptor } from "@homelab-paas/shared-contracts";

import { GitClient } from "./dist/git/git-client.js";
import { GitService } from "./dist/git/git-service.js";
import { NodeGitTransport } from "./dist/git/git-transport.js";
import {
	DashboardPublicationStore,
	DashboardResourceReconciler,
	dashboardUid,
} from "./dist/reconciler/resources/dashboard/dashboard-reconciler.js";
import { dashboardDirectory } from "./dist/store/platform-paths.js";
import * as files from "./dist/util/file.js";
import { parseYaml, stringifyYaml } from "./dist/util/yaml.js";

const exec = promisify(execFile);
const ACTION = process.argv[2];
const REPO = "/fixture/repo";
const SOURCE = "/fixture-src/services/metrics";
const DESCRIPTOR = "services/metrics/metrics.sd.yaml";
const PUBLICATION_ROOT = dashboardDirectory;

const runGit = async (...args) =>
	(
		await exec("git", [
			"-c",
			"safe.directory=*",
			"-c",
			"user.name=fixture",
			"-c",
			"user.email=fixture@invalid",
			"-C",
			REPO,
			...args,
		])
	).stdout;

if (!["publish", "update-title", "remove-resource"].includes(ACTION)) throw new Error(`Unknown action: ${ACTION}`);

// Rebuild the fixture worktree from the committed production sources each run.
await files.rm(REPO, { recursive: true, force: true });
await files.mkdir(`${REPO}/${DESCRIPTOR.split("/").slice(0, -1).join("/")}`, { recursive: true });
await files.writeFile(`${REPO}/${DESCRIPTOR}`, await files.readFileBytes(`${SOURCE}/${DESCRIPTOR.split("/").at(-1)}`));
const dashboardsSource = `${REPO}/services/metrics/dashboards`;
await files.mkdir(dashboardsSource, { recursive: true });
for (const name of await files.readdir(`${SOURCE}/dashboards`))
	await files.writeFile(`${dashboardsSource}/${name}`, await files.readFileBytes(`${SOURCE}/dashboards/${name}`));

// Lifecycle actions mutate the committed descriptor before publishing.
if (ACTION !== "publish") {
	const document = parseYaml(await files.readFile(`${REPO}/${DESCRIPTOR}`), DESCRIPTOR);
	if (ACTION === "update-title") document.resources["docker-overview"].title = "Docker overview updated";
	else delete document.resources["docker-overview"];
	await files.writeFile(`${REPO}/${DESCRIPTOR}`, stringifyYaml(document));
}

await runGit("init", "--quiet");
await runGit("add", "-A");
await runGit("commit", "--quiet", "-m", ACTION);
const revision = (await runGit("rev-parse", "HEAD")).trim();

// Exercise the compiled reading and publication pipeline end to end.
const transport = new NodeGitTransport({
	getGitConfig: () => ({ operationTimeoutSeconds: 30 }),
	getGitEnvironment: () => ({ PATH: process.env.PATH ?? "", HOME: "/tmp" }),
});
const gitService = new GitService(new GitClient(transport), "/fixture/cache");
const source = { remote: "local", descriptorPath: `${REPO}/${DESCRIPTOR}` };
const descriptorText = new TextDecoder().decode(await gitService.readArtifact("metrics", source, revision, DESCRIPTOR));
const descriptor = parseDescriptor(parseYaml(descriptorText, DESCRIPTOR), "metrics");
const dashboards = Object.entries(descriptor.resources).filter(([, resource]) => resource.type === "dashboard");
assert.ok(dashboards.length > 0, "descriptor declares no dashboard resources");
const store = new DashboardPublicationStore(PUBLICATION_ROOT, files);
await new DashboardResourceReconciler(gitService, store).reconcile({
	serviceId: "metrics",
	revision,
	source,
	dashboards,
});
for (const [resourceId, resource] of dashboards) {
	assert.equal(await store.inspect({ serviceId: "metrics", resourceId, path: resource.path, revision }), "current");
	console.log(`uid ${resourceId} ${dashboardUid("metrics", resourceId, resource.path)}`);
}
