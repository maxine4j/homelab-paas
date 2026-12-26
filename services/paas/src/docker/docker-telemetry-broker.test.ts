import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, test, vi } from "vitest";

import { DockerTelemetryBroker } from "./docker-telemetry-broker.ts";

const id = "a".repeat(64);
const cursor = "1780000000.123456789";
const logs = "/v1.48/containers/" + id + "/logs?follow=1&since=" + cursor + "&stderr=1&stdout=1&timestamps=1";

const fixture = async () => {
	const request = vi.fn(async (_method: string, _path: string) => ({ status: 200, body: "{}" }));
	const disconnected = vi.fn();
	const stream = vi.fn(async (_path: string, signal: AbortSignal) => {
		signal.addEventListener("abort", disconnected, { once: true });
		return (async function* () {
			yield Buffer.from("docker-frame");
			if (!signal.aborted) await once(signal, "abort");
		})();
	});
	const broker = new DockerTelemetryBroker({ request, stream });
	const server = createServer((req, res) => void broker.handle(req, res, req.headers.authorization === "test"));
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const read = (path: string, method = "GET", authorized = true) =>
		fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
			method,
			headers: authorized ? { authorization: "test" } : {},
		});
	return {
		read,
		request,
		stream,
		disconnected,
		close: () => {
			server.closeAllConnections();
			server.close();
		},
	};
};

test("constructs and projects the pinned collector reads", async () => {
	const { read, request, close } = await fixture();
	try {
		expect((await read("/_ping", "HEAD")).headers.get("api-version")).toBe("1.48");
		request.mockResolvedValueOnce({ status: 200, body: '{"Name":"host","NCPU":4,"HTTPProxy":"secret"}' });
		expect(await (await read("/v1.48/info")).json()).toEqual({ Name: "host", NCPU: 4, DriverStatus: [] });
		request.mockResolvedValueOnce({
			status: 200,
			body: JSON.stringify([
				{
					Id: id,
					Names: ["/container"],
					Labels: { "homelab-paas.service": "demo", secret: "hidden" },
					Command: "hidden",
				},
			]),
		});
		expect(await (await read("/v1.48/containers/json?all=1")).json()).toEqual([
			{ Id: id, Names: ["/container"], Labels: { "homelab-paas.service": "demo" } },
		]);
		expect(request).toHaveBeenLastCalledWith("GET", "/containers/json?all=1");
		request.mockResolvedValueOnce({
			status: 200,
			body: '{"Config":{"Tty":false,"Env":["SECRET=x"]},"State":{"Pid":12,"Health":{"Status":"healthy","Log":[{"Output":"secret"}]}}}',
		});
		expect(await (await read(`/v1.48/containers/${id}/json`)).json()).toEqual({
			Config: { Tty: false },
			State: { Pid: 12, Health: { Status: "healthy" } },
		});
		request.mockResolvedValueOnce({
			status: 200,
			body: '{"num_procs":2,"pids_stats":{"current":2},"cpu_stats":{"cpu_usage":{"total_usage":18446744073709551615},"throttling_data":{"periods":7}}}',
		});
		expect(await (await read(`/v1.48/containers/${id}/stats?stream=false`)).text()).toBe(
			'{"num_procs":2,"cpu_stats":{"cpu_usage":{"total_usage":18446744073709551615},"throttling_data":{"periods":7}}}',
		);
	} finally {
		close();
	}
});

test("denies unauthenticated, mutating, and out-of-contract requests without contacting Docker", async () => {
	const { read, request, stream, close } = await fixture();
	try {
		expect((await read("/_ping", "HEAD", false)).status).toBe(401);
		for (const [path, method] of [
			["/v1.48/info", "POST"],
			["/v1.48/events"],
			["/v1.48/containers/json?all=0"],
			["/v1.48/containers/name/json"],
			[`/v1.48/containers/${id}/stats?stream=true`],
			[logs + "&details=1"],
			[logs + "&since=0"],
			[logs.replace(cursor, "0")],
			[logs.replace(cursor, "-1780000000.123456789")],
			["/v1.55/info"],
			["/v1.48/info?"],
			["/v1.48/%69nfo"],
		] as const)
			expect((await read(path, method)).status).toBeGreaterThanOrEqual(400);
		expect(request).not.toHaveBeenCalled();
		expect(stream).not.toHaveBeenCalled();
	} finally {
		close();
	}
});

test("preserves log bytes and cursor, limits duplicate follows, and releases them after disconnect", async () => {
	const { read, stream, disconnected, close } = await fixture();
	try {
		const response = await read(logs);
		const reader = response.body!.getReader();
		expect(Buffer.from((await reader.read()).value!).toString()).toBe("docker-frame");
		expect(stream).toHaveBeenCalledWith(logs.slice("/v1.48".length), expect.any(AbortSignal));
		expect((await read(logs)).status).toBe(429);
		expect((await read("/v1.48/info")).status).toBe(200);
		await reader.cancel();
		await vi.waitFor(() => expect(disconnected).toHaveBeenCalledTimes(1));
		const next = await read(logs);
		expect(next.status).toBe(200);
		await next.body!.cancel();
	} finally {
		close();
	}
});

test("sanitizes failed Docker reads", async () => {
	const { read, request, close } = await fixture();
	try {
		request.mockResolvedValueOnce({ status: 500, body: "private engine diagnostic" });
		const response = await read("/v1.48/info");
		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ message: "Telemetry request rejected" });
	} finally {
		close();
	}
});

test("resumes follows from Telegraf's saved zero time for a container with no previous logs", async () => {
	const { read, stream, close } = await fixture();
	try {
		const path = logs.replace(cursor, "-62135596800.000000000");
		const response = await read(path);
		expect(response.status).toBe(200);
		expect(stream).toHaveBeenCalledWith(path.slice("/v1.48".length), expect.any(AbortSignal));
		await response.body!.cancel();
	} finally {
		close();
	}
});
