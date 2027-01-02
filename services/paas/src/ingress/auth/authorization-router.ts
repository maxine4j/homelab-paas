import type { IngressNetwork } from "@homelab-paas/shared-contracts";
import Router from "@koa/router";

import type { IEndpointsStore } from "../../reconciler/networking/endpoints-store.ts";
import { routeBindingHeader } from "../../reconciler/networking/route-binding.ts";
import { logger } from "../../util/logger.ts";
import type { AuthorizationLogFields } from "../../util/types.ts";
import { INGRESS_HTTPS_PORT } from "../ingress-hostnames.ts";
import { authorizeWorkload, type IAuthService } from "./auth-service.ts";
import { readSessionCookie, stripPlatformCookies } from "./session-cookie.ts";

interface AuthorizationRouterDependencies {
	network: IngressNetwork;
	endpoints: { getAll: IEndpointsStore["getAll"] };
	sessions: { verifySession: IAuthService["verifySession"] };
	workloadId: (host: string) => string | undefined;
	authOrigin: () => string | undefined;
	validReturn: (value: string) => string | undefined;
}

/** Mounted on the trusted network-specific Envoy authorization socket. */
export const createAuthorizationRouter = (deps: AuthorizationRouterDependencies): Router => {
	const audience = deps.network === "tailscale" ? "internal" : "public";
	const prefix = "/auth/check";
	return new Router().all(/^\/auth\/check(?:\/.*)?$/, async (ctx) => {
		const host = ctx.get("host");
		const id = deps.workloadId(host);
		const fields: AuthorizationLogFields = { authReason: "unknown-host" };
		ctx.state["authorization"] = fields;
		ctx.set("Cache-Control", "no-store");
		if (!id) {
			ctx.status = 403;
			return;
		}
		fields.targetHost = host;
		fields.targetId = id;
		fields.serviceId = id.split(".").at(-1);
		try {
			const cookie = ctx.headers.cookie;
			const decision = await authorizeWorkload(
				deps.endpoints,
				deps.network,
				id,
				ctx.get(routeBindingHeader),
				() => deps.sessions.verifySession(readSessionCookie(cookie, audience), audience),
			);
			if (decision === "missing") {
				fields.authReason = "endpoint-missing";
				ctx.status = 403;
				return;
			}
			if (decision === "login") {
				fields.authReason = "login-required";
				const origin = deps.authOrigin();
				const path = ctx.originalUrl.slice(prefix.length);
				const portSuffix = `:${INGRESS_HTTPS_PORT}`;
				const hostname = host.endsWith(portSuffix) ? host.slice(0, -portSuffix.length) : host;
				const destination =
					path.startsWith("/") && !path.startsWith("//") && !path.includes("\\")
						? deps.validReturn(`https://${hostname}${path}`)
						: undefined;
				if (!origin || !destination) {
					fields.authReason = "invalid-path";
					ctx.status = 403;
					return;
				}
				const login = new URL("/auth/login", origin);
				login.searchParams.set("redirect_uri", destination);
				ctx.redirect(login.href);
				return;
			}

			ctx.set("cookie", stripPlatformCookies(cookie));
			if (typeof decision === "object") {
				ctx.set("X-WEBAUTH-USER", decision.username);
				ctx.set("X-WEBAUTH-EMAIL", decision.email);
			}
			fields.authReason = "allowed";
			ctx.body = Buffer.alloc(0);
			ctx.status = 200;
		} catch (err) {
			fields.authReason = "authorization-error";
			logger.error({ err }, "Authorization check failed");
			ctx.status = 503;
		}
	});
};
