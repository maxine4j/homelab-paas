import type { UiServiceEvent } from "@homelab-paas/shared-contracts";
import { expect, test, vi } from "vitest";

import { decodeDescriptorYaml } from "../config/paas-config.ts";
import { ChangeBus } from "../events/change-bus.ts";
import type { GitFile, GitFileSource } from "../git/types.ts";
import { testConfig } from "../util/test/config.ts";
import { captureLogs } from "../util/test/logs.ts";
import { DesiredInputs } from "./desired-inputs.ts";
import { EnvironmentResolver } from "./environment-resolver.ts";
import { EventDiagnostics } from "./event-diagnostics.ts";
import { ResourceRoutingPolicy } from "./networking/resource-routing-policy.ts";
import { ReconcilerService } from "./reconciler-service.ts";
import type { ReconciliationState } from "./types.ts";
import { serviceEventMessages } from "./types.ts";

const descriptor = {
	version: 1,
	metadata: { serviceId: "demo" },
	resources: { app: { type: "web", image: "app:1", ingress: { network: "internet", auth: false, port: 8080 } } },
};

test("pause is durable, blocks all reconciliation and redeploy, and resume reads the latest inputs", async () => {
	const f = fixture();
	await f.service.reconcile();
	await f.service.pause("demo");
	expect(f.states.get("demo")).toMatchObject({ paused: true, activeRevision: "rev" });
	expect(f.enforcePause).toHaveBeenCalledWith("demo");
	f.reconcile.mockClear();
	f.fetchFile.mockClear();
	f.fetchFile.mockResolvedValue({ revision: "new", content: JSON.stringify(descriptor) });
	const restarted = f.createService();
	await restarted.reconcile();
	await restarted.reconcileOne("demo");
	await expect(restarted.redeploy("demo")).rejects.toThrow("Service is paused");
	expect(f.reconcile).not.toHaveBeenCalled();
	expect(f.fetchFile).not.toHaveBeenCalled();
	await restarted.resume("demo");
	expect(f.states.get("demo")).toMatchObject({ activeRevision: "new", phase: "ready" });
	expect(f.states.get("demo")?.paused).toBeFalsy();
	expect(f.reconcile).toHaveBeenCalledWith(expect.objectContaining({ revision: "new" }));
});

test("failed pause retains intent and retries shutdown without fetching invalid desired inputs", async () => {
	const f = fixture();
	f.enforcePause.mockRejectedValueOnce(new Error("shutdown failed"));
	await expect(f.service.pause("demo")).rejects.toThrow("Cannot pause service");
	expect(f.states.get("demo")).toMatchObject({ paused: true, failures: 1, retryAt: 1000 });
	f.advance(1000);
	await f.service.reconcileOne("demo");
	expect(f.states.get("demo")).toMatchObject({ paused: true });
	expect(f.states.get("demo")?.retryAt).toBeUndefined();
	expect(f.fetchFile).not.toHaveBeenCalled();
	expect(f.enforcePause).toHaveBeenCalledTimes(2);
});

test("pause serializes behind deployment and cannot race queued automatic work", async () => {
	const f = fixture();
	let finish = () => {};
	f.reconcile.mockImplementationOnce(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
	);
	const running = f.service.reconcileOne("demo");
	await vi.waitFor(() => expect(f.reconcile).toHaveBeenCalledOnce());
	const pause = f.service.pause("demo");
	const hint = f.service.reconcileOne("demo");
	expect(f.enforcePause).not.toHaveBeenCalled();
	finish();
	await Promise.all([running, pause, hint]);
	expect(f.reconcile).toHaveBeenCalledOnce();
	expect(f.states.get("demo")?.paused).toBe(true);
	await expect(f.service.pause("missing")).rejects.toMatchObject({ kind: "not-found" });
	await expect(f.service.resume("missing")).rejects.toMatchObject({ kind: "not-found" });
});

test("static resources dispatch independently, checkpoint success and retry failures", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "static",
		content: JSON.stringify({
			...descriptor,
			resources: { site: { type: "static", path: "/dist", ingress: { network: "internet", auth: false } } },
		}),
	});
	await f.service.reconcile();
	expect(f.reconcileStatic).toHaveBeenCalledWith(
		expect.objectContaining({
			source: f.deps.services.demo,
			resourceId: "site",
			revision: "static",
			resource: expect.objectContaining({ type: "static", primary: true }),
		}),
	);
	expect(f.reconcileWorker).not.toHaveBeenCalled();
	expect(f.states.get("demo")).toMatchObject({ phase: "ready", activeRevision: "static" });
	f.reconcileStatic.mockRejectedValueOnce(new Error("disk failure"));
	await expect(f.service.redeploy("demo")).rejects.toThrow();
	expect(f.states.get("demo")).toMatchObject({ failures: 1, retryAt: 1000 });
});

