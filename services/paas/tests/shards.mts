import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { mkdtemp, rm, writeFile } from "../src/util/file.ts";

// Rounded Playwright test durations from GitHub Actions job 164933708217.
const durations = new Map<string, number>([
	["browser edits configuration on the host and consumers immediately see saved settings", 27],
	["the editor preserves failed drafts and requires a reload after another editor saves", 27],
	["a single updater replaces the control plane while Envoy and workloads keep running", 26],
	["Latest control-plane update succeeds from Versions and resumes in both tabs", 28],
	["control-plane update failure: unavailable digest", 19],
	["control-plane update failure: unstartable replacement", 22],
	["control-plane update failure: replacement health deadline", 84],
	["control-plane update failure: unhealthy restore", 52],
	["initial deployment owns isolated resources and unchanged Git keeps the workload", 12],
	["recreate serves committed updates and retires the previous container", 16],
	["surge serves committed updates and retires the previous container", 16],
	["failed surge readiness preserves the serving revision", 43],
	["simple devices support web and worker access, supplementary groups and replacement", 34],
	["manual refresh fetches one service independently and all services on demand", 120],
	["host ports publish TCP and UDP for web and worker, replace bindings and default to no publication", 46],
	["preformatted inspection content keeps long lines in horizontal scroll areas", 27],
	["authenticated Envoy pushes deployment snapshots/events and follows new Docker log output without polling", 27],
	["failed surge shows Progressing in blue then preserves Healthy with OutOfSync", 52],
	["browser OAuth works when the chooser script fails to load", 12],
	["browser OAuth returns to the original private URL and shares a session with management", 12],
	["management PWA assets require a session", 12],
	["browser OAuth denies a GitHub user outside the allowlist", 12],
	["management cutover stays unavailable before gateway enrollment", 22],
	["TLS resource hosts keep independent policies and transfer the primary alias without restarting workloads", 17],
	["passkey survives a restart and shares the workload session with management", 15],
	["production startup uses the isolated Envoy directory and cleans obsolete internal output only", 12],
	["Envoy admin stays private and confirms xDS across container restarts", 26],
	["the built image's production command deploys and authorizes without test composition", 12],
	["recovers a stopped workload", 23],
	["recovers a removed workload", 14],
	["recovers disconnected workload networking and live memory-limit drift from Engine events", 20],
	["control-plane restart restores routes, workload identity and signed sessions", 12],
	["invalid descriptors and Git failure preserve workloads while another service updates", 18],
	["manual pause blocks web and static ingress through Git refresh and restart until Resume", 27],
	["wrapped service actions share the full row while wide headings keep compact actions", 26],
	["HTTPS ingress and OAuth responses enforce one HSTS policy and the HTTP redirect omits it", 11],
	["ingress replaces spoofed identity for private workloads and strips it from public workloads", 11],
	["ingress session boundaries strip platform cookies and reject invalid sessions and return targets", 11],
	["OAuth state is bound to a browser nonce and expired state cannot log in", 11],
	["authorization errors fail closed for public ingress", 13],
	["static bundles retain ingress policy, clean replacements and shared primary routing through real Envoy", 17],
	["workers stay private through rollout, failed health checks, recovery and restart", 102],
	["workload WebSockets authenticate private handshakes, preserve public policy and strip platform cookies", 23],
]);

interface WeightedTest {
	name: string;
	seconds: number;
}

interface Shard {
	tests: string[];
	seconds: number;
}

interface ListedSuite {
	title: string;
	specs: { title: string }[];
	suites?: ListedSuite[];
}

export function balanceTests(tests: WeightedTest[], shardCount: number): Shard[] {
	const shards = Array.from({ length: shardCount }, (): Shard => ({ tests: [], seconds: 0 }));
	for (const test of tests.toSorted((left, right) => right.seconds - left.seconds)) {
		const shard = shards.reduce((lightest, candidate) =>
			candidate.seconds < lightest.seconds ? candidate : lightest,
		);
		shard.tests.push(test.name);
		shard.seconds += test.seconds;
	}
	return shards;
}

function suiteTests(suite: ListedSuite, parents: string[] = []): WeightedTest[] {
	const path = [...parents, suite.title];
	return [
		...suite.specs.map(({ title }) => ({
			name: [...path, title].join(" › "),
			seconds: durations.get(title) ?? 25,
		})),
		...(suite.suites ?? []).flatMap((child) => suiteTests(child, path)),
	];
}

if (import.meta.main) {
	const shardNumber = Number(process.argv[2]);
	const shardCount = 8;
	if (!Number.isInteger(shardNumber) || shardNumber < 1 || shardNumber > shardCount)
		throw new Error(`Expected a shard number from 1 to ${shardCount}`);

	const cwd = resolve(import.meta.dirname, "..");
	const playwright = ["exec", "playwright", "test", "--config", "tests/playwright.config.ts"];
	const report: { suites: ListedSuite[] } = JSON.parse(
		execFileSync("pnpm", [...playwright, "--list", "--reporter=json"], { cwd, encoding: "utf8" }),
	);
	const shards = balanceTests(
		report.suites.flatMap((suite) => suiteTests(suite)),
		shardCount,
	);
	const shard = shards[shardNumber - 1]!;
	if (!shard.tests.length) throw new Error(`No tests assigned to shard ${shardNumber}`);

	const directory = await mkdtemp(join(tmpdir(), "paas-shard-"));
	try {
		const list = join(directory, "tests.txt");
		await writeFile(list, `${shard.tests.join("\n")}\n`);
		console.error(`Shard ${shardNumber}/${shardCount}: ${shard.tests.length} tests, ${shard.seconds}s estimated`);
		const run = spawnSync("pnpm", [...playwright, "--test-list", list, ...process.argv.slice(3)], {
			cwd,
			stdio: "inherit",
		});
		if (run.error) throw run.error;
		process.exitCode = run.status ?? 1;
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
