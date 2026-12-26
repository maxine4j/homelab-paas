import { createServer, type Server, type ServerOptions } from "node:https";
import { TLSSocket } from "node:tls";

import { DockerTelemetryBroker } from "./docker-telemetry-broker.ts";
import type { IDockerLogTransport, IDockerTransport } from "./docker-transport.ts";

export const dockerTelemetryPort = 9091;

export const createDockerTelemetryListener = (
	credentials: Required<Pick<ServerOptions, "ca" | "cert" | "key">>,
	transport: IDockerTransport & IDockerLogTransport,
): Server => {
	const broker = new DockerTelemetryBroker(transport);
	const server = createServer(
		{
			...credentials,
			requestCert: true,
			rejectUnauthorized: true,
			minVersion: "TLSv1.2",
			handshakeTimeout: 5_000,
			headersTimeout: 5_000,
			requestTimeout: 5_000,
			connectionsCheckingInterval: 1_000,
			highWaterMark: 16 * 1024,
		},
		(req, res) => void broker.handle(req, res, req.socket instanceof TLSSocket && req.socket.authorized),
	);
	server.maxConnections = 512;
	// Prevent pipelined responses from accumulating behind an ongoing follow.
	server.maxRequestsPerSocket = 1;
	return server;
};