test("publishes dashboards before workload reconciliation and completes dashboard-only services without workloads", async () => {
	const f = fixture();
	const order: string[] = [];
	f.reconcileDashboards.mockImplementation(async () => {
		order.push("dashboards");
	});
	f.reconcile.mockImplementation(async () => {
		order.push("web");
	});
	f.fetchFile.mockResolvedValue({
		revision: "mixed",
		content: JSON.stringify({
			...descriptor,
			resources: {
				app: { type: "web", image: "app:1", ingress: { network: "internet", auth: false, port: 8080 } },
				overview: { type: "dashboard", title: "Overview", path: "dashboards/overview.json" },
			},
		}),
	});
	await f.service.reconcile();
	expect(order).toEqual(["dashboards", "web"]);
	expect(f.reconcileDashboards).toHaveBeenCalledWith(
		expect.objectContaining({
			serviceId: "demo",
			revision: "mixed",
			source: f.deps.services.demo,
			dashboards: [["overview", { type: "dashboard", title: "Overview", path: "dashboards/overview.json" }]],
		}),
	);
	expect(f.states.get("demo")).toMatchObject({ phase: "ready", activeRevision: "mixed" });

	order.length = 0;
	f.reconcile.mockClear();
	f.fetchFile.mockResolvedValue({
		revision: "charts-only",
		content: JSON.stringify({
			...descriptor,
			resources: { overview: { type: "dashboard", title: "Overview", path: "dashboards/overview.json" } },
		}),
	});
	await f.service.reconcile();
	expect(f.reconcile).not.toHaveBeenCalled();
	expect(f.reconcileWorker).not.toHaveBeenCalled();
	expect(f.reconcileStatic).not.toHaveBeenCalled();
	expect(f.states.get("demo")).toMatchObject({ phase: "ready", activeRevision: "charts-only" });

	f.reconcileDashboards.mockRejectedValueOnce(new Error("disk failure"));
	await expect(f.service.redeploy("demo")).rejects.toThrow();
	expect(f.states.get("demo")).toMatchObject({ failures: 1 });
});

test("targeted observation reconciles only the selected service and reuses desired inputs", async () => {
	const f = fixture();
	const service = f.createService({ ...f.deps.services, other: f.deps.services.demo });
	for (let i = 0; i < 3; i++) await service.reconcileOne("demo");
	expect(f.fetchFile).toHaveBeenCalledTimes(1);
	expect(f.reconcile).toHaveBeenCalledTimes(3);
	expect(f.fetchFile).toHaveBeenCalledWith("demo", f.deps.services.demo);
	expect(f.states.has("other")).toBe(false);
});

test("an invalid newer input clears the previous revision's deployment grace window", async () => {
	const f = fixture();
	f.states.set("demo", {
		desiredRevision: "old",
		activeRevision: "active",
		phase: "deploying",
		deploymentStartedAt: 0,
	});
	f.fetchFile.mockResolvedValue({ revision: "new", content: "invalid descriptor" });
	f.advance(300000);
	await f.service.reconcileOne("demo");
	expect(f.states.get("demo")).toMatchObject({ phase: "failed", desiredRevision: "new" });
	expect(f.states.get("demo")?.deploymentStartedAt).toBeUndefined();
});

test("targeted checkpoint failures retain diagnostics and propagate for scheduler recovery", async () => {
	const f = fixture();
	f.deps.state.read = vi.fn(async () => {
		throw new Error("checkpoint unavailable");
	});
	await expect(f.service.reconcileOne("demo")).rejects.toThrow("checkpoint unavailable");
	expect(f.appendEvent).toHaveBeenCalledWith(
		"demo",
		expect.objectContaining({ event: "reconciliation.state-failed" }),
	);
});

test("stable successful reconciliation emits no checkpoint change notifications", async () => {
	const f = fixture();
	await f.service.reconcile();
	const receive = vi.fn();
	f.bus.subscribe(receive);
	for (let pass = 0; pass < 3; pass++) await f.service.reconcile();
	expect(receive).not.toHaveBeenCalled();
});

test("missing secrets across resources are all named in a persistent event directing users to Secrets", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			...descriptor,
			resources: {
				app: { ...descriptor.resources.app, env: [{ name: "FIRST", secret: true }] },
				jobs: {
					type: "worker",
					image: "jobs:1",
					healthcheckPort: 8080,
					env: [{ name: "SECOND", secret: true }],
				},
			},
		}),
	});
	await f.service.reconcile();
	expect(f.appendEvent).toHaveBeenCalledWith(
		"demo",
		expect.objectContaining({
			message: expect.stringMatching(/Secrets.*FIRST, SECOND/),
			secretFailure: expect.objectContaining({ missingVariables: ["FIRST", "SECOND"] }),
		}),
	);
	expect(f.reconcile).not.toHaveBeenCalled();
});

test("redeploy bypasses backoff for only the selected service and forces unchanged workloads", async () => {
	const f = fixture();
	f.states.set("demo", { phase: "ready", activeRevision: "rev", desiredRevision: "rev", retryAt: 9999 });
	await f.service.redeploy("demo");
	expect(f.fetchFile).toHaveBeenCalledTimes(1);
	expect(f.reconcile).toHaveBeenCalledWith(expect.objectContaining({ serviceId: "demo", force: true }));
	expect(f.states.get("demo")).toMatchObject({ phase: "ready" });
	await expect(f.service.redeploy("toString")).rejects.toThrow("Service is not configured");
	expect(f.fetchFile).toHaveBeenCalledTimes(1);
});

test("redeploy validates secrets before touching containers and reports deployment failure", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			...descriptor,
			resources: { app: { ...descriptor.resources.app, env: [{ name: "TOKEN", secret: true }] } },
		}),
	});
	await expect(f.service.redeploy("demo")).rejects.toThrow("Cannot redeploy service");
	expect(f.reconcile).not.toHaveBeenCalled();
	expect(f.states.get("demo")).toMatchObject({ phase: "failed", error: serviceEventMessages.secrets });
});

