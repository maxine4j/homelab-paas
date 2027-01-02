import {
	ingressNetworkSchema,
	uiPaasReleaseTracks,
	type UiGitRefresh,
	type UiTailscaleStatus,
	type UiTailscaleRecoveryRequest,
} from "@homelab-paas/shared-contracts";
import { bodyParser } from "@koa/bodyparser";
import Router from "@koa/router";
import type { Context, Middleware } from "koa";
import { z } from "zod";

import { ConfigEditError } from "../config/paas-config.ts";
import { SecretEditError } from "../config/secret-store.ts";
import type { IServiceSecrets } from "../config/service-secrets.ts";
import { GitRefreshError, type IGitRefreshService } from "../git/git-refresh-service.ts";
import type { ManagementSession } from "../ingress/auth/types.ts";
import {
	RedeployError,
	ServiceLifecycleError,
	type IServiceLifecycle,
	type IServiceRedeployer,
} from "../reconciler/reconciler-service.ts";
import type { IVersionDiscovery } from "../releases/version-discovery.ts";
import { UpdateLaunchError, type IUpdateLauncher } from "../update/update-launcher.ts";
import type { IUpdateStore } from "../update/update-store.ts";
import { logger } from "../util/logger.ts";
import type { IManagementCutover } from "./management-cutover.ts";
import { PaasUiError, type IPaasUiService } from "./paas-ui-service.ts";
import {
	createPasskeyEnrollmentRouter,
	readManagementSessionCookie,
	type PasskeyEnrollmentDependencies,
} from "./passkey-enrollment-router.ts";
import type { ManagementRequestState } from "./types.ts";

interface ManagementSessionVerifier {
	verifyManagementSession(token: string | undefined): ManagementSession | undefined;
}

