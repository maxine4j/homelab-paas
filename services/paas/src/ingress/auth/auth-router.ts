import type { IngressNetwork } from "@homelab-paas/shared-contracts";
import Router from "@koa/router";

import type { IPaasConfig } from "../../config/paas-config.ts";
import type { Frontend } from "../../frontend/frontend-service.ts";
import { routeBindingHeader, workloadHostId } from "../../reconciler/networking/route-binding.ts";
import { logger } from "../../util/logger.ts";
import type { AuthorizationLogFields } from "../../util/types.ts";
import type { PlatformIngress } from "../types.ts";
import type { IAuthService } from "./auth-service.ts";
import { AuthenticationError } from "./auth-service.ts";
import type { IPasskeyAuthentication } from "./passkey-authentication.ts";
import { createPasskeyLoginRouter, passkeyAttemptCookie } from "./passkey-login-router.ts";

const sessionCookie = "__Secure-paas_session";
const stateCookie = "__Host-paas_oauth";

interface AuthRouterDependencies {
	frontend?: Frontend;
	passkeys?: IPasskeyAuthentication;
	platform?: () => PlatformIngress;
	validTarget?: (value: unknown) => string | undefined;
}

const createRouter = (
	auth: IAuthService | undefined,
	config: IPaasConfig,
	dependencies?: AuthRouterDependencies,
	checks?: { network: IngressNetwork; authorize: IAuthService["authorize"]; platform?: () => PlatformIngress },
): Router => {
	const routing = () => {
		const selected = (checks?.platform ?? dependencies?.platform)?.();
		if (selected)
			return {
				authAuthority: selected.auth?.authority ?? "",
				managementAuthority: selected.management?.authority,
				managementNetwork: selected.management?.network,
			};
		const { baseDomain, httpsPort } = config.getIngressConfig();
		const authority = (host: string) => `${host}${httpsPort === 443 ? "" : `:${httpsPort}`}`;
		return {
			authAuthority: authority(`auth.${baseDomain}`),
			managementAuthority: authority(baseDomain),
			managementNetwork: "internet",
		};
	};
	const routeIdentity = (host: string, network: IngressNetwork = "internet"): string | undefined => {
		const { baseDomain, httpsPort, httpPort } = config.getIngressConfig();
		const port = network === "tailscale" ? 8443 : (httpsPort ?? httpPort);
		const identity = workloadHostId(host, baseDomain, port, network === "tailscale" || httpsPort ? 443 : 80);
		return identity && Object.hasOwn(config.getServices(), identity.split(".").at(-1)!) ? identity : undefined;
	};
	const cookieParts = (header: string) =>
		header
			.split(";")
			.map((part) => part.trim())
			.filter(Boolean);
	const cookie = (header: string, name: string) => {
		const matches = cookieParts(header).filter((part) => part.split("=").at(0)?.trim() === name);
		return matches.length === 1 ? matches.at(0)?.split("=").slice(1).join("=") : undefined;
	};
	if (checks)
		return new Router().all(/^\/auth\/check(?:\/.*)?$/, async (ctx) => {
			const { authAuthority, managementAuthority, managementNetwork } = routing();

			ctx.set("Cache-Control", "no-store");
			const serviceId = routeIdentity(ctx.get("host"), checks.network);
			const management = checks.network === managementNetwork && ctx.get("host") === managementAuthority;
			const fields: AuthorizationLogFields = { authReason: "unknown-host" };
			ctx.state["authorization"] = fields;
			if (!serviceId && !management) {
				ctx.status = 403;
				return;
			}
			fields.targetHost = ctx.get("host");
			fields.targetId = serviceId ?? "management";
			if (serviceId) fields.serviceId = serviceId.split(".").at(-1);
			try {
				const token = cookie(ctx.get("cookie"), sessionCookie);
				const decision = management
					? auth?.verifyAuthCookie(token)
						? "allowed"
						: "login"
					: await checks.authorize(serviceId!, token, ctx.get(routeBindingHeader));
				if (decision === "missing") {
					fields.authReason = "endpoint-missing";
					ctx.status = 403;
					return;
				}
				if (decision === "login") {
					fields.authReason = "login-required";
					const path = ctx.originalUrl.slice("/auth/check".length);
					if (!auth || !authAuthority || !path.startsWith("/") || path.startsWith("//")) {
						fields.authReason = "invalid-path";
						ctx.status = 403;
						return;
					}
					ctx.redirect(
						`https://${authAuthority}/auth/login?redirect_uri=${encodeURIComponent(`https://${ctx.get("host")}${path}`)}`,
					);
					return;
				}
				ctx.set(
					"cookie",
					management
						? ctx.get("cookie")
						: cookieParts(ctx.get("cookie"))
								.filter(
									(part) =>
										![sessionCookie, stateCookie, passkeyAttemptCookie].includes(
											part.split("=").at(0)?.trim() ?? "",
										),
								)
								.join("; "),
				);
				if (typeof decision === "object") {
					ctx.set("X-WEBAUTH-USER", decision.userId);
					if (decision.email) ctx.set("X-WEBAUTH-EMAIL", decision.email);
					if (decision.name)
						ctx.set("X-WEBAUTH-FULLNAME", Buffer.from(decision.name, "utf8").toString("latin1"));
				}
				fields.authReason = "allowed";
				// A byte body preserves raw UTF-8 header bytes when Node serializes the response.
				ctx.body = Buffer.alloc(0);
				ctx.status = 200;
			} catch (err) {
				fields.authReason = "authorization-error";
				logger.error({ err }, "Authorization check failed");
				ctx.status = 503;
			}
		});
	if (!auth) throw new Error("Sign-in requires authentication");
	const validTarget =
		dependencies?.validTarget
		?? ((value: unknown): string | undefined => {
			const { authAuthority, managementAuthority } = routing();

			if (typeof value !== "string") return undefined;
			try {
				const url = new URL(value);
				return url.protocol === "https:"
					&& !url.username
					&& !url.password
					&& url.host !== authAuthority
					&& (routeIdentity(url.host) !== undefined
						|| routeIdentity(url.host, "tailscale") !== undefined
						|| url.host === managementAuthority)
					? url.href
					: undefined;
			} catch {
				return undefined;
			}
		});
	const sessionHeader = (session: string) =>
		`${sessionCookie}=${session}; Domain=${config.getIngressConfig().baseDomain}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${config.getAuthConfig()!.session.ttlSeconds}`;
	const passkeyLogin = createPasskeyLoginRouter(
		dependencies?.passkeys,
		() => routing().authAuthority,
		validTarget,
		sessionHeader,
	);
	return new Router()
		.use(passkeyLogin.routes())
		.get(/^\/auth\/login$/, async (ctx) => {
			ctx.set("Cache-Control", "no-store");
			ctx.set("Referrer-Policy", "no-referrer");
			ctx.set("Content-Security-Policy", "frame-ancestors 'none'");
			if (ctx.get("host") !== routing().authAuthority) {
				ctx.status = 404;
				return;
			}
			const target = validTarget(ctx.query["redirect_uri"]);
			if (!target) {
				ctx.status = 400;
				return;
			}
			try {
				const page = await dependencies?.frontend?.resolve("/login.html");
				if (page?.kind !== "file" || page.path !== "login.html") {
					ctx.status = 503;
					return;
				}
				ctx.type = "html";
				const githubLoginUrl = `/oauth/github/login?redirect_uri=${encodeURIComponent(target)}`;
				ctx.body = Buffer.from(page.content)
					.toString("utf8")
					.replace('href="__PAAS_GITHUB_LOGIN_URL__"', `href="${githubLoginUrl}"`);
			} catch (err) {
				logger.error({ err }, "Login page is unavailable");
				ctx.status = 503;
			}
		})
		.get("/oauth/github/login", (ctx) => {
			const { authAuthority } = routing();

			ctx.set("Cache-Control", "no-store");
			if (ctx.get("host") !== authAuthority) {
				ctx.status = 404;
				return;
			}
			const target = validTarget(ctx.query["redirect_uri"]);
			if (!target) {
				ctx.status = 400;
				return;
			}
			const login = auth.beginLogin(target);
			ctx.set("Set-Cookie", `${stateCookie}=${login.nonce}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
			ctx.set("Referrer-Policy", "no-referrer");
			ctx.redirect(login.url);
		})
		.get("/auth/callback", async (ctx) => {
			const { authAuthority } = routing();

			ctx.set("Cache-Control", "no-store");
			ctx.set("Referrer-Policy", "no-referrer");
			if (ctx.get("host") !== authAuthority) {
				ctx.status = 404;
				return;
			}
			ctx.set("Set-Cookie", `${stateCookie}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
			const { code, state } = ctx.query;
			if (typeof code !== "string" || typeof state !== "string" || !code || !state) {
				ctx.status = 400;
				return;
			}
			try {
				const result = await auth.completeLogin(code, state, cookie(ctx.get("cookie"), stateCookie));
				const target = validTarget(result.redirectUri);
				if (!target) {
					ctx.status = 400;
					return;
				}
				ctx.append("Set-Cookie", sessionHeader(result.session));
				ctx.redirect(target);
			} catch (error) {
				logger.error({ err: error }, "OAuth callback failed");
				ctx.status = error instanceof AuthenticationError ? 403 : 503;
			}
		});
};

export const createAuthRouter = (
	auth: IAuthService,
	config: IPaasConfig,
	dependencies?: AuthRouterDependencies,
): Router => createRouter(auth, config, dependencies);

export const createAuthorizationRouter = (
	config: IPaasConfig,
	authorize: IAuthService["authorize"],
	network: IngressNetwork,
	auth?: IAuthService,
	platform?: () => PlatformIngress,
): Router => createRouter(auth, config, undefined, { network, authorize, platform });