test("redeploy forces web and worker resources without reconciling another service", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			...descriptor,
			resources: { ...descriptor.resources, jobs: { type: "worker", image: "jobs:1", healthcheckPort: 9090 } },
		}),
	});
	const service = f.createService({ ...f.deps.services, other: f.deps.services.demo });
	await service.redeploy("demo");
	expect(f.fetchFile).toHaveBeenCalledTimes(1);
	expect(f.reconcileWorker).toHaveBeenCalledWith(expect.objectContaining({ serviceId: "demo", force: true }));
	f.reconcile.mockRejectedValueOnce(new Error("secret-canary"));
	await expect(service.redeploy("demo")).rejects.toThrow("Cannot redeploy service");
	expect(f.states.get("demo")).toMatchObject({ phase: "failed", error: serviceEventMessages.web });
});

test("removal cancels a redeploy waiting for the deployment queue even if the service is re-added", async () => {
	const f = fixture();
	const services: Record<string, GitFileSource> = { ...f.deps.services };
	const reconciler = f.createService(services);
	const blocked = Promise.withResolvers<void>();
	const cleanup = reconciler.serialize(() => blocked.promise);
	const forced = reconciler.redeploy("demo");
	delete services["demo"];
	f.bus.publish({ desiredInputs: true });
	services["demo"] = f.deps.services.demo;
	f.bus.publish({ desiredInputs: true });
	blocked.resolve();
	await Promise.all([cleanup, forced]);
	expect(f.fetchFile).not.toHaveBeenCalled();
	await reconciler.redeploy("demo");
	expect(f.reconcile).toHaveBeenCalledTimes(1);
});

test("orphan retirement and deployment cannot interleave, including on failed retirement", async () => {
	const f = fixture();
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<void>();
	f.reconcile.mockImplementationOnce(() => {
		started.resolve();
		return finish.promise;
	});
	const running = f.service.redeploy("demo");
	await started.promise;
	const retire = vi.fn(async () => {
		expect(f.reconcile).toHaveBeenCalledTimes(1);
		throw new Error("retirement failed");
	});
	const cleanup = f.service.serialize(retire);
	const retry = f.service.redeploy("demo");
	await Promise.resolve();
	expect(retire).not.toHaveBeenCalled();
	finish.resolve();
	await expect(cleanup).rejects.toThrow("retirement failed");
	await Promise.all([running, retry]);
	expect(f.reconcile).toHaveBeenCalledTimes(2);
});

test("redeploy queues behind an active reconciliation pass", async () => {
	const f = fixture();
	let finish = () => {};
	f.reconcile.mockImplementationOnce(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
	);
	const running = f.service.reconcile();
	await vi.waitFor(() => expect(f.reconcile).toHaveBeenCalledTimes(1));
	const forced = f.service.redeploy("demo");
	expect(f.fetchFile).toHaveBeenCalledTimes(1);
	finish();
	await Promise.all([running, forced]);
	expect(f.reconcile).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }));
});

function fixture() {
	let time = 0;
	const states = new Map<string, ReconciliationState>();
	const fetchFile = vi.fn(async (): Promise<GitFile> => ({ revision: "rev", content: JSON.stringify(descriptor) }));
	const reconcile = vi.fn(async () => {});
	const reconcileWorker = vi.fn(async () => {});
	const reconcileStatic = vi.fn(async () => {});
	const reconcileDashboards = vi.fn(async () => {});
	const enforcePause = vi.fn(async (_id: string) => {});
	const readSecrets = vi.fn(async (): Promise<string | undefined> => undefined);
	const appendEvent = vi.fn(async (_serviceId: string, _event: UiServiceEvent) => {});
	const bus = new ChangeBus();
	const reconciliation = vi.fn();
	const resolveHostPath = vi.fn(async (): Promise<string | undefined> => undefined);
	const deps = {
		services: { demo: { remote: "local", descriptorPath: "/repo/demo.sd.yaml" } },
		retry: { retryBackoffSeconds: 1, maxRetryBackoffSeconds: 4 },
		git: { fetchFile },
		decode: decodeDescriptorYaml,
		web: { type: "web" as const, lifecycle: "deployment" as const, reconcile },
		state: {
			async read(id: string) {
				return states.get(id);
			},
			async write(id: string, state: ReconciliationState) {
				states.set(id, state);
			},
		},
		now: () => time,
	};
	const createService = (services: Record<string, GitFileSource> = deps.services) => {
		const config = testConfig({
			services: services,
			reconciliation: deps.retry,
			dns: { digitalOcean: { apiToken: "secret" } },
		});
		return new ReconcilerService(
			config,
			new DesiredInputs(
				new ResourceRoutingPolicy(),
				config,
				deps.git,
				deps.decode,
				new EnvironmentResolver("/etc/paas/env", readSecrets, { resolve: resolveHostPath }),
			),
			deps.web,
			deps.state,
			deps.now,
			{ type: "worker", lifecycle: "deployment", reconcile: reconcileWorker },
			{ append: appendEvent, list: async () => [] },
			new EventDiagnostics(config),
			bus,
			{ reconciliation },
			{ reconcile: reconcileStatic },
			{ enforce: enforcePause },
			{ reconcile: reconcileDashboards },
		);
	};
	return {
		deps,
		bus,
		reconciliation,
		states,
		fetchFile,
		reconcile,
		reconcileWorker,
		reconcileStatic,
		reconcileDashboards,
		enforcePause,
		readSecrets,
		appendEvent,
		resolveHostPath,
		createService,
		service: createService(),
		advance(ms: number) {
			time += ms;
		},
	};
}

