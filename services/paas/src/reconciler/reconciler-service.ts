import type {
	DashboardResource,
	StaticResource,
	WebResource,
	WorkerResource,
	UiServiceEvent,
} from "@homelab-paas/shared-contracts";

import type { IPaasConfig } from "../config/paas-config.ts";
import type { IChangeBus } from "../events/change-bus.ts";
import type { GitFileSource } from "../git/types.ts";
import type { IReconciliationMetrics } from "../metrics/metrics-service.ts";
import { createLogger } from "../util/logger.ts";
import { DesiredInputError, type IDesiredInputs } from "./desired-inputs.ts";
import { EnvironmentResolutionError } from "./environment-resolver.ts";
import type { IEventDiagnostics } from "./event-diagnostics.ts";
import type { IIngressWithdrawal } from "./networking/networking-service.ts";
import type { IDashboardResourceReconciler } from "./resources/dashboard/types.ts";
import type { IStaticResourceReconciler } from "./resources/static/static-reconciler.ts";
import type { IWebResourceReconciler } from "./resources/web/web-reconciler.ts";
import type { IWorkerResourceReconciler } from "./resources/worker/worker-reconciler.ts";
import type { IServiceEventStore } from "./service-event-store.ts";
import type { IServicePauseService } from "./service-pause-service.ts";
import { serviceEventMessages } from "./types.ts";
import type { IReconcilerService, IReconciliationStateStore, ReconciliationState } from "./types.ts";

export interface IServiceRedeployer {
	/** Removed while queued resolves as a no-op. Unknown at admission or failed rollout rejects with RedeployError. */
	redeploy(serviceId: string): Promise<void>;
}

export interface IDeploymentQueue {
	/** Runs one lifecycle operation exclusively with deployments. Never enqueue another operation from inside it. */
	serialize(operation: () => Promise<void>): Promise<void>;
}

export interface IServiceLifecycle {
	/** Persists manual intent before shutdown, serialized with deployments. Throws ServiceLifecycleError. */
	pause(serviceId: string): Promise<void>;
	/** Explicitly clears pause and reconciles latest inputs. Failures remain eligible for normal retry. */
	resume(serviceId: string): Promise<void>;
}

export class ServiceLifecycleError extends Error {
	constructor(
		readonly kind: "not-found" | "unavailable",
		action: "pause" | "resume",
		options?: ErrorOptions,
	) {
		super(
			kind === "not-found"
				? "Service is not configured"
				: `Cannot ${action} service; inspect service status and events`,
			options,
		);
	}
}

export interface ITargetedReconciler extends IServiceRedeployer {
	/** Serialized reconciliation. A withdrawal discovered by refresh is processed immediately without deploying workloads. */
	reconcileOne(serviceId: string, withdrawal?: DesiredInputError): Promise<void>;
}

export class RedeployError extends Error {
	constructor(
		readonly kind: "not-found" | "unavailable" | "paused",
		options?: ErrorOptions,
	) {
		super(
			kind === "not-found"
				? "Service is not configured"
				: kind === "paused"
					? "Service is paused; resume it before redeploying"
					: "Cannot redeploy service; inspect service status and events",
			options,
		);
	}
}

export class ReconcilerService implements IReconcilerService, ITargetedReconciler, IServiceLifecycle, IDeploymentQueue {
	private readonly log = createLogger(ReconcilerService.name);
	private pending: Promise<void> = Promise.resolve();

	constructor(
		private readonly config: IPaasConfig,
		private readonly inputs: IDesiredInputs,
		private readonly web: IWebResourceReconciler,
		private readonly state: IReconciliationStateStore,
		private readonly now: () => number,
		private readonly worker: IWorkerResourceReconciler,
		private readonly events: IServiceEventStore,
		private readonly diagnostics: IEventDiagnostics,
		private readonly changes?: IChangeBus,
		private readonly metrics?: IReconciliationMetrics,
		private readonly staticResource?: IStaticResourceReconciler,
		private readonly suspension?: IServicePauseService,
		private readonly dashboards?: IDashboardResourceReconciler,
		private readonly ingress?: IIngressWithdrawal,
	) {}

	serialize(operation: () => Promise<void>): Promise<void> {
		const result = this.pending.then(operation);
		this.pending = result.catch(() => {});
		return result;
	}

