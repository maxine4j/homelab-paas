import type { UiAuthSettings, UiPasskeyEligibility } from "@homelab-paas/shared-contracts";
import { bodyParser } from "@koa/bodyparser";
import Router from "@koa/router";
import type { Context } from "koa";
import { z } from "zod";

import type { IPasskeySessionService } from "../ingress/auth/auth-service.ts";
import { PasskeyRegistrationError, type IPasskeyRegistration } from "../ingress/auth/passkey-registration.ts";
import type { IPasskeyStore } from "../ingress/auth/passkey-store.ts";
import { parsePasskeyRegistration } from "../ingress/auth/passkey-webauthn.ts";
import { authHostname } from "../ingress/ingress-hostnames.ts";
import { logger } from "../util/logger.ts";
import type { ManagementRequestState } from "./types.ts";

export interface PasskeyEnrollmentDependencies {
	sessions: { verifyEnrollmentSession: IPasskeySessionService["verifyEnrollmentSession"] };
	registration: IPasskeyRegistration;
	credentials: { listDisplayMetadata: IPasskeyStore["listDisplayMetadata"] };
	authOrigin?: () => string | undefined;
}

const sessionCookie = "__Secure-paas_session";
const path = "/auth/passkeys";
const optionsRequestSchema = z.strictObject({});
const registrationStatus = {
	session: 403,
	origin: 403,
	attempt: 400,
	capacity: 429,
	verification: 400,
	unavailable: 503,
	duplicate: 409,
} as const;

class EnrollmentBodyError extends Error {
	constructor(readonly status: 400 | 413) {
		super(status === 413 ? "Passkey enrollment request is too large." : "Invalid passkey enrollment request.");
	}
}

const parseJson = bodyParser({
	enableTypes: ["json"],
	jsonLimit: "64kb",
	onError(error) {
		throw new EnrollmentBodyError("status" in error && error.status === 413 ? 413 : 400);
	},
});

export const readManagementSessionCookie = (context: Context): string | undefined => {
	const cookies = context
		.get("cookie")
		.split(";")
		.filter((part) => part.trim().startsWith(`${sessionCookie}=`));
	return cookies.length === 1 ? context.cookies.get(sessionCookie) : undefined;
};

const githubLoginUrl = (origin: string, authOrigin: string): string => {
	const login = new URL("/oauth/github/login", authOrigin);
	login.searchParams.set("redirect_uri", `${origin}/#/cluster/auth`);
	return login.href;
};

/** Mounted behind management session verification. Each mutation also requires a GitHub enrollment session. */
export const createPasskeyEnrollmentRouter = (
	managementOrigin: (() => string) | undefined,
	passkeys: PasskeyEnrollmentDependencies | undefined,
): Router<ManagementRequestState> => {
	const router = new Router<ManagementRequestState>();
	router.get(path, (context) => {
		const origin = managementOrigin?.();
		const session = context.state.managementSession;
		const authOrigin = passkeys?.authOrigin
			? passkeys.authOrigin()
			: origin && `https://${authHostname(new URL(origin).host)}`;
		const eligibility: UiPasskeyEligibility =
			!session || !passkeys || !origin?.startsWith("https://")
				? { state: "unavailable" }
				: session.canEnrollPasskeys
					? { state: "ready" }
					: authOrigin
						? { state: "github-required", githubLoginUrl: githubLoginUrl(origin, authOrigin) }
						: { state: "unavailable" };
		context.body = {
			githubUsername: session?.userId,
			passkeys: session && passkeys?.credentials.listDisplayMetadata(session.userId),
			enrollment: eligibility,
		} satisfies UiAuthSettings;
	});
	for (const action of ["options", "verify"] as const) {
		router.post(`${path}/${action}`, async (context) => {
			try {
				const origin = managementOrigin?.();
				if (!passkeys || !origin?.startsWith("https://")) {
					context.status = 503;
					context.body = { message: new PasskeyRegistrationError("unavailable").message };
					return;
				}
				if (context.get("host") !== new URL(origin).host || context.get("origin") !== origin) {
					throw new PasskeyRegistrationError("origin");
				}
				const token = readManagementSessionCookie(context);
				if (!token || !passkeys.sessions.verifyEnrollmentSession(token)) {
					throw new PasskeyRegistrationError("session");
				}
				if (context.request.type !== "application/json") {
					context.status = 415;
					context.body = { message: "Passkey enrollment requires JSON." };
					return;
				}
				await parseJson(context, async () => {
					const body: unknown = context.request.body;
					if (action === "options") {
						if (!context.request.rawBody || !optionsRequestSchema.safeParse(body).success) {
							throw new EnrollmentBodyError(400);
						}
						context.body = await passkeys.registration.begin(token, origin);
						return;
					}
					const registration = parsePasskeyRegistration(body);
					if (!registration) throw new EnrollmentBodyError(400);
					await passkeys.registration.finish(token, origin, registration);
					context.status = 204;
				});
			} catch (error) {
				if (error instanceof EnrollmentBodyError) {
					context.status = error.status;
					context.body = { message: error.message };
					return;
				}
				const failure =
					error instanceof PasskeyRegistrationError ? error : new PasskeyRegistrationError("unavailable");
				if (failure.code === "unavailable") logger.error({ err: error }, "Passkey enrollment failed");
				context.status = registrationStatus[failure.code];
				context.body = { message: failure.message };
			}
		});
	}
	return router;
};