test("measures actual reconciliation attempts with their revision, failures and duration, excluding backoff", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({ revision: "a".repeat(40), content: JSON.stringify(descriptor) });
	f.reconcile.mockImplementation(async () => {
		f.advance(500);
	});
	await f.service.reconcile();
	expect(f.reconciliation).toHaveBeenLastCalledWith("demo", "a".repeat(40), "success", 0.5);
	f.reconcile.mockRejectedValueOnce(new Error("failure"));
	await f.service.reconcile();
	expect(f.reconciliation).toHaveBeenLastCalledWith("demo", "a".repeat(40), "failure", 0);
	await f.service.reconcile();
	expect(f.reconciliation).toHaveBeenCalledTimes(2);
});

test("publishes deployment start before readiness waits; unchanged health passes do not claim another deployment", async () => {
	const f = fixture();
	const changes: unknown[] = [];
	let startedBeforeReadiness = false;
	f.bus.subscribe((change) => changes.push(change));
	f.reconcile.mockImplementationOnce(async () => {
		startedBeforeReadiness = changes.some(
			(change) => (change as { event?: UiServiceEvent }).event?.event === "deployment.started",
		);
	});
	await f.service.reconcile();
	expect(startedBeforeReadiness).toBe(true);
	const started = changes.filter(
		(change) => (change as { event?: UiServiceEvent }).event?.event === "deployment.started",
	).length;
	await f.service.reconcile();
	expect(
		changes.filter((change) => (change as { event?: UiServiceEvent }).event?.event === "deployment.started"),
	).toHaveLength(started);
});

test("deploys web and worker tags from each fetched descriptor commit", async () => {
	const f = fixture();
	for (const revision of ["a".repeat(40), "b".repeat(40)]) {
		f.fetchFile.mockResolvedValue({
			revision,
			content: JSON.stringify({
				...descriptor,
				resources: {
					app: { ...descriptor.resources.app, image: "app:${COMMIT_ID:7}" },
					jobs: { type: "worker", image: "jobs:${COMMIT_ID:9}", healthcheckPort: 8080 },
				},
			}),
		});
		await f.service.reconcile();
		expect(f.reconcile).toHaveBeenLastCalledWith(
			expect.objectContaining({
				revision,
				resource: expect.objectContaining({ image: `app:${revision.slice(0, 7)}` }),
			}),
		);
		expect(f.reconcileWorker).toHaveBeenLastCalledWith(
			expect.objectContaining({
				revision,
				resource: expect.objectContaining({ image: `jobs:${revision.slice(0, 9)}` }),
			}),
		);
	}
});

test("invalid image variables preserve active workloads before any resource reconciliation", async () => {
	const f = fixture();
	await f.service.reconcile();
	f.reconcile.mockClear();
	f.fetchFile.mockResolvedValue({
		revision: "b".repeat(40),
		content: JSON.stringify({
			...descriptor,
			resources: {
				...descriptor.resources,
				jobs: { type: "worker", image: "jobs:${UNKNOWN:7}", healthcheckPort: 8080 },
			},
		}),
	});
	await f.service.reconcile();
	expect(f.reconcile).not.toHaveBeenCalled();
	expect(f.reconcileWorker).not.toHaveBeenCalled();
	expect(f.states.get("demo")).toMatchObject({
		activeRevision: "rev",
		phase: "failed",
		error: serviceEventMessages.descriptor,
	});
});

test("includes missing secret names and the actual host file in persisted failure events", async () => {
	const f = fixture();
	f.resolveHostPath.mockResolvedValue("/srv/config/env/demo.env");
	f.readSecrets.mockResolvedValue("PRESENT=private-value\n");
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			...descriptor,
			resources: {
				app: {
					...descriptor.resources.app,
					env: [
						{ name: "PRESENT", secret: true },
						{ name: "TOKEN", secret: true },
						{ name: "PASSWORD", secret: true },
					],
				},
			},
		}),
	});
	await f.service.reconcile();
	expect(f.appendEvent).toHaveBeenCalledWith(
		"demo",
		expect.objectContaining({
			resourceId: "app",
			secretFailure: {
				reason: "missing-variables",
				filePath: "/etc/paas/env/demo.env",
				hostFilePath: "/srv/config/env/demo.env",
				missingVariables: ["TOKEN", "PASSWORD"],
			},
		}),
	);
	expect(JSON.stringify(f.appendEvent.mock.calls)).not.toContain("private-value");
	expect(f.reconcile).not.toHaveBeenCalled();
});

test("records redacted deployment error context before persistence and live delivery", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			...descriptor,
			resources: { app: { ...descriptor.resources.app, env: [{ name: "TOKEN", secret: true }] } },
		}),
	});
	f.readSecrets.mockResolvedValue("TOKEN=private-value");
	f.reconcile.mockRejectedValue(
		new Error("Cannot start private-value", { cause: new Error("Docker HTTP 500: permission denied") }),
	);
	const changes: unknown[] = [];
	f.bus.subscribe((change) => {
		changes.push(change);
	});
	await f.service.reconcile();
	const failure = f.appendEvent.mock.calls.find(([, event]) => event.level === "error")?.[1];
	expect(failure?.diagnostics).toContain("Docker HTTP 500: permission denied");
	expect(failure?.diagnostics).toContain('"image": "app:1"');
	expect(failure?.diagnostics).toContain('"operation": "web"');
	expect(JSON.stringify([failure, changes])).not.toContain("private-value");
});

