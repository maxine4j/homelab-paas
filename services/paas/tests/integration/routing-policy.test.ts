import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "vitest";

import { AuthService } from "../../src/ingress/auth/auth-service.ts";
import { JwtClient } from "../../src/ingress/auth/jwt-client.ts";
import { GitHubOauth2Provider } from "../../src/ingress/auth/oauth-provider/github.ts";
import { routeBinding } from "../../src/reconciler/networking/route-binding.ts";
import * as files from "../../src/util/file.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { MockDocker } from "../mocks/docker.ts";
import { MockEnvoy } from "../mocks/envoy.ts";
import { artifactDirectory, TestGit } from "../util/git.ts";
import { inProcessPaas } from "../util/in-process-paas.ts";

test.each(["http", "https"])(
	"tailnet selection withdraws the primary across Envoy failure and restart over %s",
	async (protocol) => {
		const directory = await artifactDirectory("tailnet-withdrawal");
		const git = new TestGit(directory);
		await git.init();
		await files.mkdir(`${git.work}/bundle`);
		const sockets = await files.mkdtemp(join(tmpdir(), "paas-tailnet-"));
		const dockerSocket = join(sockets, "docker.sock");
		const envoySocket = join(sockets, "envoy.sock");
		const state = `${directory}/state`;
		const docker = new MockDocker("tailnet-withdrawal", []);
		const envoy = new MockEnvoy(state, []);
		await docker.server.listen(dockerSocket);
		await envoy.server.listen(envoySocket);
		const secure = protocol === "https";
		const config = testConfig({
			metadata: { clusterId: "tailnet-withdrawal" },
			...(secure
				? {}
				: { auth: undefined, tls: undefined, ingress: { baseDomain: "example.test", httpPort: 80 } }),
			services: { demo: { remote: git.remote, descriptorPath: "demo.yaml" } },
		});
		const commit = (network: "internet" | "tailscale") =>
			git.commit({
				"demo.yaml": JSON.stringify({
					version: 1,
					metadata: { serviceId: "demo" },
					resources: {
						app: {
							type: "web",
							image: "app:local",
							ingress: { port: 8080, network: secure ? "internet" : network, auth: false },
							primary: !secure,
						},
						site: {
							type: "static",
							path: "bundle",
							ingress: { network: secure ? network : "internet", auth: secure },
							primary: secure,
						},
					},
				}),
				"bundle/index.html": "persistent bundle",
			});
		let now = Date.now();
		const start = () =>
			inProcessPaas(
				config,
				state,
				dockerSocket,
				envoySocket,
				() => now,
				async () => {},
			);
		const containers = () => [...docker.containers.values()].map((container) => container.Id);
		const hostname = secure ? "site.demo" : "app.demo";
		const retained = secure ? "app.demo" : "site.demo";
		try {
			await commit("internet");
			const paas = await start();
			await paas.reconciler.reconcile();
			const routes = await paas.endpoints.getAll();
			const binding = routeBinding(hostname, routes[hostname]!);
			const auth = new AuthService(
				new GitHubOauth2Provider(config, fetch),
				new JwtClient(config, () => now),
				config,
				() => "nonce",
				paas.endpoints,
			);
			if (secure) expect(await auth.authorize("demo", undefined, binding)).toBe("login");
			const ids = containers();

			// A previous failure has a live backoff. Discovery must still persist the withdrawal immediately.
			await git.commit({ "demo.yaml": "invalid: true" });
			await paas.refresh.refreshOne("demo");
			const checkpoint = await paas.checkpoints.read("demo");
			expect(checkpoint?.retryAt).toBeGreaterThan(now);
			const routeFile = `${state}/rds-${secure ? "https" : "services"}.yaml`;
			const oldRoutes = await files.readFile(routeFile);
			envoy.reject = true;
			const revision = await commit("tailscale");
			await paas.refresh.refreshOne("demo");
			expect(await paas.checkpoints.read("demo")).toMatchObject({ desiredRevision: revision, phase: "failed" });
			expect(await paas.endpoints.getAll()).toEqual({ [retained]: routes[retained] });
			expect(await files.readFile(routeFile)).toBe(oldRoutes);
			if (secure) {
				expect(await auth.authorize("demo", undefined, binding)).toBe("missing");
				expect(await auth.authorize(hostname, undefined, binding)).toBe("missing");
				expect(await auth.authorize(retained, undefined, routeBinding(retained, routes[retained]!))).toBe(
					"allowed",
				);
			}
			expect(containers()).toEqual(ids);

			envoy.reject = false;
			now = (await paas.checkpoints.read("demo"))!.retryAt!;
			paas.scheduler.invalidate("demo");
			await paas.scheduler.settle();
			const withdrawn = await files.readFile(routeFile);
			expect(withdrawn).not.toContain(`${hostname}.example.test`);
			expect(withdrawn).toContain(`${retained}.example.test`);
			await paas.stop();

			const restarted = await start();
			await restarted.audit.run();
			expect(await restarted.endpoints.getAll()).toEqual({
				[retained]: routes[retained],
				...(secure ? { [hostname]: { ...routes[hostname], network: "tailscale" } } : {}),
			});
			expect(await files.readFile(routeFile)).toBe(withdrawn);
			await restarted.management.run();
			const snapshot = await restarted.cache.getService("demo");
			expect(snapshot.primaryUrl).toBeUndefined();
			expect(snapshot.resources.find(({ primaryUrl }) => primaryUrl)).toBeUndefined();
			expect(containers()).toEqual(ids);

			now = (await restarted.checkpoints.read("demo"))!.retryAt!;
			const restored = await commit("internet");
			await restarted.refresh.refreshOne("demo");
			restarted.scheduler.invalidate("demo");
			await restarted.scheduler.settle();
			expect(await restarted.checkpoints.read("demo")).toMatchObject({
				activeRevision: restored,
				phase: "ready",
			});
			expect(await restarted.endpoints.getAll()).toEqual(routes);
			expect(containers()).toEqual(ids);
		} finally {
			await docker.server.close();
			await envoy.server.close();
			await files.rm(sockets, { recursive: true, force: true });
		}
	},
);

