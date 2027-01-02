import { extname } from "node:path";

import Router from "@koa/router";

import { logger } from "../util/logger.ts";
import type { Frontend } from "./frontend-service.ts";
import { UiUnavailableError } from "./frontend-service.ts";

const frontendPath = /^(?!\/api(?:\/|$)).*/;

export function createFrontendRouter(frontend: Frontend): Router {
	const router = new Router();
	router.get(frontendPath, async (context) => {
		const rawPath = context.originalUrl.split("?").at(0) ?? "/";
		let path: string;
		try {
			path = decodeURIComponent(rawPath);
		} catch {
			context.status = 400;
			return;
		}
		try {
			const result = await frontend.resolve(path);
			const asset = rawPath.startsWith("/assets/") || rawPath.startsWith("/auth-assets/");
			if (result.kind === "missing" || result.path === "login.html" || (asset && result.path !== path.slice(1))) {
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
			} else if (asset) {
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
