import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { expect, test } from "vitest";

import { mkdtemp, readFile, rm, writeFile } from "../../src/util/file.ts";

const runner = resolve(import.meta.dirname, "../containers.mjs");

test.each([0, 1])("loads the shared archive before running a shard (load exit %i)", async (loadExit) => {
	const directory = await mkdtemp(join(tmpdir(), "paas-runner-"));
	const archive = join(directory, "e2e-images.tar.zst");
	const log = join(directory, "docker.log");
	let artifacts: string | undefined;
	try {
		await writeFile(archive, "test archive");
		await writeFile(
			join(directory, "docker"),
			`#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_LOG"
if [ "$1" = exec ] && [ "$4" = load ]; then exit "$LOAD_EXIT"; fi
`,
			{ mode: 0o700 },
		);
		const run = spawnSync(process.execPath, [runner, "e2e", "--fully-parallel", "--shard=3/14"], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${directory}:${process.env["PATH"]}`,
				PAAS_TEST_IMAGE_ARCHIVE: archive,
				DOCKER_LOG: log,
				LOAD_EXIT: String(loadExit),
			},
			timeout: 10_000,
		});
		artifacts = run.stdout?.match(/^Container test artifacts: (.+)$/m)?.[1];
		const commands = (await readFile(log))?.split("\n") ?? [];
		expect(commands.find((command) => command.startsWith("run "))).toContain(
			`--mount type=bind,source=${archive},target=/test-images.tar.zst,readonly`,
		);
		const load = commands.findIndex((command) => command.endsWith("docker load --input /test-images.tar.zst"));
		const tests = commands.findIndex((command) => command.endsWith("pnpm test:e2e --fully-parallel --shard=3/14"));
		expect(load).toBeGreaterThanOrEqual(0);
		expect(commands).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(save|pull) /)]));
		expect(commands).toEqual(expect.arrayContaining([expect.stringMatching(/^rm -fv /)]));
		if (loadExit === 0) {
			expect(run.status, run.stderr).toBe(0);
			expect(tests).toBeGreaterThan(load);
		} else {
			expect(run.status).toBe(1);
			expect(run.stderr).toContain("docker exec failed (1)");
			expect(tests).toBe(-1);
		}
	} finally {
		if (artifacts) await rm(artifacts, { recursive: true, force: true });
		await rm(directory, { recursive: true, force: true });
	}
});