test("records useful early fetch failures while masking URL credentials and platform credentials", async () => {
	const f = fixture();
	f.fetchFile.mockRejectedValue(new Error("Git failed https://user:password@host/repo: HTTP 403 secret"));
	await f.service.reconcile();
	const event = f.appendEvent.mock.calls.at(-1)?.[1];
	expect(event?.diagnostics).toContain("HTTP 403");
	expect(event?.diagnostics).toContain("Git failed");
	expect(event?.diagnostics).toContain("/repo/demo.sd.yaml");
	expect(event?.diagnostics).not.toContain("user:password");
	expect(event?.diagnostics).not.toContain("403 secret");
});

test.each(["fetch", "descriptor", "capabilities", "secrets", "web", "worker"] as const)(
	"records safe %s failures with retry metadata, then recovery without unchanged-poll noise",
	async (stage) => {
		const f = fixture();
		if (stage === "fetch") f.fetchFile.mockRejectedValueOnce(new Error("raw-secret"));
		if (stage === "descriptor") f.fetchFile.mockResolvedValueOnce({ revision: "rev", content: "invalid" });
		if (stage === "capabilities")
			f.fetchFile.mockResolvedValueOnce({
				revision: "rev",
				content: JSON.stringify({
					...descriptor,
					resources: { db: { type: "postgres", image: "postgres:17" } },
				}),
			});
		if (stage === "secrets")
			f.fetchFile.mockResolvedValueOnce({
				revision: "rev",
				content: JSON.stringify({
					...descriptor,
					resources: { app: { ...descriptor.resources.app, env: [{ name: "TOKEN", secret: true }] } },
				}),
			});
		if (stage === "web") f.reconcile.mockRejectedValueOnce(new Error("raw-secret"));
		if (stage === "worker") {
			f.fetchFile.mockResolvedValueOnce({
				revision: "rev",
				content: JSON.stringify({
					...descriptor,
					resources: { app: { type: "worker", image: "app:1", healthcheckPort: 8080 } },
				}),
			});
			f.reconcileWorker.mockRejectedValueOnce(new Error("raw-secret"));
		}
		await f.service.reconcile();
		expect(f.appendEvent).toHaveBeenCalledWith(
			"demo",
			expect.objectContaining({
				timestamp: 0,
				level: "error",
				event: "reconciliation.failed",
				failures: 1,
				retryAt: 1000,
			}),
		);
		const [, failure] = f.appendEvent.mock.calls.find(([, event]) => event.event === "reconciliation.failed") ?? [];
		expect(failure?.message).toBe(JSON.parse(failure!.diagnostics!).error.message);
		expect(JSON.stringify(failure)).not.toContain("raw-secret");
		if (["secrets", "web", "worker"].includes(stage)) expect(failure).toMatchObject({ resourceId: "app" });
		const callsBeforeRetry = f.appendEvent.mock.calls.length;
		await f.service.reconcile();
		expect(f.appendEvent).toHaveBeenCalledTimes(callsBeforeRetry);
		f.advance(1000);
		await f.service.reconcile();
		expect(f.appendEvent).toHaveBeenLastCalledWith(
			"demo",
			expect.objectContaining({ event: "reconciliation.recovered", level: "info", timestamp: 1000 }),
		);
		const calls = f.appendEvent.mock.calls.length;
		await f.service.reconcile();
		expect(f.appendEvent).toHaveBeenCalledTimes(calls);
	},
);

test("promotes a specific redacted worker failure to the event headline", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValueOnce({
		revision: "rev",
		content: JSON.stringify({
			...descriptor,
			resources: { jobs: { type: "worker", image: "app:1", healthcheckPort: 8080 } },
		}),
	});
	f.reconcileWorker.mockRejectedValueOnce(new Error("Worker readiness failed: private health check did not pass"));
	await f.service.reconcile();
	expect(f.appendEvent).toHaveBeenCalledWith(
		"demo",
		expect.objectContaining({
			event: "reconciliation.failed",
			message: "Worker readiness failed: private health check did not pass",
			resourceId: "jobs",
		}),
	);
});

test("records state failures even when checkpoint storage is unavailable", async () => {
	const f = fixture();
	f.deps.state.read = vi.fn(async () => {
		throw new Error("raw-secret");
	});
	await f.service.reconcile();
	expect(f.reconciliation).toHaveBeenCalledWith("demo", undefined, "failure", 0);
	expect(f.appendEvent).toHaveBeenCalledWith(
		"demo",
		expect.objectContaining({
			event: "reconciliation.state-failed",
			level: "error",
			message: "raw-[redacted]",
		}),
	);
	expect(JSON.stringify(f.appendEvent.mock.calls)).not.toContain("raw-secret");
});

