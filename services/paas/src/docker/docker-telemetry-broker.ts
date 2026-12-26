import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";

import { createLogger } from "../util/logger.ts";
import {
	parseTelemetryJson,
	projectTelemetryInfo,
	projectTelemetryInspect,
	projectTelemetryInventory,
	projectTelemetryStats,
} from "./docker-telemetry-projection.ts";
import type { IDockerLogTransport, IDockerTransport } from "./docker-transport.ts";

const apiVersion = "/v1.48";
const containerRoute = /^\/containers\/([a-f0-9]{64})\/(json|stats|logs)$/;
const maxReads = 128;
const maxFollows = 256;
const followQuery = { follow: "1", stderr: "1", stdout: "1", timestamps: "1" };
// Telegraf persists Go's zero time when a follow ends without receiving a record.
const emptyLogCursor = "-62135596800.000000000";

export class DockerTelemetryBroker {
	private readonly log = createLogger(DockerTelemetryBroker.name);
	private readonly follows = new Set<string>();
	private reads = 0;

	constructor(private readonly transport: IDockerTransport & IDockerLogTransport) {}

	async handle(request: IncomingMessage, response: ServerResponse, authorized: boolean): Promise<void> {
		const target = request.url ?? "";
		if (!authorized) return this.reply(response, 401);
		if (request.headers["transfer-encoding"] || (request.headers["content-length"] ?? "0") !== "0") {
			return this.reply(response, 400);
		}
		if (target === "/_ping" && (request.method === "GET" || request.method === "HEAD")) {
			response.setHeader("API-Version", apiVersion.slice(2));
			return this.reply(response, 200, "OK");
		}
		if (request.method !== "GET" || !target.startsWith(`${apiVersion}/`)) return this.reply(response, 404);

		const path = target.slice(apiVersion.length);
		if (path === "/info") return this.read(response, path, projectTelemetryInfo);
		if (path === "/containers/json" || path === "/containers/json?all=1") {
			return this.read(response, path, projectTelemetryInventory);
		}

		const queryStart = path.indexOf("?");
		const route = queryStart < 0 ? path : path.slice(0, queryStart);
		const query = queryStart < 0 ? undefined : path.slice(queryStart + 1);
		const match = containerRoute.exec(route);
		if (!match) return this.reply(response, 404);
		const id = match.at(1)!;
		switch (match.at(2)) {
			case "json":
				if (query === undefined) return this.read(response, `/containers/${id}/json`, projectTelemetryInspect);
				break;
			case "stats":
				if (query === "stream=false") {
					return this.read(response, `/containers/${id}/stats?stream=false`, projectTelemetryStats);
				}
				break;
			case "logs": {
				const since = this.cursor(query);
				if (since) return this.follow(response, id, since);
				break;
			}
		}
		this.reply(response, 400);
	}

	private cursor(query: string | undefined): string | undefined {
		if (!query || !/^[a-z]+=-?[\d.]+(?:&[a-z]+=-?[\d.]+){4}$/.test(query)) return undefined;
		const params = new URLSearchParams(query);
		if (params.size !== 5 || Object.entries(followQuery).some(([key, value]) => params.get(key) !== value)) {
			return undefined;
		}
		const since = params.get("since");
		return since && (since === emptyLogCursor || /^[1-9]\d{0,9}\.\d{9}$/.test(since)) ? since : undefined;
	}

	private async read(response: ServerResponse, path: string, project: (value: unknown) => unknown): Promise<void> {
		if (this.reads >= maxReads) return this.reply(response, 429);
		this.reads++;
		try {
			const result = await this.transport.request("GET", path);
			if (result.status === 404) return this.reply(response, 404);
			if (result.status !== 200) throw new Error(`Docker telemetry read failed: HTTP ${result.status}`);
			this.reply(response, 200, result.body ? JSON.stringify(project(parseTelemetryJson(result.body))) : "");
		} catch (err) {
			this.log.warn({ err }, "Docker telemetry read failed");
			this.reply(response, 502);
		} finally {
			this.reads--;
		}
	}

	private async follow(response: ServerResponse, id: string, since: string): Promise<void> {
		if (this.follows.size >= maxFollows || this.follows.has(id)) return this.reply(response, 429);
		this.follows.add(id);
		const abort = new AbortController();
		response.once("close", () => abort.abort());
		response.once("timeout", () => response.destroy());
		const path = `/containers/${id}/logs?follow=1&since=${since}&stderr=1&stdout=1&timestamps=1`;
		try {
			const stream = await this.transport.stream(path, abort.signal);
			response.writeHead(200, { "content-type": "application/vnd.docker.raw-stream" });
			response.flushHeaders();
			for await (const chunk of stream) {
				if (abort.signal.aborted) break;
				if (!response.write(chunk)) {
					response.setTimeout(5_000);
					await once(response, "drain", { signal: abort.signal });
					response.setTimeout(0);
				}
			}
			response.end();
		} catch (err) {
			if (abort.signal.aborted) return;
			this.log.warn({ err }, "Docker telemetry follow failed");
			if (response.headersSent) response.destroy();
			else this.reply(response, 502);
		} finally {
			abort.abort();
			this.follows.delete(id);
		}
	}

	private reply(response: ServerResponse, status: number, body?: string): void {
		if (response.destroyed) return;
		response.writeHead(status, { "content-type": "application/json" });
		response.end(body ?? JSON.stringify({ message: "Telemetry request rejected" }));
	}
}