test.each(["web", "static", "mixed", "mixed-reversed"])(
	"UI links and persisted endpoints share effective primary policy: %s",
	async (mode) => {
		const directory = await artifactDirectory("routing-policy");
		const git = new TestGit(directory);
		await git.init();
		await files.mkdir(`${git.work}/bundle`);
		const journal: string[] = [];
		// Unix sockets have a short platform path limit, independent of checkout depth.
		const socketDirectory = await files.mkdtemp(join(tmpdir(), "paas-route-"));
		const socketPath = join(socketDirectory, "docker.sock");
		const docker = new MockDocker("routing-policy", journal);
		const envoy = new MockEnvoy(`${directory}/state`, []);
		await docker.server.listen(socketPath);
		await envoy.server.listen(`${directory}/envoy.sock`);
		const config = testConfig({
			metadata: { clusterId: "routing-policy" },
			services: { demo: { remote: git.remote, descriptorPath: "demo.yaml" } },
		});
		const mixed = mode.startsWith("mixed");
		const descriptor = (primary: string) => {
			const entries = [
				[
					"app",
					{
						type: "web",
						image: "app:local",
						ingress: { network: "internet", auth: false, port: 8080 },
						primary: mixed && primary === "app",
					},
				],
				["site", { type: "static", path: "bundle", primary: mixed && primary === "site" }],
			].filter(([id]) => mixed || id === (mode === "web" ? "app" : "site"));
			return JSON.stringify({
				version: 1,
				metadata: { serviceId: "demo" },
				resources: Object.fromEntries(mode.endsWith("reversed") ? entries.reverse() : entries),
			});
		};
		try {
			await git.commit({ "demo.yaml": descriptor("app"), "bundle/index.html": "unchanged bundle" });
			const paas = await inProcessPaas(
				config,
				`${directory}/state`,
				socketPath,
				`${directory}/envoy.sock`,
				Date.now,
				async () => {},
			);
			await paas.reconciler.reconcile();
			const workloadIds = () =>
				[...docker.containers.values()]
					.filter((container) => container.Config.Labels["homelab-paas.service"] === "demo")
					.map((container) => container.Id);
			const ids = workloadIds();
			const inode =
				mode === "web" ? undefined : (await files.lstat(`${directory}/state/demo/static/site/index.html`)).ino;
			for (const [index, primary] of (mixed
				? ["app", "site", "app"]
				: [mode === "web" ? "app" : "site"]
			).entries()) {
				if (index > 0) {
					await git.commit({ "demo.yaml": descriptor(primary) });
					await paas.refresh.refreshAll();
				}
				expect(await paas.checkpoints.read("demo")).toMatchObject({ phase: "ready" });
				await paas.management.run();
				const snapshot = await paas.cache.getService("demo");
				expect(snapshot.primaryUrl).toBe("https://demo.example.test");
				for (const resource of snapshot.resources) {
					expect(resource.url).toBe(`https://${resource.resourceId}.demo.example.test`);
					expect(resource.primaryUrl).toBe(
						resource.resourceId === primary ? "https://demo.example.test" : undefined,
					);
				}
				expect(await paas.endpoints.getAll()).toEqual({
					...(mode === "static"
						? {}
						: {
								"app.demo": {
									address: "127.0.0.1",
									port: 8080,
									network: "internet",
									auth: false,
									primary: primary === "app",
								},
							}),
					...(mode === "web"
						? {}
						: {
								"site.demo": {
									address: "127.0.0.1",
									port: 8081,
									static: true,
									network: "internet",
									auth: true,
									primary: primary === "site",
								},
							}),
				});
				expect(workloadIds()).toEqual(ids);
				if (inode !== undefined)
					expect((await files.lstat(`${directory}/state/demo/static/site/index.html`)).ino).toBe(inode);
			}
			if (mode === "static") {
				expect(ids).toEqual([]);
				expect(journal.some((entry) => entry === "POST /networks/create")).toBe(false);
			}
			await paas.stop();
		} finally {
			await Promise.all([docker.server.close(), envoy.server.close()]);
			await files.rm(socketDirectory, { recursive: true, force: true });
		}
	},
);