test("retains deployment diagnostics and events when writing the failed checkpoint also fails", async () => {
	const f = fixture();
	f.states.set("demo", { desiredRevision: "rev", activeRevision: "rev", phase: "ready" });
	f.reconcile.mockRejectedValue(new Error("original-deployment-error"));
	const write = f.deps.state.write;
	f.deps.state.write = async (id, state) => {
		if (state.phase === "failed") throw new Error("checkpoint-error");
		await write(id, state);
	};
	const capture = captureLogs();
	try {
		await f.service.reconcile();
	} finally {
		capture.restore();
	}
	expect(f.appendEvent.mock.calls.map(([, event]) => event.event)).toEqual([
		"reconciliation.failed",
		"reconciliation.state-failed",
	]);
	expect(capture.lines.map((line) => JSON.parse(line))).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				event: "reconciliation.failed",
				err: expect.objectContaining({ message: "original-deployment-error" }),
			}),
			expect.objectContaining({
				event: "reconciliation.state-failed",
				err: expect.objectContaining({ message: "checkpoint-error" }),
			}),
		]),
	);
});

test("event persistence failure is logged and does not prevent deployment or other services", async () => {
	const f = fixture();
	f.appendEvent.mockRejectedValue(new Error("event storage unavailable"));
	const logs = captureLogs();
	try {
		await f.service.reconcile();
	} finally {
		logs.restore();
	}
	expect(f.states.get("demo")?.phase).toBe("ready");
	expect(logs.lines.map((line) => JSON.parse(line))).toEqual(
		expect.arrayContaining([expect.objectContaining({ event: "service-events.append-failed" })]),
	);
});

test("fetches a committed descriptor, validates it and reconciles actual state on every poll", async () => {
	const f = fixture();
	await f.service.reconcile();
	await f.service.reconcile();
	expect(f.fetchFile).toHaveBeenCalledWith("demo", f.deps.services.demo);
	expect(f.reconcile).toHaveBeenCalledTimes(2);
	expect(f.reconcile).toHaveBeenCalledWith({
		serviceId: "demo",
		resourceId: "app",
		revision: "rev",
		resource: expect.objectContaining({ image: "app:1" }),
	});
	expect(f.states.get("demo")).toEqual({ desiredRevision: "rev", activeRevision: "rev", phase: "ready" });
});

test("accepts surge and passes it to the web reconciler", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "surge",
		content: JSON.stringify({
			...descriptor,
			resources: { app: { ...descriptor.resources.app, rolloutStrategy: "surge" } },
		}),
	});
	await f.service.reconcile();
	expect(f.reconcile).toHaveBeenCalledWith(
		expect.objectContaining({ resource: expect.objectContaining({ rolloutStrategy: "surge" }) }),
	);
	expect(f.states.get("demo")).toEqual({ desiredRevision: "surge", activeRevision: "surge", phase: "ready" });
});

test("normalizes single-web implicit primary and passes independent multiple web resources", async () => {
	const f = fixture();
	await f.service.reconcile();
	expect(f.reconcile).toHaveBeenLastCalledWith(
		expect.objectContaining({ resource: expect.objectContaining({ primary: true }) }),
	);
	f.fetchFile.mockResolvedValue({
		revision: "multi",
		content: JSON.stringify({
			...descriptor,
			resources: {
				app: { ...descriptor.resources.app, primary: false },
				admin: { ...descriptor.resources.app, primary: true },
			},
		}),
	});
	await f.service.reconcile();
	expect(f.reconcile).toHaveBeenLastCalledWith(
		expect.objectContaining({ resourceId: "admin", resource: expect.objectContaining({ primary: true }) }),
	);
	expect(f.reconcile.mock.calls).toHaveLength(3);
});

test("resolves secrets again on unchanged Git polls and passes mounts and limits", async () => {
	const f = fixture();
	const volumes = [{ hostPath: "/mnt/media", mountPath: "/data", readOnly: true }];
	const limits = { cpus: 0.5, memoryMiB: 256 };
	f.fetchFile.mockResolvedValue({
		revision: "rev",
		content: JSON.stringify({
			...descriptor,
			resources: {
				app: {
					...descriptor.resources.app,
					volumes,
					limits,
					env: [
						{ name: "TOKEN", secret: true },
						{ name: "PLAIN", value: "literal" },
					],
				},
			},
		}),
	});
	f.readSecrets.mockResolvedValue("TOKEN=first-secret\nUNUSED=ignored");
	await f.service.reconcile();
	f.readSecrets.mockResolvedValue("TOKEN=second-secret");
	await f.service.reconcile();
	expect(f.readSecrets).toHaveBeenCalledTimes(2);
	expect(f.reconcile.mock.calls).toEqual([
		[
			expect.objectContaining({
				resource: expect.objectContaining({
					volumes,
					limits,
					env: [
						{ name: "TOKEN", value: "first-secret" },
						{ name: "PLAIN", value: "literal" },
					],
				}),
			}),
		],
		[
			expect.objectContaining({
				resource: expect.objectContaining({
					volumes,
					limits,
					env: [
						{ name: "TOKEN", value: "second-secret" },
						{ name: "PLAIN", value: "literal" },
					],
				}),
			}),
		],
	]);
	expect(f.states.get("demo")).toEqual({ desiredRevision: "rev", activeRevision: "rev", phase: "ready" });
});

