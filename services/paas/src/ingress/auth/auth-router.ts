import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";

import {
	maxPasskeyDestinationLength,
	type UiAccount,
	type UiAuthStatus,
	type UiPasskeyLoginResult,
} from "@homelab-paas/shared-contracts";
import { bodyParser } from "@koa/bodyparser";
import Router, { type RouterContext } from "@koa/router";
import type { Context } from "koa";
import { z } from "zod";

import type { Frontend } from "../../frontend/frontend-service.ts";
import { logger } from "../../util/logger.ts";
import type { IAuthService } from "./auth-service.ts";
import type { IAuthStore } from "./auth-store.ts";
import { PasskeyAuthenticationError, type IPasskeyAuthentication } from "./passkey-authentication.ts";
import { PasskeyRegistrationError, type IPasskeyRegistration } from "./passkey-registration.ts";
import { parsePasskeyRegistration } from "./passkey-webauthn.ts";
import {
	attemptCookie,
	passkeyAttemptCookie,
	readOpaqueCookie,
	readSessionCookie,
	sessionCookie,
	setupAttemptCookie,
} from "./session-cookie.ts";
import { passkeyClientAddressHeader, type AuthScope, type IssuedAuthSession } from "./types.ts";

const loginErrorStatus = { attempt: 400, capacity: 429, rateLimit: 429, verification: 400 } as const;
const registrationErrorStatus = {
	session: 403,
	attempt: 400,
	capacity: 429,
	verification: 400,
	duplicate: 409,
	code: 400,
	rateLimit: 429,
	closed: 409,
} as const;
const empty = z.strictObject({});
const loginOptions = z.strictObject({ redirectUri: z.string().max(maxPasskeyDestinationLength).optional() });
const setupOptions = z.strictObject({
	code: z.string().trim().max(128),
	username: z
		.string()
		.trim()
		.regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/i),
	email: z.string().trim().max(254).pipe(z.email()),
});

interface AuthRouterDependencies {
	baseDomain: string;
	scope: (request: IncomingMessage) => AuthScope | undefined;
	validWorkloadReturn: (value: unknown, audience: "internal" | "public") => string | undefined;
	sessions: IAuthService;
	store: {
		getSetupStatus: IAuthStore["getSetupStatus"];
		listPasskeys: IAuthStore["listPasskeys"];
		removePasskey: IAuthStore["removePasskey"];
	};
	login: IPasskeyAuthentication;
	registration: IPasskeyRegistration;
	frontend: Frontend;
	now: () => number;
}

class AuthRequestError extends Error {
	constructor(
		readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 415,
		message = "Invalid authentication request.",
	) {
		super(message);
	}
}

const parseJson = bodyParser({
	enableTypes: ["json"],
	jsonLimit: "64kb",
	onError(error) {
		throw new AuthRequestError("status" in error && error.status === 413 ? 413 : 400);
	},
});

const jsonBody = async (ctx: Context): Promise<unknown> => {
	if (ctx.request.type !== "application/json") throw new AuthRequestError(415, "Authentication requires JSON.");
	await parseJson(ctx, async () => {});
	if (!ctx.request.rawBody) throw new AuthRequestError(400);
	return ctx.request.body;
};

export const validManagementReturn = (value: unknown, origin: string): string | undefined => {
	if (value === undefined) return "/";
	if (
		typeof value !== "string"
		|| value.length > maxPasskeyDestinationLength
		|| /\s/u.test(value)
		|| value.includes("\\")
	) {
		return undefined;
	}
	try {
		const url = new URL(value, origin);
		if (url.origin !== origin || url.username || url.password) return undefined;
		const path = decodeURIComponent(url.pathname);
		if (path.startsWith("//") || /^\/(auth|api)(?:\/|$)/i.test(path) || path.includes("\\")) return undefined;
		return `${url.pathname}${url.search}${url.hash}`;
	} catch {
		return undefined;
	}
};

