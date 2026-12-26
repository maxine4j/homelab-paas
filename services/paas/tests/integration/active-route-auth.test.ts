import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Koa from "koa";
import { expect, test } from "vitest";
import { WebSocketServer } from "ws";

import { EnvoyClient } from "../../src/envoy/envoy-client.ts";
import { EnvoyService } from "../../src/envoy/envoy-service.ts";
import { NodeEnvoyTransport } from "../../src/envoy/envoy-transport.ts";
import { createAuthRouter } from "../../src/ingress/auth/auth-router.ts";
import { AuthService } from "../../src/ingress/auth/auth-service.ts";
import { JwtClient } from "../../src/ingress/auth/jwt-client.ts";
import { EndpointsStore } from "../../src/reconciler/networking/endpoints-store.ts";
import { NetworkingService } from "../../src/reconciler/networking/networking-service.ts";
import { InternalStorage } from "../../src/store/internal-storage.ts";
import { ServiceStorage } from "../../src/store/service-storage.ts";
import * as files from "../../src/util/file.ts";
import { sleep } from "../../src/util/sleep.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { ingressPorts } from "../util/ports.ts";
import { createTls, seedTls } from "../util/tls.ts";

const envoyBinary = process.env["PAAS_TEST_ENVOY_BINARY"];

