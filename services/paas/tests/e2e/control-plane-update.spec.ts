import type { UiPaasUpdateAttempt } from "@homelab-paas/shared-contracts";
import { type Browser, type Page, chromium, expect, test } from "@playwright/test";

import { UpdateStore } from "../../src/update/update-store.ts";
import * as files from "../../src/util/file.ts";
import { readFile, writeFile } from "../../src/util/file.ts";
import { ContainerEnvironment } from "../util/container-environment.ts";
import { captureDiagnostics } from "../util/diagnostics.ts";
import { waitFor } from "../util/wait.ts";

interface ContainerInspection {
	Id: string;
	Image: string;
	Mounts: { Source: string; Destination: string; RW: boolean }[];
	State: { Running: boolean; StartedAt: string; Health?: { Status: string } };
	NetworkSettings: { Networks: Record<string, { NetworkID: string; Aliases: string[] | null }> };
}

interface ContainerEvent {
	Action: string;
	timeNano: number;
	Actor: { ID: string };
}

const submitUpdate = (env: ContainerEnvironment, endpoint: string, cookie: string, image: string) => {
	const body = JSON.stringify({ image, track: "stable" });
	return env.request(endpoint, cookie, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(body)),
			origin: new URL(endpoint).origin,
			"x-paas-update": "1",
		},
		body,
	});
};

const installedVersion = (page: Page) =>
	page.locator("dl > div").filter({ has: page.getByText("Installed version", { exact: true }) });

const openVersions = async (env: ContainerEnvironment, browser: Browser) => {
	const context = await browser.newContext();
	await context.addCookies([
		{
			name: "__Host-paas_management",
			value: env.managementToken,
			url: env.url(""),
			secure: true,
		},
	]);
	const page = await context.newPage();
	await page.goto(env.url("", "/#/cluster/versions"));
	await expect(page.getByRole("button", { name: "Update now" })).toBeEnabled();
	await expect(installedVersion(page)).toContainText("v1.0.0");
	await expect(page.getByText("v2.0.0", { exact: true })).toBeVisible();
	await expect(
		page.getByText("New ingress requests may briefly fail while the control plane restarts."),
	).toBeVisible();
	return page;
};

const clickUpdate = async (page: Page): Promise<string> => {
	const accepted = page.waitForResponse(
		(response) => response.url().endsWith("/api/ui/cluster/update") && response.request().method() === "POST",
	);
	await page.getByRole("button", { name: "Update now" }).click();
	const response = await accepted;
	expect(response.status()).toBe(202);
	const { attemptId } = await response.json();
	expect(attemptId).toEqual(expect.any(String));
	await expect.poll(() => page.evaluate(() => sessionStorage.getItem("paas-update-attempt"))).toBe(attemptId);
	return attemptId;
};

const expectBrowserOutcome = async (page: Page, id: string, version: string, outcome: string) => {
	const verify = async () => {
		const latest = page.getByRole("region", { name: "Latest update" });
		await expect(latest).toContainText(id, { timeout: 20_000 });
		await expect(latest).toContainText(outcome);
		await expect(page.getByText("Running version unverified")).toHaveCount(0);
		await expect(installedVersion(page)).toContainText(version);
	};
	await verify();
	await page.reload();
	await verify();
};

const mounts = (container: ContainerInspection) =>
	container.Mounts.map(({ Source, Destination, RW }) => ({ Source, Destination, RW })).sort((a, b) =>
		a.Destination.localeCompare(b.Destination),
	);
const networks = (container: ContainerInspection) =>
	Object.fromEntries(
		Object.entries(container.NetworkSettings.Networks).map(([name, { NetworkID, Aliases }]) => [
			name,
			{ NetworkID, Aliases: [...(Aliases ?? [])].sort() },
		]),
	);

