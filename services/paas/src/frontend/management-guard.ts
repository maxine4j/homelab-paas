import type { IncomingMessage } from "node:http";

import type { Middleware } from "koa";

import { validManagementReturn } from "../ingress/auth/auth-router.ts";
import type { IAuthService } from "../ingress/auth/auth-service.ts";
import { readSessionCookie } from "../ingress/auth/session-cookie.ts";

/** Invoke behind network and authority admission, after exact sign-in and setup routes. */
export const createManagementGuard =
	(
		managementOrigin: (request: IncomingMessage) => string | undefined,
		sessions: { verifyManagementSession: IAuthService["verifyManagementSession"] },
		isLoginAsset: (path: string) => boolean,
	): Middleware =>
	async (ctx, next): Promise<void> => {
		if ((ctx.method === "GET" || ctx.method === "HEAD") && isLoginAsset(ctx.path)) return next();
		const origin = managementOrigin(ctx.req);
		if (!origin) {
			ctx.status = 404;
			return;
		}

		const session = sessions.verifyManagementSession(readSessionCookie(ctx.headers.cookie, "management"));
		if (session?.audience === "management" && session.user.role === "admin") return next();
		ctx.set("Cache-Control", "no-store");
		if (ctx.method === "GET" || ctx.method === "HEAD") {
			const returnTo = validManagementReturn(ctx.originalUrl, origin);
			if (returnTo) {
				const query = new URLSearchParams({ redirect_uri: returnTo });
				ctx.redirect(`/auth/login?${query}`);
				return;
			}
		}
		ctx.status = 401;
		ctx.body = { message: "A platform session is required" };
	};
