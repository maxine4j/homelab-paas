import { extname } from "node:path";

import Router from "@koa/router";

import { logger } from "../util/logger.ts";
import type { Frontend } from "./frontend-service.ts";
import { UiUnavailableError } from "./frontend-service.ts";

const frontendPath = /^(?!\/api(?:\/|$)).*/;

/** Pass the configured auth authority when serving chooser assets on the TLS listener. */
export function createFrontendRouter(frontend: Frontend, authAuthority?: () => string): Router {
	const router = new Router();
	router.get(frontendPath, async (context) => {
		const authority = authAuthority?.();
		const host = context.get("host");
		const onAuthHost =
			authority !== undefined && host.split(":").at(0)?.toLowerCase() === authority.split(":").at(0);
		const rawPath = context.originalUrl.split("?").at(0) ?? "/";
		if (onAuthHost && (host !== authority || !rawPath.startsWith("/assets/"))) {
			context.status = 404;
			return;
		}
		let path: string;
		try {
			path = decodeURIComponent(rawPath);
		} catch {
			context.status = 400;
			return;
		}
		try {
			const result = await frontend.resolve(path);
			if (
				result.kind === "missing"
				|| result.path === "login.html"
				|| (onAuthHost && result.path !== path.slice(1))
			) {
				context.status = 404;
				return;
			}
			context.body = Buffer.from(result.content);
			context.type =
				result.path === "manifest.webmanifest"
					? "application/manifest+json"
					: extname(result.path) || "application/octet-stream";
			context.status = 200;
			if (result.path === "manifest.webmanifest" || result.path.startsWith("pwa/")) {
				context.set("cache-control", "private, no-cache");
			} else if (path.startsWith("/assets/")) {
				context.set("cache-control", "public, max-age=31536000, immutable");
			}
		} catch (error) {
			logger.error({ operation: "serve_ui", err: error }, "UI content is unavailable");
			context.status = 500;
			context.body = {
				statusCode: 500,
				error: "Internal Server Error",
				message: error instanceof UiUnavailableError ? error.message : "Internal Server Error",
			};
		}
	});
	router.all(frontendPath, (context) => {
		context.status = 405;
		context.set("allow", "GET, HEAD");
	});
	return router;
}
