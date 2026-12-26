import { timingSafeEqual } from "node:crypto";

import Router from "@koa/router";

import { createLogger } from "../util/logger.ts";
import type { ITargetDiscovery } from "./target-discovery.ts";

/** Mount only on the private metrics listener. */
export const createDiscoveryRouter = (discovery: ITargetDiscovery, token: string): Router => {
	const router = new Router();
	const log = createLogger("target-discovery");
	const credential = Buffer.from(`Bearer ${token}`);
	router.get("/discovery/metrics", async (ctx) => {
		ctx.set("Cache-Control", "no-store");
		const candidate = Buffer.from(ctx.get("Authorization"));
		if (candidate.length !== credential.length || !timingSafeEqual(candidate, credential)) {
			ctx.set("WWW-Authenticate", "Bearer");
			ctx.status = 401;
			return;
		}
		try {
			ctx.body = await discovery.listTargets();
		} catch (err) {
			log.error({ err }, "Cannot discover workload metrics targets");
			ctx.status = 503;
			ctx.body = "Discovery unavailable";
		}
	});
	return router;
};