test("a single updater replaces the control plane while Envoy and workloads keep running", async () => {
	test.skip(process.env["PAAS_PRIVATE_TEST_ENGINE"] !== "1", "Requires the disposable local Engine");
	const info = test.info();
	const env = new ContainerEnvironment();
	const inspect = async (id: string): Promise<ContainerInspection> =>
		JSON.parse(await env.docker(["inspect", id])).at(0);
	const containerId = async (service: string) =>
		(await env.docker(["inspect", "-f", "{{.Id}}", service === "paas" ? env.controller : env.envoy])).trim();
	const workloads = async () =>
		Promise.all(Object.keys(env.config.services).map(async (service) => (await env.workloadIds(service)).sort()));
	try {
		const fixture = await env.start("update");
		const bootstrap = (await readFile(fixture.bootstrapPath))!;
		const prior = await inspect(await containerId("paas"));
		expect(prior.Image).toBe(fixture.previousImageId);
		expect(bootstrap).toBe(`${fixture.previousPin}\n`);
		const name = (await env.docker(["inspect", "--format", "{{.Name}}", prior.Id])).trim().slice(1);
		const envoy = await containerId("envoy");
		const originalWorkloads = await workloads();
		for (const ids of originalWorkloads) expect(ids).toHaveLength(1);
		const cookie = env.managementCookie;
		const tokenPath = "/var/lib/paas/platform/metrics-discovery.token";
		const token = await readFile(`${env.directory}/var/platform/metrics-discovery.token`);
		expect(token).toBeTruthy();
		const endpoint = env.url("", "/api/ui/cluster/update");
		const before = await env.request(endpoint, cookie);
		expect(before.status).toBe(200);
		expect(await before.json()).toBeNull();
		await expect(env.docker(["image", "inspect", fixture.image])).rejects.toThrow();

		const helperName = `paas-${env.cluster}-control-plane-updater`;
		const submit = () => submitUpdate(env, endpoint, cookie, fixture.image);

		// Block the actual Docker pull so both submissions reach the same running control plane.
		await env.docker(["pause", fixture.registry]);
		const { helper, attemptId } = await (async () => {
			try {
				const responses = await Promise.all([submit(), submit()]);
				expect(responses.map(({ status }) => status).sort()).toEqual([202, 409]);
				const { attemptId } = await responses.find(({ status }) => status === 202)!.json();
				expect(attemptId).toEqual(expect.any(String));
				const helper = await inspect(helperName);
				expect(helper.State.Running).toBe(true);
				expect(helper.Image).toBe(prior.Image);
				const active = await env.request(endpoint, cookie);
				expect(active.status).toBe(200);
				expect(await active.json()).toMatchObject({ attemptId, image: fixture.image });
				return { helper, attemptId };
			} finally {
				await env.docker(["unpause", fixture.registry]);
			}
		})();

		const replacement = await waitFor("replacement running while the original is stopped", async () => {
			const candidate = await inspect(name);
			return candidate.Id !== prior.Id && candidate.State.Running && candidate;
		});
		expect(replacement.Image).toBe(fixture.replacementImageId);
		expect((await inspect(prior.Id)).State.Running).toBe(false);
		expect(await inspect(helperName)).toMatchObject({
			Id: helper.Id,
			Image: prior.Image,
			State: { Running: true },
		});
		expect((await env.docker(["image", "inspect", "--format", "{{.Id}}", prior.Image])).trim()).toBe(prior.Image);
		expect(await readFile(fixture.bootstrapPath)).toBe(bootstrap);
		await writeFile(`${env.directory}/etc/allow-replacement`, "ready");

		const final = await waitFor("terminal update status from the replacement", async () => {
			const response = await env.request(endpoint, cookie);
			if (response.status !== 200) return false;
			const attempt = await response.json();
			return attempt?.phase === "succeeded" && { attempt, cache: response.headers.get("cache-control") };
		});
		expect(final.cache).toBe("no-store");
		expect(final.attempt).toEqual({
			attemptId,
			image: fixture.image,
			targetVersion: "v2.0.0",
			phase: "succeeded",
			startedAt: expect.any(String),
			updatedAt: expect.any(String),
		});
		const running = await inspect(name);
		expect(running).toMatchObject({
			Id: replacement.Id,
			Image: fixture.replacementImageId,
			State: { Running: true, Health: { Status: "healthy" } },
		});
		expect(await readFile(fixture.bootstrapPath)).toBe(`${fixture.image}\n`);
		await waitFor("helper and retired control plane removed", async () =>
			(await env.docker(["ps", "-aq", "--no-trunc"]))
				.trim()
				.split("\n")
				.every((id) => id !== helper.Id && id !== prior.Id),
		);
		expect(await containerId("envoy")).toBe(envoy);
		expect(await workloads()).toEqual(originalWorkloads);
		expect(mounts(running)).toEqual(mounts(prior));
		expect(networks(running)).toEqual(networks(prior));
		expect((await env.request(env.url("private", "/version"), env.publicCookie)).status).toBe(200);
		expect((await env.docker(["exec", running.Id, "cat", tokenPath])) === token).toBe(true);
	} finally {
		try {
			await captureDiagnostics(env);
			await info.attach("cluster", { body: env.directory, contentType: "text/plain" });
		} finally {
			await env.close();
		}
	}
});

