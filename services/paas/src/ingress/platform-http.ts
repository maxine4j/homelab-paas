import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

import type { Middleware } from "koa";

import type { PlatformAdmission } from "./platform-admission.ts";
import type { PlatformAuthority } from "./types.ts";

export const managementProbePath = "/_paas/management-cutover/probe";

export const platformAuthPaths = [
	"/oauth/github/login",
	"/auth/callback",
	"/auth/login",
	"/auth/passkey/options",
	"/auth/passkey/verify",
] as const;

const isPlatformAuthPath = (path: string): boolean => platformAuthPaths.some((route) => route === path);

/** Binds admission to the accepting server's network and tears down pooled requests at revocation. */
export class PlatformHttp {
	private readonly networks = new WeakMap<Socket, PlatformAuthority["network"]>();
	private readonly connections = new WeakMap<Socket, Set<PlatformAuthority>>();

	constructor(private readonly admission: PlatformAdmission) {}

	bind(socket: Socket, network: PlatformAuthority["network"]): void {
		this.networks.set(socket, network);
	}

	management(request: IncomingMessage): PlatformAuthority | undefined {
		const host = this.match(request);
		return host === this.admission.current().management ? host : undefined;
	}

	probe(request: IncomingMessage): PlatformAuthority | undefined {
		const host = this.match(request);
		return host === this.admission.current().probe ? host : undefined;
	}

	middleware(): Middleware {
		return (ctx, next) => {
			const host = this.match(ctx.req);
			if (!host) {
				ctx.status = 403;
				return;
			}
			if (host === this.admission.current().probe) {
				if (ctx.url === managementProbePath && (ctx.method === "POST" || ctx.method === "OPTIONS"))
					return next();
				ctx.status = 404;
				return;
			}
			if (ctx.path === managementProbePath) {
				ctx.status = 404;
				return;
			}
			const allowed =
				host === this.admission.current().auth
					? isPlatformAuthPath(ctx.path) || ctx.path.startsWith("/assets/")
					: !/^\/(?:auth|oauth|health)(?:\/|$)/.test(ctx.path);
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

	private match(request: IncomingMessage): PlatformAuthority | undefined {
		const network = this.networks.get(request.socket);
		return network && this.admission.match(network, request.headers.host);
	}
}