	reconcile(): Promise<void> {
		return this.serialize(async () => {
			for (const [serviceId, source] of Object.entries(this.config.getServices())) {
				try {
					this.inputs.invalidate(serviceId);
					await this.reconcileService(serviceId, source);
				} catch (error) {
					await this.recordStateFailure(serviceId, error);
				}
			}
		});
	}

	reconcileOne(serviceId: string, withdrawal?: DesiredInputError): Promise<void> {
		return this.serialize(async () => {
			if (!this.config.hasService(serviceId)) return;
			const source = this.config.getServices()[serviceId]!;
			try {
				await this.reconcileService(serviceId, source, false, withdrawal);
			} catch (error) {
				await this.recordStateFailure(serviceId, error);
				throw error;
			}
		});
	}

	redeploy(serviceId: string): Promise<void> {
		if (!this.config.hasService(serviceId)) return Promise.reject(new RedeployError("not-found"));
		// The scheduler may already have dispatched this request behind a pause or orphan retirement.
		let removed = false;
		const unsubscribe = this.changes?.subscribe((change) => {
			if (change.desiredInputs && !this.config.hasService(serviceId)) removed = true;
		});
		return this.serialize(async () => {
			unsubscribe?.();
			if (removed || !this.config.hasService(serviceId)) return;
			const sources = this.config.getServices();
			if ((await this.state.read(serviceId))?.paused) throw new RedeployError("paused");
			try {
				this.inputs.invalidate(serviceId);
				await this.reconcileService(serviceId, sources[serviceId]!, true);
			} catch (cause) {
				throw new RedeployError("unavailable", { cause });
			}
		});
	}

	pause(serviceId: string): Promise<void> {
		return this.setPaused(serviceId, true);
	}

	resume(serviceId: string): Promise<void> {
		return this.setPaused(serviceId, false);
	}

	private setPaused(serviceId: string, paused: boolean): Promise<void> {
		const action = paused ? "pause" : "resume";
		return this.serialize(async () => {
			if (!this.config.hasService(serviceId)) throw new ServiceLifecycleError("not-found", action);
			try {
				const previous = await this.state.read(serviceId);
				// Before exposing routes again, finish any interrupted shutdown while pause still applies.
				if (!paused && previous?.paused) await this.enforcePause(serviceId, previous);
				await this.checkpoint(serviceId, {
					...previous,
					phase: previous?.phase ?? "ready",
					paused,
					failures: undefined,
					retryAt: undefined,
					error: undefined,
					deploymentStartedAt: undefined,
				});
				if (!paused) this.inputs.invalidate(serviceId);
				await this.reconcileService(serviceId, this.config.getServices()[serviceId]!);
				await this.recordEvent(serviceId, {
					timestamp: this.now(),
					level: "info",
					event: paused ? "service.paused" : "service.resumed",
					message: paused ? "Service paused manually" : "Service resumed manually",
				});
			} catch (cause) {
				throw new ServiceLifecycleError("unavailable", action, { cause });
			}
		});
	}

	private async enforcePause(serviceId: string, previous: ReconciliationState): Promise<void> {
		try {
			if (!this.suspension) throw new Error("Pause operations are unavailable");
			await this.suspension.enforce(serviceId);
			await this.checkpoint(serviceId, {
				...previous,
				paused: true,
				failures: undefined,
				retryAt: undefined,
				error: undefined,
			});
		} catch (error) {
			const failures = Math.min((previous.failures ?? 0) + 1, 1024);
			const retry = this.config.getReconciliationConfig();
			const retryAt =
				this.now()
				+ Math.min(retry.maxRetryBackoffSeconds, retry.retryBackoffSeconds * 2 ** Math.min(failures - 1, 30))
					* 1000;
			await this.checkpoint(serviceId, {
				...previous,
				paused: true,
				failures,
				retryAt,
				error: "Cannot fully pause service; shutdown will retry",
			});
			this.log.error({ err: error, serviceId }, "Cannot fully pause service; shutdown will retry");
			throw error;
		}
	}