test.each([
	undefined,
	"OTHER=secret-value-canary",
	"TOKEN='secret-value-canary",
	"TOKEN=secret-value-canary\nTOKEN=another",
])("secret failure preserves active deployment before invoking rollout: %j", async (content) => {
	const f = fixture();
	await f.service.reconcile();
	f.reconcile.mockClear();
	f.fetchFile.mockResolvedValue({
		revision: "changed",
		content: JSON.stringify({
			...descriptor,
			resources: { app: { ...descriptor.resources.app, env: [{ name: "TOKEN", secret: true }] } },
		}),
	});
	f.readSecrets.mockResolvedValue(content);
	const capture = captureLogs();
	try {
		await f.service.reconcile();
	} finally {
		capture.restore();
	}
	expect(f.reconcile).not.toHaveBeenCalled();
	expect(f.states.get("demo")).toMatchObject({
		desiredRevision: "changed",
		activeRevision: "rev",
		phase: "failed",
		error: "Cannot resolve application secrets; check the service env file and required variable names",
	});
	expect(JSON.stringify([...f.states])).not.toContain("TOKEN");
	expect(capture.lines.join("")).not.toContain("secret-value-canary");
});

test("reconciles web resources with the default authenticated tailnet policy", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "private",
		content: JSON.stringify({
			...descriptor,
			resources: { app: { ...descriptor.resources.app, ingress: { port: 8080 } } },
		}),
	});
	await f.service.reconcile();
	expect(f.reconcile).toHaveBeenCalledWith(
		expect.objectContaining({
			resource: expect.objectContaining({ ingress: { network: "tailscale", auth: true, port: 8080 } }),
		}),
	);
});

test("validates the entire descriptor before invoking a resource reconciler", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "bad",
		content: JSON.stringify({ ...descriptor, resources: { ...descriptor.resources, db: { type: "postgres" } } }),
	});
	await f.service.reconcile();
	expect(f.reconcile).not.toHaveBeenCalled();
	expect(f.states.get("demo")).toMatchObject({ desiredRevision: "bad", phase: "failed" });
});

test.each([
	{ worker: { type: "worker", image: "worker:1", healthcheckPort: 9090, egress: ["other"] } },
	{ ...descriptor.resources, db: { type: "postgres", image: "postgres:17" } },
	{ ...descriptor.resources, queue: { type: "rabbitmq", image: "rabbitmq:4" } },
	{},
	{ app: { ...descriptor.resources.app, replicas: 2 } },
	{ app: { ...descriptor.resources.app, egress: ["other"] } },
])("rejects unsupported runtime capabilities before changing any workloads: %j", async (resources) => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({ revision: "unsupported", content: JSON.stringify({ ...descriptor, resources }) });
	await f.service.reconcile();
	expect(f.reconcile).not.toHaveBeenCalled();
	expect(f.states.get("demo")).toMatchObject({ desiredRevision: "unsupported", phase: "failed" });
});

test.each([false, true])("reconciles worker replicas with optional web resource: web=%j", async (withWeb) => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "workers",
		content: JSON.stringify({
			...descriptor,
			resources: {
				...(withWeb ? descriptor.resources : {}),
				jobs: {
					type: "worker",
					image: "jobs:1",
					healthcheckPort: 9090,
					replicas: 3,
					env: [{ name: "TOKEN", secret: true }],
				},
				other: { type: "worker", image: "other:1", healthcheckPort: 9091 },
			},
		}),
	});
	f.readSecrets.mockResolvedValue("TOKEN=worker-secret");
	await f.service.reconcile();
	expect(f.reconcile).toHaveBeenCalledTimes(withWeb ? 1 : 0);
	expect(f.reconcileWorker).toHaveBeenCalledTimes(2);
	expect(f.reconcileWorker).toHaveBeenCalledWith(
		expect.objectContaining({
			resourceId: "jobs",
			resource: expect.objectContaining({ replicas: 3, env: [{ name: "TOKEN", value: "worker-secret" }] }),
		}),
	);
	expect(f.states.get("demo")).toEqual({ desiredRevision: "workers", activeRevision: "workers", phase: "ready" });
});

test("resolves every worker secret before changing a web resource", async () => {
	const f = fixture();
	f.fetchFile.mockResolvedValue({
		revision: "workers",
		content: JSON.stringify({
			...descriptor,
			resources: {
				...descriptor.resources,
				jobs: {
					type: "worker",
					image: "jobs:1",
					healthcheckPort: 9090,
					env: [{ name: "TOKEN", secret: true }],
				},
			},
		}),
	});
	await f.service.reconcile();
	expect(f.reconcile).not.toHaveBeenCalled();
	expect(f.reconcileWorker).not.toHaveBeenCalled();
	expect(f.states.get("demo")).toMatchObject({ phase: "failed", error: expect.stringContaining("secrets") });
});

test("Git failures preserve active state, sanitize errors and do not prevent other services", async () => {
	const f = fixture();
	await f.service.reconcile();
	f.fetchFile.mockRejectedValue(new Error("SECRET"));
	const services = { ...f.deps.services, other: { remote: "repo", descriptorPath: "other.sd.yaml" } };
	await f.createService(services).reconcile();
	expect(f.fetchFile).toHaveBeenCalledTimes(3);
	expect(f.reconcile).toHaveBeenCalledTimes(1);
	expect(f.states.get("demo")).toMatchObject({ activeRevision: "rev", desiredRevision: "rev", phase: "failed" });
	expect(JSON.stringify([...f.states])).not.toContain("SECRET");
});