class UiRequestError extends Error {
	constructor(
		readonly status: 400 | 413,
		message = "Invalid configuration request",
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}

const updatePath = "/cluster/update";
const releaseTrack = z.enum(uiPaasReleaseTracks).default("stable");
const updateRequest = z.strictObject({ image: z.string().regex(/^\S+$/), track: releaseTrack });
const invalidUpdateRequest = "Invalid control-plane update request";
const revision = z.string().min(1).max(128);
const authKey = z
	.string()
	.max(1024)
	.regex(/^\S+$/)
	.refine((key) => key !== "[redacted]" && !/\p{Cc}/u.test(key));
const gatewayRequests = {
	enable: z.strictObject({ revision }),
	enroll: z.strictObject({ revision, authKey }),
	"re-enroll": z.strictObject({ revision, authKey }),
};
const updateLaunchStatus = { active: 409, "recovery-required": 409, ineligible: 409, unavailable: 503 } as const;

/** Management API; configured sessions are verified even behind Envoy. */
export const createPaasUiRouter = (
	service: IPaasUiService,
	gitRefresh: IGitRefreshService,
	sessions?: ManagementSessionVerifier,
	managementOrigin?: () => string,
	redeploy?: IServiceRedeployer,
	secrets?: IServiceSecrets,
	lifecycle?: IServiceLifecycle,
	passkeys?: PasskeyEnrollmentDependencies,
	versions?: IVersionDiscovery,
	update?: Pick<IUpdateLauncher, "launch" | "history"> & Pick<IUpdateStore, "readLatest" | "release">,
	tailscale?: { getStatus(): UiTailscaleStatus },
	enrollment?: (revision: string, authKey: string | undefined, allowed: () => boolean) => Promise<void>,
	cutover?: IManagementCutover,
	recover?: (request: UiTailscaleRecoveryRequest, allowed: () => boolean) => Promise<boolean>,
): Router<ManagementRequestState> => {
	const router = new Router<ManagementRequestState>({ prefix: "/api/ui" });
	router.use(async (context, next) => {
		context.set("cache-control", "no-store");
		try {
			if (sessions) {
				const session = sessions.verifyManagementSession(readManagementSessionCookie(context));
				if (!session) {
					context.status = 401;
					context.body = { message: "A platform session is required" };
					return;
				}
				context.state.managementSession = session;
			}
			await next();
		} catch (error) {
			if (/^\/api\/ui\/cluster\/(?:tailscale|management-cutover|config)(?:\/|$)/.test(context.path))
				logger.error("Cluster configuration request failed");
			else logger.error({ err: error }, "Management API request failed");
			if (error instanceof UpdateLaunchError) {
				context.status = updateLaunchStatus[error.code];
				context.body =
					error.code === "unavailable"
						? { message: error.message }
						: { code: error.code, message: error.message, attemptId: error.attemptId };
				return;
			}
			context.status =
				error instanceof UiRequestError
					? error.status
					: error instanceof SecretEditError
						? error.kind === "invalid"
							? 400
							: error.kind === "conflict"
								? 409
								: error.kind === "not-found"
									? 404
									: 503
						: error instanceof ConfigEditError
							? error.kind === "invalid"
								? 400
								: error.kind === "conflict"
									? 409
									: 503
							: error instanceof RedeployError && error.kind === "paused"
								? 409
								: (error instanceof PaasUiError
											|| error instanceof ServiceLifecycleError
											|| error instanceof GitRefreshError
											|| error instanceof RedeployError)
									  && error.kind === "not-found"
									? 404
									: 503;
			context.body = {
				message:
					error instanceof UiRequestError
					|| error instanceof PaasUiError
					|| error instanceof ConfigEditError
					|| error instanceof GitRefreshError
					|| error instanceof RedeployError
					|| error instanceof ServiceLifecycleError
					|| error instanceof SecretEditError
						? error.message
						: "Cluster data is unavailable; retry shortly",
			};
		}
	});
	router.use(createPasskeyEnrollmentRouter(managementOrigin, passkeys).routes());
	for (const action of ["pause", "resume"] as const) {
		router.post(`/services/:serviceId/${action}`, async (context) => {
			if (
				context.get("origin") !== (managementOrigin?.() ?? `${context.protocol}://${context.host}`)
				|| context.get("x-paas-lifecycle") !== "1"
			) {
				context.status = 403;
				context.body = { message: "Pause and resume require a same-origin request" };
				return;
			}
			if (!lifecycle) throw new ServiceLifecycleError("unavailable", action);
			await lifecycle[action](context.params["serviceId"]!);
			context.status = 204;
		});
	}
	router.get("/services/:serviceId/secrets", async (context) => {
		if (!secrets) throw new SecretEditError("unavailable");
		context.body = await secrets.read(context.params["serviceId"]!);
	});
	const currentSession = (context: Context) =>
		sessions?.verifyManagementSession(readManagementSessionCookie(context));
	const guardedWrite: Middleware<ManagementRequestState> = async (context, next) => {
		if (!context.state.managementSession) {
			context.status = 401;
			return;
		}
		const origin = managementOrigin?.();
		if (!origin || context.get("origin") !== origin || context.get("x-paas-config") !== "1") {
			context.status = 403;
			return;
		}
		if (!context.is("application/json")) {
			context.status = 415;
			return;
		}
		await next();
	};
	const smallJson = bodyParser({
		enableTypes: ["json"],
		jsonLimit: "4kb",
		onError(error) {
			throw new UiRequestError("status" in error && error.status === 413 ? 413 : 400);
		},
	});
	if (tailscale) {
		const path = "/cluster/tailscale";
		router.get(path, (context) => {
			if (!context.state.managementSession) {
				context.status = 401;
				return;
			}
			context.body = tailscale.getStatus();
		});
		router.post(`${path}/re-enroll`, guardedWrite, smallJson, async (context) => {
			const request = gatewayRequests["re-enroll"].safeParse(context.request.body);
			if (!request.success) throw new UiRequestError(400);
			const allowed = () => Boolean(currentSession(context)) && context.get("origin") === managementOrigin?.();
			if (!allowed()) {
				context.status = 403;
				return;
			}
			if (!recover) throw new ConfigEditError("unavailable");
			context.status = (await recover(request.data, allowed)) ? 202 : 409;
		});
		for (const action of ["enable", "enroll"] as const) {
			router.post(`${path}/${action}`, guardedWrite, smallJson, async (context) => {
				const request = gatewayRequests[action].safeParse(context.request.body);
				if (!request.success) throw new UiRequestError(400);
				if (!enrollment) throw new ConfigEditError("unavailable");
				const key =
					"authKey" in request.data && typeof request.data.authKey === "string"
						? request.data.authKey
						: undefined;
				await enrollment(
					request.data.revision,
					key,
					() => Boolean(currentSession(context)) && context.get("origin") === managementOrigin?.(),
				);
				context.status = 202;
			});
		}
	}
	if (cutover) {
		router.post("/cluster/management-cutover/prepare", guardedWrite, smallJson, (context) => {
			const request = z.strictObject({ revision, network: ingressNetworkSchema }).safeParse(context.request.body);
			if (!request.success) throw new UiRequestError(400);
			const session = currentSession(context);
			if (!session || context.get("origin") !== managementOrigin?.()) {
				context.status = 403;
				return;
			}
			context.body = cutover.prepare(session, request.data.revision, request.data.network);
		});
		router.post("/cluster/management-cutover/apply", guardedWrite, smallJson, async (context) => {
			const request = z.strictObject({ attemptId: z.string().min(1).max(128) }).safeParse(context.request.body);
			if (!request.success) throw new UiRequestError(400);
			const handedOff = Promise.withResolvers<void>();
			context.res.once("finish", handedOff.resolve);
			context.res.once("close", handedOff.resolve);
			await cutover.apply(
				request.data.attemptId,
				() => (context.get("origin") === managementOrigin?.() ? currentSession(context) : undefined),
				() => (context.res.destroyed || context.res.writableFinished ? Promise.resolve() : handedOff.promise),
			);
			context.status = 202;
		});
	}
	router.put(
		"/services/:serviceId/secrets",
		async (context, next) => {
			if (
				context.get("origin") !== (managementOrigin?.() ?? `${context.protocol}://${context.host}`)
				|| context.get("x-paas-secrets") !== "1"
			) {
				context.status = 403;
				context.body = { message: "Secret edits require a same-origin request" };
				return;
			}
			if (!context.is("application/json")) {
				context.status = 415;
				context.body = { message: "Secret edits require JSON" };
				return;
			}
			await next();
		},
		bodyParser({
			enableTypes: ["json"],
			jsonLimit: "64kb",
			onError(error) {
				throw new UiRequestError("status" in error && error.status === 413 ? 413 : 400);
			},
		}),
		async (context) => {
			const result = z
				.strictObject({
					revision: z.string().min(1).max(256),
					changes: z
						.array(
							z.strictObject({
								name: z
									.string()
									.regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
									.refine((name) => !name.startsWith("PAAS_")),
								value: z.string().max(16384),
							}),
						)
						.min(1)
						.max(256),
				})
				.safeParse(context.request.body);
			if (!result.success) throw new SecretEditError("invalid");
			if (!secrets) throw new SecretEditError("unavailable");
			context.body = await secrets.update(context.params["serviceId"]!, result.data);
		},
	);
	router.post("/services/:serviceId/redeploy", async (context) => {
		if (
			context.get("origin") !== (managementOrigin?.() ?? `${context.protocol}://${context.host}`)
			|| context.get("x-paas-redeploy") !== "1"
		) {
			context.status = 403;
			context.body = { message: "Redeploy requires a same-origin request" };
			return;
		}
		if (!redeploy) throw new RedeployError("unavailable");
		await redeploy.redeploy(context.params["serviceId"]!);
		context.status = 204;
	});
	for (const path of ["/services/refresh", "/services/:serviceId/refresh"]) {
		router.post(path, async (context) => {
			if (
				context.get("origin") !== (managementOrigin?.() ?? `${context.protocol}://${context.host}`)
				|| context.get("x-paas-refresh") !== "1"
			) {
				context.status = 403;
				context.body = { message: "Git refresh requires a same-origin request" };
				return;
			}
			const serviceId = context.params["serviceId"];
			if (serviceId) {
				await gitRefresh.refreshOne(serviceId);
				context.body = { results: [{ serviceId, refreshed: true }] } satisfies UiGitRefresh;
			} else {
				context.body = { results: await gitRefresh.refreshAll() } satisfies UiGitRefresh;
			}
		});
	}
	router.get("/cluster", async (context) => {
		context.body = await service.getCluster();
	});
	if (versions) {
		router.get("/cluster/versions", async (context) => {
			const track = releaseTrack.safeParse(context.query["track"]);
			if (!track.success) throw new UiRequestError(400, "Invalid release track");
			context.body = await versions.discover(track.data);
		});
	}
	if (update) {
		router.use([updatePath, `${updatePath}/history`], async (context, next) => {
			if (!context.state.managementSession) {
				context.status = 401;
				context.body = { message: "A platform session is required" };
				return;
			}
			await next();
		});
		router.get(updatePath, async (context) => {
			const attempt = await update.readLatest();
			// Koa treats a null body as no content.
			context.type = "application/json";
			context.body = attempt ?? "null";
		});
		router.get(`${updatePath}/history`, async (context) => {
			context.body = await update.history();
		});
		router.post(
			updatePath,
			async (context, next) => {
				const origin = managementOrigin?.();
				if (!origin || context.get("origin") !== origin || context.get("x-paas-update") !== "1") {
					context.status = 403;
					context.body = { message: "Control-plane updates require a same-origin request" };
					return;
				}
				if (!context.is("application/json")) throw new UiRequestError(400, invalidUpdateRequest);
				await next();
			},
			bodyParser({
				enableTypes: ["json"],
				jsonLimit: "4kb",
				onError(cause) {
					throw new UiRequestError(400, invalidUpdateRequest, { cause });
				},
			}),
			async (context) => {
				const result = updateRequest.safeParse(context.request.body);
				if (!result.success) throw new UiRequestError(400, invalidUpdateRequest);
				const accepted = await update.launch(result.data.image, result.data.track);
				context.body = accepted;
				context.status = 202;
				context.res.once("finish", () => {
					void update.release(accepted.attemptId).catch((err: unknown) => {
						logger.error({ err, attemptId: accepted.attemptId }, "Could not release update helper");
					});
				});
			},
		);
	}
	router.get("/services/:serviceId/events", async (context) => {
		context.body = await service.getEvents(context.params["serviceId"]!);
	});
	router.put(
		"/cluster/config",
		async (context, next) => {
			if (
				context.get("origin") !== (managementOrigin?.() ?? `${context.protocol}://${context.host}`)
				|| context.get("x-paas-config") !== "1"
			) {
				context.status = 403;
				context.body = { message: "Configuration edits require a same-origin request" };
				return;
			}
			if (!context.is("application/json")) {
				context.status = 415;
				context.body = { message: "Configuration edits require JSON" };
				return;
			}
			await next();
		},
		bodyParser({
			enableTypes: ["json"],
			jsonLimit: "64kb",
			onError(error) {
				throw new UiRequestError("status" in error && error.status === 413 ? 413 : 400, undefined, {
					cause: error,
				});
			},
		}),
		async (context) => {
			const result = z
				.strictObject({
					revision: z.string().min(1).max(128),
					changes: z
						.array(z.strictObject({ path: z.string().min(1).max(128), value: z.json() }))
						.min(1)
						.max(128),
				})
				.safeParse(context.request.body);
			if (!result.success) {
				context.status = 400;
				context.body = { message: "Invalid configuration request" };
				return;
			}
			context.body = await service.updateConfig(result.data);
		},
	);
	router.get("/services", async (context) => {
		context.body = await service.listServices();
	});
	router.get("/services/:serviceId", async (context) => {
		context.body = await service.getService(context.params["serviceId"]!);
	});
	router.get("/services/:serviceId/resources/:resourceId", async (context) => {
		context.body = await service.getResource(context.params["serviceId"]!, context.params["resourceId"]!);
	});
	router.get("/services/:serviceId/resources/:resourceId/containers/:containerId/logs", async (context) => {
		context.body = await service.getLogs(
			context.params["serviceId"]!,
			context.params["resourceId"]!,
			context.params["containerId"]!,
		);
	});
	return router;
};
