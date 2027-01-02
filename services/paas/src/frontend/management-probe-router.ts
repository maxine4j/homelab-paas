import { bodyParser } from "@koa/bodyparser";
import Router from "@koa/router";
import { z } from "zod";

import type { ManagementSession } from "../ingress/auth/types.ts";
import { managementProbePath, type PlatformHttp } from "../ingress/platform-http.ts";
import type { PlatformIngress } from "../ingress/types.ts";
import type { IManagementCutover } from "./management-cutover.ts";
import { readManagementSessionCookie } from "./passkey-enrollment-router.ts";

const probeRequest = z.strictObject({ attemptId: z.string().min(1).max(128) });

export const createManagementProbeRouter = (
	http: PlatformHttp,
	ingress: () => PlatformIngress,
	verify: (token: string | undefined) => ManagementSession | undefined,
	cutover: IManagementCutover,
): Router => {
	const router = new Router();
	router.use(managementProbePath, async (ctx, next) => {
		ctx.set("cache-control", "no-store");
		ctx.vary("Origin");
		const origin = ingress().management?.origin;
		if (ctx.url !== managementProbePath || !http.probe(ctx.req) || !origin || ctx.get("origin") !== origin) {
			ctx.status = 403;
			return;
		}
		ctx.set("access-control-allow-origin", origin);
		ctx.set("access-control-allow-credentials", "true");
		try {
			await next();
		} catch (error) {
			ctx.status =
				typeof error === "object" && error !== null && "status" in error && error.status === 413 ? 413 : 400;
		}
	});
	router.options(managementProbePath, (ctx) => {
		ctx.vary("Access-Control-Request-Method");
		ctx.vary("Access-Control-Request-Headers");
		if (
			ctx.get("access-control-request-method") !== "POST"
			|| ctx.get("access-control-request-headers").toLowerCase() !== "content-type"
		) {
			ctx.status = 403;
			return;
		}
		ctx.set("access-control-allow-methods", "POST");
		ctx.set("access-control-allow-headers", "Content-Type");
		ctx.status = 204;
	});
	router.post(
		managementProbePath,
		async (ctx, next) => {
			if (!ctx.is("application/json")) {
				ctx.status = 415;
				return;
			}
			await next();
		},
		bodyParser({ enableTypes: ["json"], jsonLimit: "4kb" }),
		(ctx) => {
			const session = verify(readManagementSessionCookie(ctx));
			const acceptingProbe = http.probe(ctx.req);
			if (!session || !acceptingProbe) {
				ctx.status = 403;
				return;
			}
			const result = probeRequest.safeParse(ctx.request.body);
			ctx.status = !result.success
				? 400
				: cutover.prove(result.data.attemptId, session, ctx.get("origin"), acceptingProbe)
					? 204
					: 409;
		},
	);
	return router;
};
