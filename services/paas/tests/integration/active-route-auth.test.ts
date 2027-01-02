import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { Agent, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Koa from "koa";
import { expect, test } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import { EnvoyClient } from "../../src/envoy/envoy-client.ts";
import { EnvoyService } from "../../src/envoy/envoy-service.ts";
import { NodeEnvoyTransport } from "../../src/envoy/envoy-transport.ts";
import { AuthService } from "../../src/ingress/auth/auth-service.ts";
import { createAuthorizationRouter } from "../../src/ingress/auth/authorization-router.ts";
import { authHostname } from "../../src/ingress/ingress-hostnames.ts";
import { InternetIngressProxy } from "../../src/ingress/internet-ingress-proxy.ts";
import { validIngressReturn } from "../../src/ingress/platform-ingress.ts";
import { EndpointsStore } from "../../src/reconciler/networking/endpoints-store.ts";
import { NetworkingService } from "../../src/reconciler/networking/networking-service.ts";
import { workloadHostId } from "../../src/reconciler/networking/route-binding.ts";
import { createStaticRouter } from "../../src/static/static-router.ts";
import { StaticService } from "../../src/static/static-service.ts";
import { StaticStore } from "../../src/static/static-store.ts";
import { InternalStorage } from "../../src/store/internal-storage.ts";
import { dataDirectory, runtimeDirectory } from "../../src/store/platform-paths.ts";
import { ServiceStorage } from "../../src/store/service-storage.ts";
import * as files from "../../src/util/file.ts";
import { sleep } from "../../src/util/sleep.ts";
import { testConfig } from "../../src/util/test/config.ts";
import { administrator } from "../util/administrator.ts";
import { ingressPorts } from "../util/ports.ts";
import { createTls, seedTls } from "../util/tls.ts";

const envoyBinary = process.env["PAAS_TEST_ENVOY_BINARY"];

test.skipIf(!envoyBinary)("active routes isolate HTTP and WebSocket cutover across failures and restart", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "paas-route-auth-"));
	const directory = join(root, "platform/envoy");
	const runtime = join(root, "run");
	const baseDomain = "example.test";
	const [httpPort, httpsPort] = await ingressPorts();
	const config = testConfig({
		ingress: { baseDomain },
		services: {
			demo: { remote: "local", descriptorPath: "demo.yaml" },
			other: { remote: "local", descriptorPath: "other.yaml" },
		},
	});
	const sockets = new WebSocketServer({ noServer: true });
	const upstream = createServer((req, res) => {
		if (req.headers["x-paas-route-binding"]) res.statusCode = 500;
		res.setHeader("x-backend", req.socket.localPort === privatePort ? "private" : "public");
		if (req.url === "/stream") {
			res.write("ready");
			return;
		}
		res.setHeader("x-app-authorization", req.headers.authorization ?? "");
		res.setHeader("x-app-cookie", req.headers.cookie ?? "");
		res.setHeader("x-app-user", req.headers["x-webauth-user"] ?? "");
		res.end();
	});
	const publicUpstream = createServer();
	publicUpstream.on("request", (req, res) => upstream.emit("request", req, res));
	for (const server of [upstream, publicUpstream]) {
		server.on("upgrade", (req, socket, head) => {
			sockets.handleUpgrade(req, socket, head, (websocket) => {
				if (req.url !== "/hold") websocket.close();
			});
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
	await new InternalStorage(files, root, runtime, join(root, "etc")).initialize();
	const tls = await createTls(join(root, "fixture-tls"), baseDomain);
	await seedTls(join(root, "platform/tls/ingress"), tls);
	const bootstrap = join(directory, "envoy.yaml");
	const relocate = (content: string) =>
		content
			.replaceAll(dataDirectory, root)
			.replaceAll(runtimeDirectory, runtime)
			.replace(
				/port_value: (80|443)\b/g,
				(_match, port: string) => `port_value: ${port === "80" ? httpPort : httpsPort}`,
			);
	const internetProxy = new InternetIngressProxy(join(runtime, "static-ingress"));
	await files.writeFile(bootstrap, relocate((await files.readFile(bootstrap))!));
	const transport = new NodeEnvoyTransport(
		{
			directory,
			adminSocketPath: join(runtime, "envoy-admin/admin.sock"),
			timeoutMs: 1000,
			maxResponseBytes: 1024 * 1024,
		},
		sleep,
	);
	const endpoints = () => {
		const store = new ServiceStorage(join(root, "services"), files);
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
							if (name === "rds-https.yaml" && hold) {
								hold.reached();
								if (!(await hold.resume)) throw new Error("Injected RDS publication failure");
							}
							await transport.writeDiscoveryFile(name, relocate(content));
						},
					},
					sleep,
					{ attempts: 100, intervalMs: 50 },
				),
				config,
				internetProxy,
			),
		);
	let network = networking();
	await new EnvoyService(new EnvoyClient(transport, sleep, { attempts: 1, intervalMs: 0 }), config).bootstrap();
	const envoy = spawn(
		envoyBinary!,
		["-c", bootstrap, "--disable-hot-restart", "--concurrency", "1", "--drain-time-s", "1", "-l", "error"],
		{
			stdio: ["ignore", "ignore", "inherit"],
		},
	);
	const exited = once(envoy, "exit");
	const { auth: authStore } = await administrator(join(root, "platform"));
	const sessions = new AuthService(authStore);
	const tailnetEndpoints = {
		getBoundEndpoint: (hostId: string, binding: string) => network.getBoundTailnetEndpoint(hostId, binding),
	};
	const startAuth = async (listenerNetwork: "internet" | "tailscale" = "internet") => {
		const server = new Koa()
			.use(
				createAuthorizationRouter({
					network: listenerNetwork,
					endpoints: listenerNetwork === "tailscale" ? tailnetEndpoints : endpoints(),
					sessions,
					workloadId: (host) => workloadHostId(host, baseDomain, listenerNetwork),
					authOrigin: () => `https://${authHostname(baseDomain, listenerNetwork)}`,
					validReturn: (value) =>
						validIngressReturn(value, config, listenerNetwork, network.getLoginRoutes()),
				}).routes(),
			)
			.listen(join(runtime, "static-ingress", listenerNetwork === "internet" ? "auth.sock" : "tail-auth.sock"));
		await once(server, "listening");
		return server;
	};
	let auth = await startAuth();
	const tailAuth = await startAuth("tailscale");
	const bundles = new StaticStore(join(root, "services"), files);
	await bundles.publish(
		{ serviceId: "demo", resourceId: "site", path: "dist", revision: "fixture" },
		{
			contentId: "a".repeat(64),
			files: [{ path: "index.html", content: Buffer.from("tailnet static bundle") }],
		},
	);
	const tailStaticPath = join(runtime, "static-ingress/tail-static.sock");
	const tailStatic = new Koa()
		.use(createStaticRouter(new StaticService(config, tailnetEndpoints, bundles, "tailscale")))
		.listen(tailStaticPath);
	await once(tailStatic, "listening");
	const client = new Agent({ keepAlive: true });
	const gateway = "127.0.0.2";
	const checkRedirect = (address: string, port: number, host: string) =>
		new Promise<{ status: number | undefined; location: string | undefined }>((resolve, reject) => {
			const req = httpRequest({ host: address, port, path: "/path?q=1", headers: { host } }, (response) => {
				response.resume();
				resolve({ status: response.statusCode, location: response.headers.location });
			});
			req.setTimeout(3000, () => req.destroy(new Error("Ingress redirect timed out")));
			req.once("error", reject).end();
		});
	const open = (host: string, path: string, tailnet = false, headers: Record<string, string> = {}, reuse = true) =>
		new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
			const req = request(
				{
					hostname: tailnet ? gateway : "127.0.0.1",
					port: tailnet ? 18443 : httpsPort,
					servername: host,
					ca: tls.ca,
					agent: reuse ? client : false,
					path,
					headers: { host, ...headers },
				},
				(response) => {
					req.setTimeout(0);
					resolve(response);
				},
			);
			req.setTimeout(3000, () => req.destroy(new Error("Ingress response timed out")));
			req.once("error", reject).end();
		});
	const check = (upgrade: boolean, forged = "", host = "demo.public.example.test") =>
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
						host,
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
	const privateEndpoint = {
		address: "127.0.0.1",
		port: privatePort,
		network: "internet" as const,
		auth: true,
		primary: false,
	};
	const publicEndpoint = {
		address: "127.0.0.1",
		port: portOf(publicUpstream),
		network: "internet" as const,
		auth: false,
		primary: false,
	};
	const close = (server: typeof upstream) => {
		server.closeAllConnections();
		return new Promise<void>((resolve) => server.close(() => resolve()));
	};
	try {
		await network.routeTo("private.demo", { ...privateEndpoint, primary: true });
		await network.routeTo("public.demo", publicEndpoint);
		await network.routeTo("web.other", publicEndpoint);
		for (const upgrade of [false, true])
			expect((await check(upgrade, "public.demo;v2-internet-anonymous-web")).status).toBe(302);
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
					expect(await check(upgrade, "public.demo;v2-internet-anonymous-web")).toEqual({
						status: 403,
						backend: undefined,
					});
					expect(
						await check(
							upgrade,
							"private.demo;v2-internet-session-web",
							"public--demo.public.example.test",
						),
					).toEqual({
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
		await network.setGatewayAddress(gateway, async () => {
			const probe = (path: string) =>
				new Promise<number | undefined>((resolve, reject) => {
					request(
						{
							hostname: gateway,
							port: 18443,
							path,
							rejectUnauthorized: false,
							headers: { host: "envoy-target:18443" },
						},
						(response) => {
							response.resume();
							resolve(response.statusCode);
						},
					)
						.on("error", reject)
						.end();
				});
			expect(await probe("/other")).toBe(404);
			return (await probe("/_paas/tailscale-ready")) === 204;
		});
		expect(network.isGatewayReady()).toBe(true);
		const credentials = await open("public--demo.public.example.test", "/", false, {
			authorization: "Bearer application-token",
			cookie: "app=keep; __Secure-paas_public=ignored; __Host-paas_management=ignored; __Host-paas_passkey=ignored",
			"x-webauth-user": "spoofed",
		});
		expect(credentials.headers).toMatchObject({
			"x-app-authorization": "Bearer application-token",
			"x-app-cookie": "app=keep",
			"x-app-user": "",
		});
		const keptSocket = credentials.socket;
		credentials.resume();
		await once(credentials, "end");

		const stream = await open("public--demo.public.example.test", "/stream", false, {}, false);
		expect(stream.statusCode).toBe(200);
		const streamClosed = new Promise<void>((resolve) => stream.once("close", resolve));
		const websocketOptions = {
			servername: "public--demo.public.example.test",
			ca: tls.ca,
			headers: { host: "public--demo.public.example.test" },
		};
		const ws = new WebSocket(`wss://127.0.0.1:${httpsPort}/hold`, websocketOptions);
		await once(ws, "open");
		const wsClosed = once(ws, "close");
		const token = authStore.authenticateCredential("credential", 0, 1, "public")!.token;
		const internal = authStore.authenticateCredential("credential", 1, 2, "internal")!.token;
		const aliasWebsocketOptions = {
			...websocketOptions,
			servername: "demo.public.example.test",
			headers: { host: "demo.public.example.test", cookie: `__Secure-paas_public=${token}` },
		};
		const aliasWs = new WebSocket(`wss://127.0.0.1:${httpsPort}/hold`, aliasWebsocketOptions);
		await once(aliasWs, "open");
		const aliasClosed = once(aliasWs, "close");
		const other = await open("web--other.public.example.test", "/stream", false, {}, false);
		expect(other.statusCode).toBe(200);
		const otherWebsocketOptions = {
			...websocketOptions,
			servername: "web--other.public.example.test",
			headers: { host: "web--other.public.example.test" },
		};
		const otherWs = new WebSocket(`wss://127.0.0.1:${httpsPort}/hold`, otherWebsocketOptions);
		await once(otherWs, "open");
		const lds = await files.readFile(join(directory, "lds.yaml"));
		const reached = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<boolean>();
		hold = { reached: reached.resolve, resume: resume.promise };
		const cutover = network.prepareIngress("demo", ["public"], true);
		const failed = expect(cutover).rejects.toThrow("Ingress cutover is pending");
		try {
			await reached.promise;
			for (const host of ["public--demo.public.example.test", "demo.public.example.test"]) {
				const stale = await open(host, "/", false, {
					"x-paas-route-binding": "public.demo;v2-tailscale-anonymous-web",
				});
				expect(stale.statusCode).toBe(403);
				if (host === "public--demo.public.example.test") expect(stale.socket).toBe(keptSocket);
				stale.resume();
			}
			await Promise.all([streamClosed, wsClosed, aliasClosed]);
			expect(other.destroyed).toBe(false);
			const pong = once(otherWs, "pong");
			otherWs.ping();
			await pong;
		} finally {
			hold = undefined;
			resume.resolve(false);
			await failed;
		}
		await close(auth);
		auth = await startAuth();
		network = networking();
		await network.verifyRoutes();
		await Promise.all([streamClosed, wsClosed]);
		await network.setGatewayAddress(gateway, async () => true);
		await network.routeTo("public.demo", { ...publicEndpoint, network: "tailscale", primary: true });
		expect(await files.readFile(join(directory, "lds.yaml"))).toBe(lds);
		expect(other.destroyed).toBe(false);
		expect(otherWs.readyState).toBe(WebSocket.OPEN);
		other.destroy();
		otherWs.terminate();
		for (const host of ["demo.public.example.test", "public--demo.public.example.test"]) {
			const internet = await open(host, "/");
			const tailnet = await open(host.replace(".public.", ".internal."), "/", true);
			expect([internet.statusCode, tailnet.statusCode]).toEqual([404, 200]);
			internet.resume();
			tailnet.resume();
			expect((await check(true, "", host)).status).toBe(404);
			expect(await checkRedirect("127.0.0.1", httpPort, host)).toEqual({ status: 404, location: undefined });
			expect(await checkRedirect(gateway, 18080, `${host.replace(".public.", ".internal.")}:80`)).toEqual({
				status: 301,
				location: `https://${host.replace(".public.", ".internal.")}/path?q=1`,
			});
		}
		expect(await checkRedirect("127.0.0.1", httpPort, "private--demo.public.example.test")).toEqual({
			status: 301,
			location: `https://private--demo.public.example.test/path?q=1`,
		});
		expect((await check(false, "", "private--demo.public.example.test")).status).toBe(302);
		const verified = await open("private--demo.public.example.test", "/", false, {
			cookie: `__Secure-paas_public=${token}; app=keep`,
			"x-webauth-user": "spoofed",
		});
		expect(verified.statusCode).toBe(200);
		expect(verified.headers).toMatchObject({ "x-app-cookie": "app=keep", "x-app-user": "Alice" });
		verified.resume();

		await network.routeTo("public.demo", { ...publicEndpoint, network: "tailscale", primary: true, auth: true });
		client.destroy();
		const tailLogin = await open("demo.internal.example.test", "/", true, {
			cookie: `__Secure-paas_internal=${token}`,
		});
		expect(tailLogin.statusCode).toBe(302);
		expect(new URL(tailLogin.headers.location!).searchParams.get("redirect_uri")).toBe(
			"https://demo.internal.example.test/",
		);
		tailLogin.resume();
		const tailVerified = await open("demo.internal.example.test", "/", true, {
			cookie: `__Secure-paas_internal=${internal}`,
		});
		expect(tailVerified.statusCode).toBe(200);
		expect(tailVerified.headers["x-app-user"]).toBe("Alice");
		tailVerified.resume();

		await network.routeTo("site.demo", { ...publicEndpoint, network: "tailscale", static: true });
		const staticResponse = await open("site--demo.internal.example.test", "/", true);
		expect(staticResponse.statusCode).toBe(200);
		const content: Buffer[] = [];
		for await (const chunk of staticResponse) content.push(Buffer.from(chunk));
		expect(Buffer.concat(content).toString()).toBe("tailnet static bundle");
		const wrongStatic = await open("site--demo.internal.example.test", "/");
		expect(wrongStatic.statusCode).toBe(404);
		wrongStatic.resume();
		const wrongBinding = await new Promise<number | undefined>((resolve, reject) => {
			httpRequest(
				{
					socketPath: tailStaticPath,
					path: "/",
					headers: {
						host: "site--demo.internal.example.test",
						"x-paas-route-binding": "site.demo;v2-internet-anonymous-static",
					},
				},
				(response) => {
					response.resume();
					resolve(response.statusCode);
				},
			)
				.on("error", reject)
				.end();
		});
		expect(wrongBinding).toBe(404);

		await network.prepareIngress("demo", ["site"], false);
		await network.routeTo("public.demo", { ...publicEndpoint, primary: true });
		for (const host of ["demo.public.example.test", "public--demo.public.example.test"]) {
			const cachedTailnet = await open(host.replace(".public.", ".internal."), "/", true);
			const currentInternet = await open(host, "/");
			expect([403, 404]).toContain(cachedTailnet.statusCode);
			expect(currentInternet.statusCode).toBe(200);
			cachedTailnet.resume();
			currentInternet.resume();
		}
	} finally {
		client.destroy();
		envoy.kill();
		await exited;
		authStore.close();
		await internetProxy.stop();
		await Promise.all([close(auth), close(tailAuth), close(tailStatic), close(upstream), close(publicUpstream)]);
		sockets.close();
		await files.rm(root, { recursive: true, force: true });
	}
});
