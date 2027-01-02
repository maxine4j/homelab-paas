import { once } from "node:events";
import { Agent, request } from "node:http";
import type { Socket } from "node:net";

import Koa from "koa";
import { expect, test } from "vitest";

import { PlatformAdmission } from "./platform-admission.ts";
import { PlatformHttp } from "./platform-http.ts";
import type { PlatformAuthority } from "./types.ts";

test("uses the accepting server and exact authority for every platform request", async () => {
	const management: PlatformAuthority = {
		network: "tailscale",
		authority: "paas.internal.example.test",
		origin: "https://paas.internal.example.test",
	};
	const auth: PlatformAuthority = {
		network: "internet",
		authority: "auth.public.example.test",
		origin: "https://auth.public.example.test",
	};
	const admission = new PlatformAdmission();
	const internalAuth: PlatformAuthority = {
		network: "tailscale",
		authority: "auth.internal.example.test",
		origin: "https://auth.internal.example.test",
	};
	admission.update({ management, publicAuth: auth, internalAuth });
	const http = new PlatformHttp(admission);
	const app = new Koa().use(http.middleware()).use((ctx) => {
		ctx.status = 204;
	});
	const tcp = app.listen(0, "127.0.0.1");
	const internet = app.listen(0, "127.0.0.1");
	const tail = app.listen(0, "127.0.0.1");
	const keepAlive = new Agent({ keepAlive: true });
	internet.on("connection", (socket) => http.bind(socket, "internet"));
	tail.on("connection", (socket) => http.bind(socket, "tailscale"));
	try {
		await Promise.all([tcp, internet, tail].map((server) => once(server, "listening")));
		const probe = (server: typeof tcp, host: string, path: string, agent: Agent | false = false, method = "GET") =>
			new Promise<number | undefined>((resolve, reject) => {
				const address = server.address();
				if (typeof address !== "object" || !address) throw new Error("Expected test server address");
				const req = request(
					{
						host: "127.0.0.1",
						port: address.port,
						path,
						method,
						agent,
						headers: {
							host,
							"x-forwarded-host": management.authority,
							"x-forwarded-proto": "https",
							"x-paas-network": "tailscale",
							cookie: "__Secure-paas_session=fixture",
						},
					},
					(response) => {
						response.resume();
						response.once("end", () => resolve(response.statusCode));
					},
				);
				req.on("error", reject);
				req.end();
			});
		for (const path of ["/", "/assets/index.js", "/api/ui/services", "/api/ui/auth/passkeys", "/api/ui/live"]) {
			expect(await probe(tcp, management.authority, path)).toBe(403);
			expect(await probe(internet, management.authority, path)).toBe(403);
			expect(await probe(tail, management.authority, path)).toBe(204);
		}
		expect(await probe(tail, "example.test", "/")).toBe(403);
		expect(await probe(internet, auth.authority, "/auth/login")).toBe(204);
		expect(await probe(internet, auth.authority, "/api/ui/services")).toBe(404);
		expect(await probe(internet, auth.authority, "/assets/app.js")).toBe(404);
		expect(await probe(internet, auth.authority, "/auth-assets/login.js")).toBe(204);
		expect(await probe(internet, auth.authority, "/auth/setup/options", false, "POST")).toBe(404);
		expect(await probe(tail, management.authority, "/auth/setup/options", false, "POST")).toBe(204);
		expect(await probe(tail, management.authority, "/auth/setup/options")).toBe(404);
		expect(await probe(tail, internalAuth.authority, "/auth/login")).toBe(204);
		expect(await probe(internet, internalAuth.authority, "/auth/login")).toBe(403);
		const idle = once(keepAlive, "free");
		expect(await probe(tail, management.authority, "/", keepAlive)).toBe(204);
		const [pooled] = (await idle) as [Socket];
		const closed = once(pooled, "close");
		admission.update({ publicAuth: auth, internalAuth });
		await closed;
		expect(await probe(tail, management.authority, "/")).toBe(403);
	} finally {
		keepAlive.destroy();
		for (const server of [tcp, internet, tail]) server.close();
	}
});
