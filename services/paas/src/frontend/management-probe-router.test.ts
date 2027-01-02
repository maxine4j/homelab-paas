import { once } from "node:events";
import { request } from "node:http";

import Koa from "koa";
import { expect, test, vi } from "vitest";

import { PlatformAdmission } from "../ingress/platform-admission.ts";
import { managementProbePath, PlatformHttp } from "../ingress/platform-http.ts";
import type { PlatformAuthority } from "../ingress/types.ts";
import { captureLogs } from "../util/test/logs.ts";
import { createManagementProbeRouter } from "./management-probe-router.ts";

test("scopes credentialed CORS and proof to the exact probe authority, path and accepting listener", async () => {
	const management = { network: "internet", authority: "example.test", origin: "https://example.test" } as const;
	const probe = {
		network: "tailscale",
		authority: "paas-tailnet-probe.example.test:8443",
		origin: "https://paas-tailnet-probe.example.test:8443",
	} as const;
	const admission = new PlatformAdmission();
	admission.update({ management, probe });
	const http = new PlatformHttp(admission);
	const session = { sessionId: "verified-id", userId: "alice", canEnrollPasskeys: false };
	const prove = vi.fn(() => true);
	const router = createManagementProbeRouter(
		http,
		() => admission.current(),
		(token) => (token === "platform-session" ? session : undefined),
		{ prepare: vi.fn(), prove, apply: vi.fn() },
	);
	const app = new Koa().use(http.middleware()).use(router.routes());
	const internet = app.listen(0, "127.0.0.1");
	const tail = app.listen(0, "127.0.0.1");
	for (const [server, network] of [
		[internet, "internet"],
		[tail, "tailscale"],
	] as const)
		server.on("connection", (socket) => http.bind(socket, network));
	const originFor = (server: typeof tail) => {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing fixture port");
		return `http://127.0.0.1:${address.port}`;
	};
	const send = (
		network: PlatformAuthority["network"],
		path: string,
		init: {
			method?: string;
			headers: Record<string, string>;
			body?: string;
		},
	) =>
		new Promise<Response>((resolve, reject) => {
			const req = request(
				originFor(network === "tailscale" ? tail : internet) + path,
				{
					method: init.method,
					headers: init.headers,
				},
				(response) => {
					response.resume();
					response.on("error", reject);
					response.on("end", () => {
						const headers = new Headers();
						for (const [name, value] of Object.entries(response.headers))
							if (typeof value === "string") headers.set(name, value);
						resolve(new Response(null, { status: response.statusCode, headers }));
					});
				},
			);
			req.on("error", reject);
			req.end(init.body);
		});
	const headers = {
		host: probe.authority,
		origin: management.origin,
		cookie: "__Secure-paas_session=platform-session",
		"content-type": "application/json",
	};
	const logs = captureLogs();
	try {
		await Promise.all([internet, tail].map((server) => once(server, "listening")));
		const options = await send("tailscale", managementProbePath, {
			method: "OPTIONS",
			headers: {
				host: probe.authority,
				origin: management.origin,
				"access-control-request-method": "POST",
				"access-control-request-headers": "content-type",
			},
		});
		expect(options.status).toBe(204);
		expect(options.headers.get("cache-control")).toBe("no-store");
		expect(options.headers.get("access-control-allow-origin")).toBe(management.origin);
		expect(options.headers.get("access-control-allow-credentials")).toBe("true");
		const post = (network = "tailscale" as const, body = '{"attemptId":"opaque"}', extra = {}) =>
			send(network, managementProbePath, { method: "POST", headers: { ...headers, ...extra }, body });
		const wrong = await send("internet", managementProbePath, { method: "POST", headers, body: "{}" });
		expect(wrong.status).toBe(403);
		expect(wrong.headers.get("access-control-allow-origin")).toBeNull();
		expect((await send("tailscale", "/", { headers })).status).toBe(404);
		expect((await send("tailscale", managementProbePath + "?extra", { method: "POST", headers })).status).toBe(404);
		const foreign = await post("tailscale", undefined, { origin: "https://other.example.test" });
		expect(foreign.status).toBe(403);
		expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
		expect((await post("tailscale", undefined, { cookie: "" })).status).toBe(403);
		expect((await post("tailscale", '{"attemptId":"log-sentinel')).status).toBe(400);
		expect((await post("tailscale", JSON.stringify({ attemptId: "x".repeat(5000) }))).status).toBe(413);
		expect(prove).not.toHaveBeenCalled();
		expect((await post()).status).toBe(204);
		expect(prove).toHaveBeenCalledWith("opaque", session, management.origin, probe);
		expect(logs.lines.join("")).not.toContain("log-sentinel");
	} finally {
		logs.restore();
		internet.close();
		tail.close();
	}
});