export const createAuthRouter = (deps: AuthRouterDependencies): Router => {
	const router = new Router({ strict: true, sensitive: true });
	const route =
		(handler: (ctx: RouterContext, scope: AuthScope) => Promise<void> | void, managementOnly = false) =>
		async (ctx: RouterContext): Promise<void> => {
			ctx.set("Cache-Control", "no-store");
			const scope = deps.scope(ctx.req);
			if (!scope || (managementOnly && scope.audience !== "management")) {
				ctx.status = 404;
				return;
			}
			try {
				if (ctx.method !== "GET" && ctx.method !== "HEAD" && ctx.get("origin") !== scope.origin) {
					throw new AuthRequestError(403, "Authentication requires a same-origin request.");
				}
				await handler(ctx, scope);
			} catch (error) {
				if (error instanceof AuthRequestError) {
					ctx.status = error.status;
					ctx.body = { message: error.message };
				} else if (error instanceof PasskeyAuthenticationError) {
					ctx.status = loginErrorStatus[error.code];
					ctx.body = { message: error.message };
				} else if (error instanceof PasskeyRegistrationError) {
					ctx.status = registrationErrorStatus[error.code];
					ctx.body = { message: error.message };
				} else {
					logger.error({ err: error }, "Authentication request failed");
					ctx.status = 503;
					ctx.body = { message: "Authentication is unavailable. Try again shortly." };
				}
			}
		};
	const validReturn = (value: unknown, scope: AuthScope): string | undefined =>
		scope.audience === "management"
			? validManagementReturn(value, scope.origin)
			: deps.validWorkloadReturn(value, scope.audience);
	const stillAdmitted = (ctx: Context, scope: AuthScope): boolean => {
		const current = deps.scope(ctx.req);
		return current?.audience === scope.audience && current.origin === scope.origin;
	};
	const managementSession = (ctx: Context) =>
		deps.sessions.verifyManagementSession(readSessionCookie(ctx.headers.cookie, "management"));
	const sendSession = (ctx: Context, session: IssuedAuthSession) => {
		const maxAge = Math.max(0, Math.floor((session.expiresAt - deps.now()) / 1000));
		ctx.append("Set-Cookie", sessionCookie(session.audience, deps.baseDomain, session.token, maxAge));
	};

	router.get(
		"/auth/status",
		route((ctx, scope) => {
			let status: UiAuthStatus = { state: "sign-in" };
			if (scope.audience === "management") {
				if (deps.store.getSetupStatus() === "incomplete") status = { state: "setup" };
				else {
					const session = managementSession(ctx);
					if (session) status = { state: "authenticated", user: session.user };
				}
			}
			ctx.body = status;
		}),
	);
	router.get(
		"/auth/login",
		route(async (ctx, scope) => {
			ctx.set("Referrer-Policy", "no-referrer");
			ctx.set("Content-Security-Policy", "frame-ancestors 'none'");
			const destination = validReturn(ctx.query["redirect_uri"], scope);
			if (!destination) throw new AuthRequestError(400, "Invalid sign-in destination.");
			if (scope.audience === "management" && managementSession(ctx)) {
				ctx.redirect(destination);
				return;
			}
			const page = await deps.frontend.resolve("/login.html");
			if (page.kind !== "file" || page.path !== "login.html") throw new Error("Sign-in page is unavailable.");
			ctx.type = "html";
			ctx.body = Buffer.from(page.content);
		}),
	);
	router.post(
		"/auth/passkey/options",
		route(async (ctx, scope) => {
			const request = loginOptions.safeParse(await jsonBody(ctx));
			const destination = request.success && validReturn(request.data.redirectUri, scope);
			if (!destination) throw new AuthRequestError(400, "Invalid sign-in destination.");
			if (scope.audience === "management" && deps.store.getSetupStatus() === "incomplete") {
				throw new AuthRequestError(409, "Complete setup before signing in.");
			}
			const address = ctx.get(passkeyClientAddressHeader);
			if (!isIP(address)) throw new AuthRequestError(403);
			const attempt = await deps.login.begin(
				scope,
				destination,
				address,
				readOpaqueCookie(ctx.headers.cookie, passkeyAttemptCookie),
			);
			if (!stillAdmitted(ctx, scope)) throw new AuthRequestError(404);
			ctx.set("Set-Cookie", attemptCookie(passkeyAttemptCookie, attempt.nonce));
			ctx.body = attempt.options;
		}),
	);
	router.post(
		"/auth/passkey/verify",
		route(async (ctx, scope) => {
			const body = await jsonBody(ctx);
			const result = await deps.login.finish(
				scope,
				readOpaqueCookie(ctx.headers.cookie, passkeyAttemptCookie),
				body,
				(destination) => stillAdmitted(ctx, scope) && validReturn(destination, scope) === destination,
			);
			sendSession(ctx, result.session);
			ctx.body = { redirectUri: result.redirectUri } satisfies UiPasskeyLoginResult;
		}),
	);
	router.post(
		"/auth/logout",
		route(async (ctx, scope) => {
			if (!empty.safeParse(await jsonBody(ctx)).success) throw new AuthRequestError(400);
			if (!stillAdmitted(ctx, scope)) throw new AuthRequestError(404);
			deps.sessions.logout(readSessionCookie(ctx.headers.cookie, scope.audience), scope.audience);
			ctx.set("Set-Cookie", sessionCookie(scope.audience, deps.baseDomain));
			ctx.status = 204;
		}),
	);

	router.post(
		"/auth/setup/options",
		route(async (ctx, scope) => {
			const request = setupOptions.safeParse(await jsonBody(ctx));
			if (!request.success)
				throw new AuthRequestError(400, "Enter a setup code, username and valid email address.");
			const attempt = await deps.registration.beginSetup(
				scope.origin,
				request.data,
				readOpaqueCookie(ctx.headers.cookie, setupAttemptCookie),
			);
			if (!stillAdmitted(ctx, scope)) throw new AuthRequestError(404);
			ctx.set("Set-Cookie", attemptCookie(setupAttemptCookie, attempt.nonce));
			ctx.body = attempt.options;
		}, true),
	);
	router.post(
		"/auth/setup/verify",
		route(async (ctx, scope) => {
			const registration = parsePasskeyRegistration(await jsonBody(ctx));
			if (!registration) throw new AuthRequestError(400);
			const session = await deps.registration.finishSetup(
				scope.origin,
				readOpaqueCookie(ctx.headers.cookie, setupAttemptCookie),
				registration,
				() => stillAdmitted(ctx, scope),
			);
			sendSession(ctx, session);
			ctx.status = 204;
		}, true),
	);

	const account = (
		handler: (
			ctx: RouterContext,
			scope: AuthScope,
			session: NonNullable<ReturnType<typeof managementSession>>,
		) => void | Promise<void>,
	) =>
		route((ctx, scope) => {
			const session = managementSession(ctx);
			if (!session) throw new AuthRequestError(401, "Sign in to manage your account.");
			return handler(ctx, scope, session);
		}, true);
	router.get(
		"/api/ui/account",
		account((ctx, _scope, session) => {
			ctx.body = { user: session.user, passkeys: deps.store.listPasskeys(session.user.id) } satisfies UiAccount;
		}),
	);
	router.post(
		"/api/ui/account/passkeys/options",
		account(async (ctx, scope, session) => {
			if (!empty.safeParse(await jsonBody(ctx)).success) throw new AuthRequestError(400);
			if (!stillAdmitted(ctx, scope) || managementSession(ctx)?.id !== session.id)
				throw new AuthRequestError(401);
			ctx.body = await deps.registration.beginAccount(scope.origin, session);
		}),
	);
	router.post(
		"/api/ui/account/passkeys/verify",
		account(async (ctx, scope, session) => {
			const registration = parsePasskeyRegistration(await jsonBody(ctx));
			if (!registration) throw new AuthRequestError(400);
			await deps.registration.finishAccount(
				scope.origin,
				session,
				registration,
				() => stillAdmitted(ctx, scope) && managementSession(ctx)?.id === session.id,
			);
			ctx.status = 204;
		}),
	);
	router.delete(
		"/api/ui/account/passkeys/:id",
		account((ctx, _scope, session) => {
			const id = z.base64url().min(1).max(4096).safeParse(ctx.params["id"]);
			if (!id.success) throw new AuthRequestError(404);
			const result = deps.store.removePasskey(session.user.id, id.data);
			if (result === "last") throw new AuthRequestError(409, "Keep at least one passkey on your account.");
			if (result === "missing") throw new AuthRequestError(404, "Passkey not found.");
			ctx.status = 204;
		}),
	);

	return router;
};