test("Latest control-plane update succeeds from Versions and resumes in both tabs", async () => {
	test.skip(process.env["PAAS_PRIVATE_TEST_ENGINE"] !== "1", "Requires the disposable local Engine");
	test.setTimeout(180_000);
	const env = new ContainerEnvironment();
	let browser: Browser | undefined;
	try {
		const fixture = await env.start("update");
		const store = new UpdateStore(files, `${env.directory}/var/platform/update`);
		const time = new Date().toISOString();
		await store.writeLatest({
			attemptId: "previous-attempt",
			image: fixture.image,
			phase: "failed",
			failureCode: "pull-failed",
			startedAt: time,
			updatedAt: time,
		});
		browser = await chromium.connect(await env.startBrowser());
		const page = await openVersions(env, browser);
		await writeFile(
			`${env.directory}/etc/update-stable-candidate`,
			fixture.image.replace(/sha256:[a-f0-9]{64}$/, `sha256:${"b".repeat(64)}`),
		);
		const track = page.getByRole("combobox", { name: "Release track" });
		await track.selectOption("latest");
		await expect(track).toHaveValue("latest");
		await expect(page.getByText("Latest published commit")).toBeVisible();
		await page.reload();
		await expect(track).toHaveValue("latest");
		await expect(page.getByRole("heading", { name: "Update available" })).toBeVisible();
		await env.docker(["pause", fixture.registry]);
		let id: string;
		let otherTab: Page;
		try {
			id = await clickUpdate(page);
			otherTab = await page.context().newPage();
			await otherTab.goto(env.url("", "/#/cluster/versions"));
			await expect(otherTab.getByRole("region", { name: "Latest update" })).toContainText(id);
			await expect(otherTab.getByRole("button", { name: "Update now" })).toBeDisabled();
		} finally {
			await env.docker(["unpause", fixture.registry]);
		}
		await expect(page.getByText(/Reconnecting to the control plane/)).toBeVisible({ timeout: 30_000 });
		await writeFile(`${env.directory}/etc/allow-replacement`, "ready");
		await expectBrowserOutcome(page, id, "v2.0.0", "The replacement passed Docker health.");
		await expectBrowserOutcome(otherTab, id, "v2.0.0", "The replacement passed Docker health.");
		await expect(page.getByRole("region", { name: "Recent updates" })).toContainText("previous-attempt");
		expect(await store.readHistory()).toMatchObject({
			latest: { attemptId: id, phase: "succeeded", targetVersion: "a".repeat(40) },
			recent: [{ attemptId: "previous-attempt", phase: "failed" }],
		});
	} finally {
		try {
			await browser?.close();
			await captureDiagnostics(env);
		} finally {
			await env.close();
		}
	}
});

