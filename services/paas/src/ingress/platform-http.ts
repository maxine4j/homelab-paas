import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

import type { Middleware } from "koa";

import type { PlatformAdmission } from "./platform-admission.ts";
import type { PlatformAuthority } from "./types.ts";

export const platformAuthPaths = [
	"/auth/login",
	"/auth/status",
	"/auth/passkey/options",
	"/auth/passkey/verify",
	"/auth/logout",
] as const;
const setupPaths = ["/auth/setup/options", "/auth/setup/verify"] as const;

const isPlatformAuthRequest = (path: string, method: string): boolean => {
	if (method === "GET") return path === "/auth/login" || path === "/auth/status" || path.startsWith("/auth-assets/");
	if (method === "HEAD") return path === "/auth/login" || path.startsWith("/auth-assets/");
	return (
		method === "POST"
		&& platformAuthPaths.some((route) => route !== "/auth/login" && route !== "/auth/status" && route === path)
	);
};

/** Binds admission to the accepting server's network and tears down pooled requests at revocation. */
export class PlatformHttp {
	private readonly networks = new WeakMap<Socket, PlatformAuthority["network"]>();
	private readonly connections = new WeakMap<Socket, Set<PlatformAuthority>>();

	constructor(private readonly admission: PlatformAdmission) {}

	bind(socket: Socket, network: PlatformAuthority["network"]): void {
		this.networks.set(socket, network);
	}

	management(request: IncomingMessage): PlatformAuthority | undefined {
		const host = this.authority(request);
		return host === this.admission.current().management ? host : undefined;
	}

	authority(request: IncomingMessage): PlatformAuthority | undefined {
		const network = this.networks.get(request.socket);
		return network && this.admission.match(network, request.headers.host);
	}

	middleware(): Middleware {
		return (ctx, next) => {
			const host = this.authority(ctx.req);
			if (!host) {
				ctx.status = 403;
				return;
			}
			const management = host === this.admission.current().management;
			const allowed =
				isPlatformAuthRequest(ctx.path, ctx.method)
				|| (management
					&& ((ctx.method === "POST" && setupPaths.some((path) => path === ctx.path))
						|| !/^\/(?:auth|oauth|health|_paas)(?:\/|$)/.test(ctx.path)));
			if (!allowed) {
				ctx.status = 404;
				return;
			}
			const socket = ctx.req.socket;
			const hosts = this.connections.get(socket) ?? new Set<PlatformAuthority>();
			if (!hosts.has(host)) {
				hosts.add(host);
				this.connections.set(socket, hosts);
				socket.once(
					"close",
					this.admission.retain(host, () => socket.destroy()),
				);
			}
			return next();
		};
	}
}