	private async reconcileService(
		serviceId: string,
		source: GitFileSource,
		force = false,
		withdrawal?: DesiredInputError,
	): Promise<void> {
		const started = this.now();
		let previous: ReconciliationState | undefined;
		try {
			previous = await this.state.read(serviceId);
		} catch (error) {
			this.metrics?.reconciliation(serviceId, undefined, "failure", (this.now() - started) / 1000);
			throw error;
		}
		const backingOff = !force && (previous?.retryAt ?? 0) > this.now();
		if (backingOff && !withdrawal) return;
		if (previous?.paused && !withdrawal) {
			await this.enforcePause(serviceId, previous);
			return;
		}
		let outcome: "success" | "failure" = "failure";
		let desiredRevision = previous?.desiredRevision;
		let deploymentStartedAt = previous?.deploymentStartedAt;
		let message: string = serviceEventMessages.fetch;
		let resourceId: string | undefined;
		let image: string | undefined;
		let resourceContext: DashboardResource | WebResource | WorkerResource | StaticResource | undefined;
		const secrets: string[] = [];
		try {
			if (withdrawal) throw withdrawal;
			const desired = await this.inputs.read(serviceId);
			desiredRevision = desired.revision;
			if (previous?.desiredRevision !== desiredRevision) deploymentStartedAt = undefined;
			secrets.push(...desired.secrets);
			const resources = desired.resources;
			resourceId = undefined;
			resourceContext = undefined;
			image = undefined;
			if (previous?.desiredRevision !== desiredRevision)
				this.log.info(
					{ event: "reconciliation.revision", serviceId, revision: desiredRevision },
					"Detected new valid descriptor revision; reconciling resources",
				);
			message = serviceEventMessages.state;
			if (previous?.activeRevision !== desiredRevision) deploymentStartedAt ??= this.now();
			await this.checkpoint(serviceId, {
				desiredRevision,
				activeRevision: previous?.activeRevision,
				phase:
					previous?.phase === "ready" && previous.activeRevision === desiredRevision ? "ready" : "deploying",
				deploymentStartedAt,
				failures: previous?.desiredRevision === desiredRevision ? previous.failures : undefined,
				retryAt: previous?.retryAt,
			});
			if (
				(previous?.activeRevision !== desiredRevision && previous?.deploymentStartedAt === undefined)
				|| previous?.desiredRevision !== desiredRevision
			)
				await this.recordEvent(serviceId, {
					timestamp: this.now(),
					level: "info",
					event: "deployment.started",
					message: serviceEventMessages.started,
					revision: desiredRevision,
				});
			const charts: [string, DashboardResource][] = resources.flatMap(([id, resource]) =>
				resource.type === "dashboard" ? [[id, resource] as [string, DashboardResource]] : [],
			);
			if (this.dashboards) {
				message = serviceEventMessages.dashboard;
				await this.dashboards.reconcile({
					serviceId,
					revision: desiredRevision,
					source,
					dashboards: charts,
				});
				message = serviceEventMessages.state;
			} else if (charts.length) throw new Error("Dashboard reconciler is unavailable");
			let ingressFailure: string | undefined;
			for (const [id, resource] of resources) {
				if (
					(resource.type === "web" || resource.type === "static")
					&& resource.ingress?.network === "tailscale"
					&& !this.ingress?.isGatewayReady?.()
				)
					ingressFailure ??= "Tailscale workload ingress requires a verified gateway";

				if (resource.type === "dashboard") continue;
				resourceId = id;
				image = resource.type === "static" ? undefined : resource.image;
				resourceContext = resource;
				if (resource.type === "web") {
					message = serviceEventMessages.web;
					await this.web.reconcile({
						serviceId,
						resourceId: id,
						revision: desiredRevision,
						resource,
						...(force ? { force } : {}),
					});
				} else if (resource.type === "static") {
					message = serviceEventMessages.static;
					if (!this.staticResource) throw new Error("Static reconciler is unavailable");
					await this.staticResource.reconcile({
						serviceId,
						resourceId: id,
						revision: desiredRevision,
						source,
						resource,
						...(force ? { force } : {}),
					});
				} else {
					message = serviceEventMessages.worker;
					await this.worker.reconcile({
						serviceId,
						resourceId: id,
						revision: desiredRevision,
						resource,
						...(force ? { force } : {}),
					});
				}
			}
			resourceId = undefined;
			resourceContext = undefined;
			image = undefined;
			if (ingressFailure) {
				message = serviceEventMessages.ingress;
				throw new Error(ingressFailure);
			}
			message = serviceEventMessages.state;
			await this.checkpoint(serviceId, { desiredRevision, activeRevision: desiredRevision, phase: "ready" });
			const recovered = (previous?.failures ?? 0) > 0 || previous?.phase === "failed";
			if (recovered || previous?.activeRevision !== desiredRevision)
				await this.recordEvent(serviceId, {
					timestamp: this.now(),
					level: "info",
					event: recovered ? "reconciliation.recovered" : "deployment.succeeded",
					message: recovered ? serviceEventMessages.recovered : serviceEventMessages.ready,
					revision: desiredRevision,
				});
			if (recovered)
				this.log.info(
					{ event: "reconciliation.recovered", serviceId, revision: desiredRevision },
					"Service recovered; clearing retry backoff",
				);
			outcome = "success";
		} catch (failure) {
			let error = failure;
			if (failure instanceof DesiredInputError) {
				message = serviceEventMessages[failure.stage];
				desiredRevision = failure.revision ?? desiredRevision;
				if (previous?.desiredRevision !== desiredRevision) deploymentStartedAt = undefined;
				resourceId = failure.resourceId;
				error = failure.cause;
			}
			const retry = this.config.getReconciliationConfig();
			const failures = Math.min(
				(previous?.desiredRevision === desiredRevision ? (previous?.failures ?? 0) : 0) + 1,
				1024,
			);
			const delay =
				Math.min(
					retry.maxRetryBackoffSeconds,
					this.config.getReconciliationConfig().retryBackoffSeconds * 2 ** (failures - 1),
				) * 1000;
			const retryAt = this.now() + delay;
			await this.recordEvent(serviceId, {
				timestamp: this.now(),
				level: "error",
				event: "reconciliation.failed",
				message: this.diagnostics.summarize(error, secrets),
				diagnostics: this.diagnostics.describe(
					error,
					{
						operation: Object.entries(serviceEventMessages).find(([, value]) => value === message)?.[0],
						serviceId,
						source,
						resourceId,
						revision: desiredRevision,
						activeRevision: previous?.activeRevision,
						image,
						resource: resourceContext,
						force,
					},
					secrets,
				),
				...(message === serviceEventMessages.secrets && error instanceof EnvironmentResolutionError
					? { secretFailure: error.details }
					: {}),
				resourceId,
				revision: desiredRevision,
				failures,
				retryAt,
			});
			this.log.error(
				{ event: "reconciliation.failed", serviceId, failures, retryAt, err: error },
				`${message}; retry scheduled`,
			);
			await this.checkpoint(serviceId, {
				desiredRevision,
				activeRevision: previous?.activeRevision,
				...(previous?.paused ? { paused: true } : {}),
				phase:
					(message === serviceEventMessages.web || message === serviceEventMessages.worker)
					&& previous?.activeRevision !== desiredRevision
					&& deploymentStartedAt !== undefined
					&& this.now() - deploymentStartedAt < 300_000
						? "deploying"
						: "failed",
				deploymentStartedAt,
				error: message,
				failures,
				retryAt,
			});
			if (force) throw error;
		} finally {
			this.metrics?.reconciliation(serviceId, desiredRevision, outcome, (this.now() - started) / 1000);
		}
	}