test.skipIf(!envoyBinary)("active LDS binds HTTP and WebSocket authorization across failures and restart", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-route-auth-"));
	const directory = join(root, "_paas/envoy");
	const [httpPort, httpsPort] = await ingressPorts();
	const config = testConfig({
		ingress: { baseDomain: "example.test", httpPort, httpsPort },
		services: { demo: { remote: "local", descriptorPath: "demo.yaml" } },
	});
	const sockets = new WebSocketServer({ noServer: true });
	const upstream = createServer((req, res) => {
		if (req.headers["x-paas-route-binding"]) res.statusCode = 500;
		res.setHeader("x-backend", req.socket.localPort === privatePort ? "private" : "public");
		res.end();
	});
	const publicUpstream = createServer();
	publicUpstream.on("request", (req, res) => upstream.emit("request", req, res));
	for (const server of [upstream, publicUpstream]) {
		server.on("upgrade", (req, socket, head) => {
			sockets.handleUpgrade(req, socket, head, (websocket) => websocket.close());
		});
		server.listen(0, "127.0.0.1");
	}
	await Promise.all([once(upstream, "listening"), once(publicUpstream, "listening")]);
	const portOf = (server: typeof upstream) => {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing workload port");
		return address.port;
	};
	const privatePort = portOf(upstream);
	sockets.on("headers", (headers, req) => {
		headers.push(`x-backend: ${req.socket.localPort === privatePort ? "private" : "public"}`);
		if (req.headers["x-paas-route-binding"]) headers.push("x-leaked-binding: yes");
	});
	await new InternalStorage(root, files).initialize();
	const tls = await createTls(join(root, "tls"), "example.test", ["demo"]);
	await seedTls(directory, tls);
	const bootstrap = join(directory, "envoy.yaml");
	const relocate = (content: string) => content.replaceAll("/var/homelab-paas", root);
	await files.writeFile(bootstrap, relocate((await files.readFile(bootstrap))!));
	const transport = new NodeEnvoyTransport(
		{
			directory,
			adminSocketPath: join(root, "_paas/envoy-admin/admin.sock"),
			timeoutMs: 1000,
			maxResponseBytes: 1024 * 1024,
		},
		sleep,
	);
	const endpoints = () => {
		const store = new ServiceStorage(root, files);
		return new EndpointsStore(store, () => store.listServices());
	};
	let hold: { reached: () => void; resume: Promise<boolean> } | undefined;
	const networking = () =>
		new NetworkingService(
			endpoints(),
			new EnvoyService(
				new EnvoyClient(
					{
						createDiscoveryFile: (name, content) => transport.createDiscoveryFile(name, content),
						readConfigDump: () => transport.readConfigDump(),
						writeDiscoveryFile: async (name, content) => {
							if (name === "lds.yaml" && hold) {
								hold.reached();
								if (!(await hold.resume)) throw new Error("Injected LDS publication failure");
							}
							await transport.writeDiscoveryFile(name, relocate(content));
						},
					},
					sleep,
					{ attempts: 100, intervalMs: 50 },
				),
				config,
			),
		);
	let network = networking();
	await new EnvoyService(new EnvoyClient(transport, sleep, { attempts: 1, intervalMs: 0 }), config).bootstrap();
	const envoy = spawn(envoyBinary!, ["-c", bootstrap, "--disable-hot-restart", "--concurrency", "1", "-l", "error"], {
		stdio: ["ignore", "ignore", "inherit"],
	});
	const exited = once(envoy, "exit");
	const startAuth = async () => {
		const auth = new AuthService(
			{
				getLoginUrl: () => {
					throw new Error("Unexpected OAuth call");
				},
				fetchAccessToken: async () => {
					throw new Error("Unexpected OAuth call");
				},
				fetchUserDetails: async () => {
					throw new Error("Unexpected OAuth call");
				},
			},
			new JwtClient(config, Date.now),
			config,
			() => "nonce",
			endpoints(),
		);
		const server = new Koa()
			.use(createAuthRouter(auth, config).routes())
			.listen(join(root, "_paas/static-ingress/auth.sock"));
		await once(server, "listening");
		return server;
	};
	let auth = await startAuth();
	const check = (upgrade: boolean, forged = "", host = "demo.example.test") =>
		new Promise<{
			status: number | undefined;
			backend: string | string[] | undefined;
		}>((resolve, reject) => {
			const req = request(
				{
					hostname: "127.0.0.1",
					port: httpsPort,
					path: "/",
					servername: host,
					ca: tls.ca,
					headers: {
						host: `${host}:${httpsPort}`,
						"x-paas-route-binding": forged,
						...(upgrade
							? {
									connection: "Upgrade",
									upgrade: "websocket",
									"sec-websocket-version": "13",
									"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
								}
							: {}),
					},
				},
				(res) => {
					res.resume();
					resolve({ status: res.statusCode, backend: res.headers["x-backend"] });
				},
			);
			req.on("upgrade", (res, socket) => {
				socket.destroy();
				if (res.headers["x-leaked-binding"]) reject(new Error("Route binding reached workload"));
				resolve({ status: res.statusCode, backend: res.headers["x-backend"] });
			});
			req.setTimeout(3000, () => req.destroy(new Error("Ingress request timed out")));
			req.on("error", reject).end();
		});
	const privateEndpoint = { address: "127.0.0.1", port: privatePort, public: false };
	const publicEndpoint = { address: "127.0.0.1", port: portOf(publicUpstream), public: true };
	const close = (server: typeof upstream) => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	};
	try {
		await network.routeTo("private.demo", { ...privateEndpoint, primary: true });
		await network.routeTo("public.demo", publicEndpoint);
		for (const upgrade of [false, true]) expect((await check(upgrade, "public.demo;v1-public")).status).toBe(302);
		for (const toPublic of [true, false]) {
			const reached = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<boolean>();
			hold = { reached: reached.resolve, resume: resume.promise };
			const update = toPublic
				? network.routeTo("public.demo", { ...publicEndpoint, primary: true })
				: network.routeTo("private.demo", { ...privateEndpoint, primary: true });
			const outcome = toPublic
				? expect(update).rejects.toThrow("Cannot update")
				: expect(update).resolves.toBeUndefined();
			try {
				await Promise.race([reached.promise, update]);
				for (const upgrade of [false, true]) {
					expect(await check(upgrade, "public.demo;v1-public")).toEqual({ status: 403, backend: undefined });
					expect(await check(upgrade, "private.demo;v1-private", "public.demo.example.test")).toEqual({
						status: upgrade ? 101 : 200,
						backend: "public",
					});
				}
			} finally {
				hold = undefined;
				resume.resolve(!toPublic);
				await outcome;
			}
			if (toPublic) {
				expect((await check(false)).status).toBe(403);
				await close(auth);
				auth = await startAuth();
				expect((await check(true)).status).toBe(403);
				network = networking();
				await network.verifyRoutes();
			}
			for (const upgrade of [false, true]) {
				expect(await check(upgrade)).toEqual(
					toPublic ? { status: upgrade ? 101 : 200, backend: "public" } : { status: 302, backend: undefined },
				);
			}
		}
	} finally {
		envoy.kill();
		await exited;
		await Promise.all([close(auth), close(upstream), close(publicUpstream)]);
		sockets.close();
		await files.rm(root, { recursive: true, force: true });
	}
});
