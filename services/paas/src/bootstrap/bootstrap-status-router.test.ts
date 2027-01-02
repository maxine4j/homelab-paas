import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

import Koa from "koa";
import { expect, test, vi } from "vitest";

import { createBootstrapStatusRouter } from "./bootstrap-status-router.ts";

const fixture = () => {
	const hostname = "paas.internal.example.org";
	const status = {
		gateway: {
			state: "pending-approval",
			reason: "device-approval",
			forwardingReady: false,
			credential: "private",
		},
		envoy: { ready: true },
		tls: { ready: true },
		dns: { code: "waiting-for-route", hostname, token: "private" },
		management: { ready: false, hostname },
		setupCode: "private",
	} as const;
	const read = vi.fn(async () => status);
	const routes = createBootstrapStatusRouter(read).routes();
	const request = async (remoteAddress: string) => {
		const socket = new Socket();
		Object.defineProperty(socket, "remoteAddress", { value: remoteAddress });
		const req = new IncomingMessage(socket);
		req.url = "/_paas/bootstrap-status";
		req.method = "GET";
		req.headers = { "x-forwarded-for": "127.0.0.1" };
		const response = new ServerResponse(req);
		response.statusCode = 404;
		const context = new Koa({ proxy: true }).createContext(req, response);
		await routes(context as Parameters<typeof routes>[0], async () => {});
		return context;
	};
	return { read, request };
};

test("serves only local requests and ignores a forwarded loopback claim", async () => {
	const { read, request } = fixture();
	const response = await request("172.30.1.2");
	expect(response.status).toBe(404);
	expect(response.body).toBeUndefined();
	expect(read).not.toHaveBeenCalled();
});

test("returns only explicit bootstrap fields without caching", async () => {
	const { request } = fixture();
	const response = await request("127.0.0.1");
	expect(response.status).toBe(200);
	expect(response.response.get("Cache-Control")).toBe("no-store");
	expect(JSON.stringify(response.body)).not.toContain("private");
	expect(response.body).toMatchObject({ gateway: { state: "pending-approval" } });
});