	private async checkpoint(serviceId: string, next: ReconciliationState): Promise<void> {
		const previous = await this.state.read(serviceId);
		const identity = (state: ReconciliationState | undefined): string | undefined =>
			state && JSON.stringify(state, Object.keys(state).sort());
		if (identity(previous) === identity(next)) return;
		await this.state.write(serviceId, next);
		this.changes?.publish({ serviceId });
	}

	private async recordStateFailure(serviceId: string, error: unknown): Promise<void> {
		await this.recordEvent(serviceId, {
			timestamp: this.now(),
			level: "error",
			event: "reconciliation.state-failed",
			message: this.diagnostics.summarize(error, []),
			diagnostics: this.diagnostics.describe(error, { operation: "state", serviceId }, []),
		});
		this.log.error(
			{ event: "reconciliation.state-failed", serviceId, err: error },
			"Cannot persist reconciliation state; check platform state directory access",
		);
	}

	private async recordEvent(serviceId: string, event: UiServiceEvent): Promise<void> {
		this.changes?.publish({ serviceId, event });
		try {
			await this.events.append(serviceId, event);
			this.changes?.publish({ serviceId });
		} catch (error) {
			this.log.error(
				{ event: "service-events.append-failed", serviceId, err: error },
				"Cannot append service event; check platform event history and directory permissions",
			);
		}
	}
}
