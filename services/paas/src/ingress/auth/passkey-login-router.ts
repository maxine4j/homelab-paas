import { isIP } from "node:net";

import { maxPasskeyDestinationLength } from "@homelab-paas/shared-contracts";
import { bodyParser } from "@koa/bodyparser";
import Router from "@koa/router";
import { z } from "zod";

import { logger } from "../../util/logger.ts";
import { PasskeyAuthenticationError, type IPasskeyAuthentication } from "./passkey-authentication.ts";
import { passkeyClientAddressHeader } from "./types.ts";

export const passkeyAttemptCookie = "__Host-paas_passkey";
const attemptCookieAttributes = "; Path=/; HttpOnly; Secure; SameSite=Lax";
const optionsSchema = z.strictObject({ redirectUri: z.string() });
const errorStatus = {
	origin: 403,
	attempt: 400,
	capacity: 429,
	rateLimit: 429,
	verification: 400,
	unavailable: 503,
} as const;

class PasskeyBodyError extends Error {
	constructor(readonly status: 400 | 413 | 415) {
		super(
			{
				400: "Invalid passkey sign-in request.",
				413: "Passkey sign-in request is too large.",
				415: "Passkey sign-in requires JSON.",
			}[status],
		);
	}
}

const parseJson = bodyParser({
	enableTypes: ["json"],
	jsonLimit: "64kb",
	onError(error) {
		throw new PasskeyBodyError("status" in error && error.status === 413 ? 413 : 400);
	},
});

export const createPasskeyLoginRouter = (
	passkeys: IPasskeyAuthentication | undefined,
	authAuthority: () => string,
	validTarget: (value: unknown) => string | undefined,
	sessionCookie: (session: string) => string,
): Router => {
	const router = new Router({ strict: true, sensitive: true });
	for (const action of ["options", "verify"] as const) {
		router.post(`/auth/passkey/${action}`, async (ctx) => {
			ctx.set("Cache-Control", "no-store");
			const authority = authAuthority();
			if (ctx.get("host") !== authority) {
				ctx.status = 404;
				ctx.body = { message: "Not found." };
				return;
			}
			try {
				const origin = ctx.get("origin");
				if (origin !== `https://${authority}`) throw new PasskeyAuthenticationError("origin");
				const cookies = ctx
					.get("cookie")
					.split(";")
					.map((part) => part.trim());
				const attempts = cookies.filter((part) => part.split("=").at(0)?.trim() === passkeyAttemptCookie);
				const attempt = attempts.at(0);
				const nonce = attempt?.startsWith(`${passkeyAttemptCookie}=`)
					? attempt.slice(passkeyAttemptCookie.length + 1)
					: undefined;
				if (attempts.length > 1 || (action === "verify" && !nonce)) {
					throw new PasskeyAuthenticationError("attempt");
				}
				if (!passkeys) throw new PasskeyAuthenticationError("unavailable");
				if (ctx.request.type !== "application/json") throw new PasskeyBodyError(415);
				await parseJson(ctx, async () => {
					const body: unknown = ctx.request.body;
					if (!ctx.request.rawBody) throw new PasskeyBodyError(400);
					if (action === "options") {
						const request = optionsSchema.safeParse(body);
						const target = request.success ? validTarget(request.data.redirectUri) : undefined;
						if (!target || target.length > maxPasskeyDestinationLength) throw new PasskeyBodyError(400);
						const address = ctx.get(passkeyClientAddressHeader);
						if (!isIP(address)) throw new PasskeyAuthenticationError("unavailable");
						const login = await passkeys.begin(target, origin, address, nonce);
						ctx.set(
							"Set-Cookie",
							`${passkeyAttemptCookie}=${login.nonce}${attemptCookieAttributes}; Max-Age=300`,
						);
						ctx.body = login.options;
						return;
					}
					const result = await passkeys.finish(nonce, origin, body);
					// Only options responses write the attempt cookie. A verification response can arrive
					// after the browser has installed a newer nonce for the same cookie.
					const redirectUri = validTarget(result.redirectUri);
					if (!redirectUri) throw new PasskeyAuthenticationError("verification");
					ctx.append("Set-Cookie", sessionCookie(result.session));
					ctx.body = { redirectUri };
				});
			} catch (error) {
				if (error instanceof PasskeyBodyError) {
					ctx.status = error.status;
					ctx.body = { message: error.message };
					return;
				}
				const failure =
					error instanceof PasskeyAuthenticationError ? error : new PasskeyAuthenticationError("unavailable");
				if (failure.code === "unavailable") logger.error({ err: error }, "Passkey sign-in failed");
				ctx.status = errorStatus[failure.code];
				ctx.body = { message: failure.message };
			}
		});
	}
	return router;
};