test("logs changed revisions, retry schedules and recovery without logging unchanged passes", async () => {
	const f = fixture();
	const capture = captureLogs();
	try {
		await f.service.reconcile();
		await f.service.reconcile();
		f.fetchFile.mockRejectedValueOnce(new Error("SECRET"));
		await f.service.reconcile();
		await f.service.reconcile();
		f.advance(1000);
		await f.service.reconcile();
	} finally {
		capture.restore();
	}
	const records = capture.lines.map((line) => JSON.parse(line));
	expect(records.map(({ event }) => event)).toEqual([
		"reconciliation.revision",
		"reconciliation.failed",
		"reconciliation.recovered",
	]);
	expect(records.at(1)).toMatchObject({ serviceId: "demo", failures: 1, retryAt: 1000 });
	expect(records.at(1).err).toMatchObject({ message: "SECRET", stack: expect.stringContaining("SECRET") });
});

test("persists deploying before mutation and applies bounded exponential retries across restarts", async () => {
	const f = fixture();
	f.reconcile.mockImplementation(async () => {
		expect(f.states.get("demo")?.phase).toBe("deploying");
		throw new Error("SECRET");
	});
	await f.service.reconcile();
	for (const delay of [1000, 2000, 4000, 4000]) {
		expect(f.states.get("demo")?.retryAt).toBe(f.deps.now() + delay);
		const calls = f.fetchFile.mock.calls.length;
		const restarted = f.createService();
		await restarted.reconcile();
		expect(f.fetchFile).toHaveBeenCalledTimes(calls);
		f.advance(delay);
		await restarted.reconcile();
	}
	f.reconcile.mockResolvedValue();
	f.advance(4000);
	await f.service.reconcile();
	expect(f.states.get("demo")).toEqual({ desiredRevision: "rev", activeRevision: "rev", phase: "ready" });
});

test.each(["web", "worker"])(
	"keeps out-of-sync %s deployments deploying for five minutes across restarts",
	async (type) => {
		const f = fixture();
		f.states.set("demo", { desiredRevision: "old", activeRevision: "old", phase: "ready" });
		if (type === "worker") {
			f.fetchFile.mockResolvedValue({
				revision: "rev",
				content: JSON.stringify({
					...descriptor,
					resources: { app: { type: "worker", image: "app:1", healthcheckPort: 8080 } },
				}),
			});
		}
		const deploy = type === "web" ? f.reconcile : f.reconcileWorker;
		deploy.mockRejectedValue(new Error("image not published yet"));
		await f.service.reconcile();
		expect(f.states.get("demo")).toMatchObject({
			phase: "deploying",
			activeRevision: "old",
			deploymentStartedAt: 0,
			failures: 1,
			retryAt: 1000,
		});
		await f.createService().reconcile();
		expect(deploy).toHaveBeenCalledTimes(1);
		f.advance(299_999);
		await f.createService().reconcile();
		expect(f.states.get("demo")).toMatchObject({ phase: "deploying", deploymentStartedAt: 0, failures: 2 });
		f.advance(2000);
		await f.createService().reconcile();
		expect(f.states.get("demo")).toMatchObject({ phase: "failed", deploymentStartedAt: 0, failures: 3 });
		deploy.mockResolvedValue();
		f.advance(4000);
		await f.createService().reconcile();
		expect(f.states.get("demo")).toEqual({ desiredRevision: "rev", activeRevision: "rev", phase: "ready" });
	},
);

test("initial deployment expires at exactly five minutes and a newer revision gets a fresh window", async () => {
	const f = fixture();
	f.reconcile.mockRejectedValue(new Error("waiting for CI"));
	await f.service.reconcile();
	expect(f.states.get("demo")).toMatchObject({ phase: "deploying", deploymentStartedAt: 0 });
	f.advance(300_000);
	await f.service.reconcile();
	expect(f.states.get("demo")).toMatchObject({ phase: "failed", deploymentStartedAt: 0 });
	f.fetchFile.mockResolvedValue({ revision: "newer", content: JSON.stringify(descriptor) });
	f.advance(2000);
	await f.service.reconcile();
	expect(f.states.get("demo")).toMatchObject({ phase: "deploying", deploymentStartedAt: 302_000, failures: 1 });
	f.reconcile.mockResolvedValue();
	f.advance(1000);
	await f.service.reconcile();
	expect(f.states.get("demo")).toEqual({ desiredRevision: "newer", activeRevision: "newer", phase: "ready" });
});

test("a current revision health failure is immediately failed", async () => {
	const f = fixture();
	await f.service.reconcile();
	f.reconcile.mockRejectedValue(new Error("unhealthy"));
	await f.service.reconcile();
	expect(f.states.get("demo")).toMatchObject({ phase: "failed", activeRevision: "rev", desiredRevision: "rev" });
});

test("concurrent entry points serialize Git fetches and deployments", async () => {
	const f = fixture();
	let release = () => {};
	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});
	f.reconcile.mockImplementationOnce(async () => blocked);
	const first = f.service.reconcile();
	const second = f.service.reconcile();
	await vi.waitFor(() => expect(f.reconcile).toHaveBeenCalledTimes(1));
	expect(f.fetchFile).toHaveBeenCalledTimes(1);
	release();
	await Promise.all([first, second]);
	expect(f.reconcile).toHaveBeenCalledTimes(2);
});
