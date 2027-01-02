import { createHash } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

import { chmod, isFileError, lstat, rm } from "../util/file.ts";

type Target = { host: string; port: number } | { path: string };
type Connection = { terminate(): void; closed: Promise<void> };
type Relay = { route: string; resource: string; server: Server; accepting: boolean; connections: Set<Connection> };

export interface IInternetIngressProxy {
	/** Starts accepting upstream TCP connections on a private socket for this route and target. */
	prepare(route: string, resource: string, target: Target): Promise<string>;
	/** Stops accepting on obsolete sockets after publication. Existing streams can finish. */
	retain(paths: ReadonlySet<string>): void;
	/** Stops accepting and closes both ends of all connections to the withdrawn public hostnames. */
	revoke(ids: readonly string[]): Promise<void>;
}

/** Envoy gets a separate HTTP connection pool and a private TCP relay for each public hostname. */
export class InternetIngressProxy implements IInternetIngressProxy {
	private readonly relays = new Map<string, Relay>();
	private stopped = false;

	constructor(private readonly directory: string) {}

	async prepare(route: string, resource: string, target: Target): Promise<string> {
		if (this.stopped) throw new Error("Public ingress relay is shutting down");
		const digest = createHash("sha256")
			.update(JSON.stringify([route, resource, target]))
			.digest("hex")
			.slice(0, 32);
		const path = join(this.directory, `web-${digest}.sock`);
		const existing = this.relays.get(path);
		if (existing) {
			existing.accepting = true;
			return path;
		}
		const stale = await lstat(path).catch((error: unknown) => {
			if (!isFileError(error, "ENOENT")) throw error;
		});
		if (stale) {
			if (!stale.isSocket()) throw new Error("Expected a Unix socket at the public ingress relay path");
			await rm(path);
		}
		const connections = new Set<Connection>();
		const server = createServer({ allowHalfOpen: true }, (downstream) => {
			if (!relay.accepting) downstream.destroy();
			else this.forward(path, relay, downstream, target);
		});
		const relay = { route, resource, server, accepting: false, connections };
		try {
			server.listen(path);
			await once(server, "listening");
			await chmod(path, 0o600);
			if (this.stopped) throw new Error("Public ingress relay is shutting down");
		} catch (error) {
			server.close();
			throw error;
		}
		this.relays.set(path, relay);
		relay.accepting = true;
		return path;
	}

	retain(paths: ReadonlySet<string>): void {
		for (const [path, relay] of this.relays) {
			if (paths.has(path)) continue;
			relay.accepting = false;
			this.release(path, relay);
		}
	}

	async revoke(ids: readonly string[]): Promise<void> {
		const closing: Promise<void>[] = [];
		const revoked = new Set(ids);
		for (const [path, relay] of this.relays) {
			if (!revoked.has(relay.route) && !revoked.has(relay.resource)) continue;
			relay.accepting = false;
			for (const connection of relay.connections) {
				connection.terminate();
				closing.push(connection.closed);
			}
			this.release(path, relay);
		}
		await Promise.all(closing);
	}

	async stop(): Promise<void> {
		this.stopped = true;
		await this.revoke([...this.relays.values()].map(({ route }) => route));
	}

	private forward(path: string, relay: Relay, downstream: Socket, target: Target): void {
		const upstream = connect({ ...target, allowHalfOpen: true });
		const terminate = () => {
			downstream.destroy();
			upstream.destroy();
		};
		const closed = (socket: Socket) => new Promise<void>((resolve) => socket.once("close", () => resolve()));
		const connection = {
			terminate,
			closed: Promise.all([closed(downstream), closed(upstream)]).then(() => {
				relay.connections.delete(connection);
				this.release(path, relay);
			}),
		};
		relay.connections.add(connection);
		for (const socket of [downstream, upstream]) {
			socket.on("error", terminate);
			socket.on("close", terminate);
		}
		downstream.pipe(upstream).pipe(downstream);
	}

	private release(path: string, relay: Relay): void {
		if (relay.accepting || relay.connections.size) return;
		this.relays.delete(path);
		relay.server.close();
	}
}