for (const { scenario, phase, failureCode } of [
	{ scenario: "unavailable digest", phase: "failed", failureCode: "pull-failed" },
	{ scenario: "unstartable replacement", phase: "rolled-back", failureCode: "start-failed" },
	{ scenario: "replacement health deadline", phase: "rolled-back", failureCode: "health-timeout" },
	{ scenario: "unhealthy restore", phase: "rollback-failed", failureCode: "restore-failed" },
] as const) {
	test(`control-plane update failure: ${scenario}`, async () => {
		test.skip(process.env["PAAS_PRIVATE_TEST_ENGINE"] !== "1", "Requires the disposable local Engine");
		test.setTimeout(180_000);
		const info = test.info();
		const env = new ContainerEnvironment();
		let browser: Browser | undefined;
		let page: Page | undefined;
		const inspect = async (id: string): Promise<ContainerInspection> =>
			JSON.parse(await env.docker(["container", "inspect", id])).at(0);
		const containerId = async (service: string) =>
			(await env.docker(["inspect", "-f", "{{.Id}}", service === "paas" ? env.controller : env.envoy])).trim();
		const workloads = () =>
			Promise.all(
				Object.keys(env.config.services).map(async (service) => (await env.workloadIds(service)).sort()),
			);
		try {
			const cannotStart = scenario === "unstartable replacement" || scenario === "unhealthy restore";
			const fixture = await env.start("update", cannotStart ? "unstartable" : undefined);
			const bootstrap = await readFile(fixture.bootstrapPath);
			const prior = await inspect(await containerId("paas"));
			const envoy = await containerId("envoy");
			const originalWorkloads = await workloads();
			for (const ids of originalWorkloads) expect(ids).toHaveLength(1);
			const tokenPath = "/var/lib/paas/platform/metrics-discovery.token";
			const token = await readFile(`${env.directory}/var/platform/metrics-discovery.token`);
			expect(Boolean(token)).toBe(true);
			const updateDirectory = `${env.directory}/var/platform/update`;
			const store = new UpdateStore(files, updateDirectory);
			const candidateFile = `${env.directory}/etc/update-candidate`;
			const image =
				scenario === "unavailable digest"
					? fixture.image.replace(/sha256:[a-f0-9]{64}$/, `sha256:${"0".repeat(64)}`)
					: fixture.image;
			if (scenario === "unavailable digest") await writeFile(candidateFile, image, { mode: 0o600 });
			if (scenario === "unhealthy restore")
				await writeFile(`${env.directory}/etc/block-restored-startup`, "blocked");

			const endpoint = env.url("", "/api/ui/cluster/update");
			const cookie = env.managementCookie;
			const attemptId = await (async () => {
				if (scenario === "replacement health deadline") {
					browser = await chromium.connect(await env.startBrowser());
					page = await openVersions(env, browser);
					return clickUpdate(page);
				}
				const response = await submitUpdate(env, endpoint, cookie, image);
				expect(response.status).toBe(202);
				const { attemptId } = await response.json();
				expect(attemptId).toEqual(expect.any(String));
				return attemptId as string;
			})();
			if (page)
				await expect(page.getByText(/Reconnecting to the control plane/)).toBeVisible({ timeout: 30_000 });

			const candidateIds = async () =>
				(
					await env.docker([
						"ps",
						"-aq",
						"--no-trunc",
						"--filter",
						`label=homelab-paas.update-attempt=${attemptId}`,
					])
				).trim();
			const candidate =
				scenario === "replacement health deadline"
					? await waitFor("replacement running with Docker health starting", async () => {
							const id = await candidateIds();
							if (!id) return false;
							const candidate = await inspect(id);
							return (
								candidate.State.Running && candidate.State.Health?.Status === "starting" && candidate
							);
						})
					: undefined;

			const terminal = await waitFor(
				"persisted terminal update status",
				async () => {
					const attempt = await store.readLatest();
					return (
						attempt
						&& ["failed", "rolled-back", "rollback-failed", "succeeded"].includes(attempt.phase)
						&& attempt
					);
				},
				85_000,
			);
			expect(terminal).toMatchObject({
				attemptId,
				image,
				phase,
				failureCode,
			} satisfies Partial<UiPaasUpdateAttempt>);
			const helperName = `paas-${env.cluster}-control-plane-updater`;
			await waitFor(
				"updater auto-removal",
				async () => (await env.docker(["ps", "-aq", "--filter", `name=^/${helperName}$`])).trim() === "",
			);
			expect(await candidateIds()).toBe("");
			expect(await readFile(fixture.bootstrapPath)).toBe(bootstrap);
			expect(await containerId("envoy")).toBe(envoy);
			expect(await workloads()).toEqual(originalWorkloads);

			const restored = await inspect(await containerId("paas"));
			expect(restored).toMatchObject({
				Id: prior.Id,
				Image: prior.Image,
				State: { Running: true, Health: { Status: phase === "rollback-failed" ? "unhealthy" : "healthy" } },
			});
			expect(mounts(restored)).toEqual(mounts(prior));
			expect(networks(restored)).toEqual(networks(prior));
			expect((await env.docker(["exec", restored.Id, "cat", tokenPath])) === token).toBe(true);
			if (phase === "failed") expect(restored.State.StartedAt).toBe(prior.State.StartedAt);
			else expect(Date.parse(restored.State.StartedAt)).toBeGreaterThan(Date.parse(prior.State.StartedAt));

			const recovery = await store.readRecovery(attemptId);
			if (phase === "rollback-failed") {
				expect(recovery).toMatchObject({ priorContainerId: prior.Id, priorImageId: prior.Image });
				expect(Buffer.from(recovery!.bootstrapBytes).toString("utf8")).toBe(bootstrap);
				expect((await env.request(endpoint, cookie)).status).not.toBe(200);
			} else {
				expect(recovery).toBeUndefined();
				const status = await env.request(endpoint, cookie);
				expect(status.status).toBe(200);
				expect(status.headers.get("cache-control")).toBe("no-store");
				expect(await status.json()).toEqual(terminal);
			}
			if (page) {
				await expectBrowserOutcome(
					page,
					attemptId,
					"v1.0.0",
					"Automatic rollback restored the previous control plane.",
				);
				await expect(page.getByText(/missed its 60-second Docker health deadline/)).toBeVisible();
				expect(await store.readHistory()).toMatchObject({ latest: { attemptId, phase } });
			}

			if (candidate || cannotStart) {
				const events = (
					await env.docker([
						"events",
						"--since",
						terminal.startedAt,
						"--until",
						new Date().toISOString(),
						"--filter",
						"type=container",
						"--filter",
						`label=homelab-paas.update-attempt=${attemptId}`,
						"--format",
						"{{json .}}",
					])
				)
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line): ContainerEvent => JSON.parse(line));
				if (candidate) {
					expect(candidate.Image).toBe(fixture.replacementImageId);
					const candidateEvents = events.filter(({ Actor }) => Actor.ID === candidate.Id);
					expect(candidateEvents.some(({ Action }) => Action === "health_status: unhealthy")).toBe(false);
					const kill = candidateEvents.find(({ Action }) => Action === "kill");
					expect(kill).toBeDefined();
					const elapsed = kill!.timeNano / 1_000_000 - Date.parse(candidate.State.StartedAt);
					expect(elapsed).toBeGreaterThanOrEqual(60_000);
					expect(elapsed).toBeLessThan(63_000);
				} else {
					const created = events.find(({ Action }) => Action === "create");
					expect(created).toBeDefined();
					expect(events.some(({ Action }) => Action === "start")).toBe(false);
					const elapsed = Date.parse(restored.State.StartedAt) - created!.timeNano / 1_000_000;
					expect(elapsed).toBeGreaterThanOrEqual(0);
					expect(elapsed).toBeLessThan(5_000);
				}
			}
		} finally {
			try {
				await browser?.close();
				await captureDiagnostics(env);
				await info.attach("cluster", { body: env.directory, contentType: "text/plain" });
			} finally {
				await env.close();
			}
		}
	});
}
