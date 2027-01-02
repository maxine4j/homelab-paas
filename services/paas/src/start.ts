import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import acme from "acme-client";
import Koa from "koa";
import { nanoid } from "nanoid";

import { createBootstrapStatusRouter } from "./bootstrap/bootstrap-status-router.ts";
import { FileConfigStore } from "./config/config-store.ts";
import { PaasConfig, decodeDescriptorYaml } from "./config/paas-config.ts";
import { SecretStore } from "./config/secret-store.ts";
import { ServiceSecrets } from "./config/service-secrets.ts";
import { DockerClient } from "./docker/docker-client.ts";
import { DockerEventClient } from "./docker/docker-event-client.ts";
import { DockerEventWatcher } from "./docker/docker-event-watcher.ts";
import { DockerHostPathResolver } from "./docker/docker-host-path-resolver.ts";
import { DockerLogClient } from "./docker/docker-log-client.ts";
import { DockerLogService } from "./docker/docker-log-service.ts";
import { DockerService } from "./docker/docker-service.ts";
import {
	DockerTelemetryCertificates,
	telemetryDirectory,
	telemetryServiceId,
} from "./docker/docker-telemetry-certificates.ts";
import { createDockerTelemetryListener, dockerTelemetryPort } from "./docker/docker-telemetry-listener.ts";
import { NodeDockerTransport } from "./docker/docker-transport.ts";
import { OpenSslTelemetryIssuer } from "./docker/openssl-telemetry-issuer.ts";
import { ScraperNetworking } from "./docker/scraper-networking.ts";
import { EnvoyClient } from "./envoy/envoy-client.ts";
import { EnvoyDocker, envoyDrainSeconds } from "./envoy/envoy-docker.ts";
import { EnvoyReconciler } from "./envoy/envoy-reconciler.ts";
import { EnvoyService } from "./envoy/envoy-service.ts";
import { NodeEnvoyTransport } from "./envoy/envoy-transport.ts";
import { ChangeBus } from "./events/change-bus.ts";
import { CachedPaasUiService } from "./frontend/cached-paas-ui-service.ts";
import { createFrontendRouter } from "./frontend/frontend-router.ts";
import { FrontendService } from "./frontend/frontend-service.ts";
import { DirectoryUiFiles } from "./frontend/frontend-store.ts";
import { ManagementCutover } from "./frontend/management-cutover.ts";
import { createManagementProbeRouter } from "./frontend/management-probe-router.ts";
import { ManagementRefreshService } from "./frontend/management-refresh-service.ts";
import { ManagementStateTask } from "./frontend/management-state-task.ts";
import { createPaasUiRouter } from "./frontend/paas-ui-router.ts";
import { PaasUiService, type IPaasUiService } from "./frontend/paas-ui-service.ts";
import {
	readManagementSessionCookie,
	type PasskeyEnrollmentDependencies,
} from "./frontend/passkey-enrollment-router.ts";
import { UiLiveService } from "./frontend/ui-live-service.ts";
import { UiWebSocket } from "./frontend/ui-websocket.ts";
import { GitClient } from "./git/git-client.ts";
import { GitRefreshService } from "./git/git-refresh-service.ts";
import { GitService } from "./git/git-service.ts";
import { NodeGitTransport } from "./git/git-transport.ts";
import { HealthHistoryService } from "./health/health-history-service.ts";
import { HealthHistoryStore } from "./health/health-history-store.ts";
import { ResourceHealthService } from "./health/resource-health-service.ts";
import { createAuthorizationRouter, createAuthRouter } from "./ingress/auth/auth-router.ts";
import { AuthService, authorizeWorkload } from "./ingress/auth/auth-service.ts";
import { JwtClient } from "./ingress/auth/jwt-client.ts";
import { GitHubOauth2Provider } from "./ingress/auth/oauth-provider/github.ts";
import { PasskeyAttempts } from "./ingress/auth/passkey-attempts.ts";
import { PasskeyAuthentication, type IPasskeyAuthentication } from "./ingress/auth/passkey-authentication.ts";
import { PasskeyLoginRateLimit } from "./ingress/auth/passkey-login-rate-limit.ts";
import { PasskeyRegistration } from "./ingress/auth/passkey-registration.ts";
import { PasskeyStore } from "./ingress/auth/passkey-store.ts";
import { PasskeyWebAuthn } from "./ingress/auth/passkey-webauthn.ts";
import { DigitalOceanIngressDnsClient } from "./ingress/dns/digitalocean-ingress-dns-client.ts";
import { IngressDnsPolicy } from "./ingress/dns/ingress-dns-policy.ts";
import { IngressDnsReconciler } from "./ingress/dns/ingress-dns-reconciler.ts";
import { IngressDnsSnapshotReader } from "./ingress/dns/ingress-dns-snapshot-reader.ts";
import { IngressDnsStore } from "./ingress/dns/ingress-dns-store.ts";
import { PublicIngressClient } from "./ingress/dns/public-ingress-client.ts";
import { managementHostname } from "./ingress/ingress-hostnames.ts";
import { InternetIngressProxy } from "./ingress/internet-ingress-proxy.ts";
import { PlatformAdmission } from "./ingress/platform-admission.ts";
import { PlatformHttp } from "./ingress/platform-http.ts";
import { selectPlatformIngress, validIngressReturn } from "./ingress/platform-ingress.ts";
import { hasPublishedInternetRoutes } from "./ingress/public-routing-intent.ts";
import { AcmeAccountStore } from "./ingress/tls/acme-account-store.ts";
import { AcmeClient } from "./ingress/tls/acme-client.ts";
import { ingressCertificateDomains, TlsCertProvisionService } from "./ingress/tls/cert-provision-service.ts";
import { TlsCertRenewalTask } from "./ingress/tls/cert-renewal-task.ts";
import { FileCertificateStore } from "./ingress/tls/certificate-store.ts";
import { DigitalOceanDnsAcmeChallengeProvider } from "./ingress/tls/dns-challenge/digitalocean-dns-challenge-provider.ts";
import type { PlatformAuthority } from "./ingress/types.ts";
import { createDiscoveryRouter } from "./metrics/discovery-router.ts";
import { createMetricsMiddleware, createMetricsRouter } from "./metrics/metrics-router.ts";
import { MetricsService } from "./metrics/metrics-service.ts";
import { TargetDiscovery } from "./metrics/target-discovery.ts";
import { RuntimeObservations } from "./observation/runtime-observations.ts";
import { DeploymentProgress } from "./reconciler/deployment-progress.ts";
import { DeploymentContainers } from "./reconciler/deployment/deployment-containers.ts";
import { DeploymentService } from "./reconciler/deployment/deployment-service.ts";
import { RecreateDeploymentStrategy } from "./reconciler/deployment/strategy/recreate-deployment-strategy.ts";
import { SurgeDeploymentStrategy } from "./reconciler/deployment/strategy/surge-deployment-strategy.ts";
import { WorkerDeploymentStrategy } from "./reconciler/deployment/strategy/worker-deployment-strategy.ts";
import { DesiredInputs } from "./reconciler/desired-inputs.ts";
import { DriftAudit } from "./reconciler/drift-audit.ts";
import { EnvironmentResolver } from "./reconciler/environment-resolver.ts";
import { EventDiagnostics } from "./reconciler/event-diagnostics.ts";
import { EndpointsStore } from "./reconciler/networking/endpoints-store.ts";
import { NetworkingService } from "./reconciler/networking/networking-service.ts";
import { ResourceRoutingPolicy } from "./reconciler/networking/resource-routing-policy.ts";
import { OrphanCleanup } from "./reconciler/orphan-cleanup.ts";
import { ReconcilerService } from "./reconciler/reconciler-service.ts";
import { ReconciliationScheduler } from "./reconciler/reconciliation-scheduler.ts";
import { ReconciliationStore } from "./reconciler/reconciliation-store.ts";
import { ResourceSpecification } from "./reconciler/resource-specification.ts";
import {
	DashboardPublicationStore,
	DashboardResourceReconciler,
} from "./reconciler/resources/dashboard/dashboard-reconciler.ts";
import { StaticResourceReconciler } from "./reconciler/resources/static/static-reconciler.ts";
import { WebResourceReconciler } from "./reconciler/resources/web/web-reconciler.ts";
import { WorkerResourceReconciler } from "./reconciler/resources/worker/worker-reconciler.ts";
import { ServiceEventStore } from "./reconciler/service-event-store.ts";
import { ServicePauseService } from "./reconciler/service-pause-service.ts";
import type { DescriptorDecoder } from "./reconciler/types.ts";
import { GithubReleaseSource } from "./releases/github-release-source.ts";
import { VersionDiscovery } from "./releases/version-discovery.ts";
import { createStaticRouter } from "./static/static-router.ts";
import { StaticService } from "./static/static-service.ts";
import { StaticStore } from "./static/static-store.ts";
import { ResourceStatusService } from "./status/resource-status-service.ts";
import { FileSystemKeyValueStore } from "./store/file-system-store.ts";
import { InternalCleanup } from "./store/internal-cleanup.ts";
import {
	envoyAdminSocketPath,
	authSocket,
	InternalStorage,
	platformSocket,
	staticSocket,
} from "./store/internal-storage.ts";
import {
	authDatabasePath,
	dashboardDirectory,
	envoyDirectory,
	ingressTlsDirectory,
	platformDirectory,
	secretDirectory,
	servicesDirectory,
	tlsDirectory,
} from "./store/platform-paths.ts";
import { ServiceStorage } from "./store/service-storage.ts";
import { TailscaleDocker } from "./tailscale/tailscale-docker.ts";
import { TailscaleEnrollment } from "./tailscale/tailscale-enrollment.ts";
import { TailscaleReconciler } from "./tailscale/tailscale-reconciler.ts";
import { gatewayDirectory, TailscaleStorage } from "./tailscale/tailscale-storage.ts";
import { PeriodicTaskRunner } from "./task/periodic.ts";
import type { StartOptions } from "./types.ts";
import { BootstrapStore } from "./update/bootstrap-store.ts";
import { UpdateLauncher } from "./update/update-launcher.ts";
import { UpdateStore } from "./update/update-store.ts";
import * as staticFiles from "./util/file.ts";
import { atomicWriteFile, chmod, lstat, mkdir, readFileBytes, readFile, rm, type FileWriter } from "./util/file.ts";
import { createHealthCheckRouter, probe } from "./util/healthcheck.ts";
import type { Lifecycle } from "./util/lifecycle.ts";
import { createRequestLogger, logger, withLogContext } from "./util/logger.ts";
import { sleep } from "./util/sleep.ts";

export async function start(lifecycle: Lifecycle, options: StartOptions = {}): Promise<void> {
	const changes = new ChangeBus();
	const config = new PaasConfig(new FileConfigStore(readFile, atomicWriteFile), process.env, changes);
	await config.load();
	const decodeDescriptor: DescriptorDecoder = (content, serviceId, revision, baseDomain, beforeExpansion) =>
		decodeDescriptorYaml(
			content,
			serviceId,
			revision,
			baseDomain ?? config.getIngressConfig().baseDomain,
			beforeExpansion,
		);
	const storage = new InternalStorage(staticFiles);
	await storage.initialize();
	const discoveryTokenPath = `${platformDirectory}/metrics-discovery.token`;
	let discoveryToken = await readFile(discoveryTokenPath);
	if (discoveryToken === undefined) {
		discoveryToken = randomBytes(32).toString("base64url");
		await atomicWriteFile(discoveryTokenPath, discoveryToken, { mode: 0o600 });
	}
	if (discoveryToken.length !== 43 || /[^\w-]/.test(discoveryToken)) {
		throw new Error("Invalid metrics discovery credential");
	}
	let serviceSnapshots: IPaasUiService["listServices"] = async () => [];
	const metrics = new MetricsService(config.getClusterId(), config.getBuildRevision(), () => serviceSnapshots());
	const secureWrite: FileWriter = async (path, content) => {
		await storage.use(async () => {
			await mkdir(dirname(path), { recursive: true, mode: 0o700 });
			await atomicWriteFile(path, content, { mode: 0o600 });
		});
	};
	const remove = async (path: string): Promise<void> => {
		await rm(path, { force: true });
	};
	const telemetryCertificates = new DockerTelemetryCertificates(
		telemetryDirectory,
		new OpenSslTelemetryIssuer(),
		readFile,
		secureWrite,
		Date.now,
	);
	let telemetryCredentials = await telemetryCertificates.refresh();
	const telemetryTransport = new NodeDockerTransport(
		{ socketPath: "/var/run/docker.sock", timeoutMs: 4_000, maxResponseBytes: 4 * 1024 * 1024 },
		sleep,
	);
	const telemetry = createDockerTelemetryListener(telemetryCredentials, telemetryTransport);
	lifecycle.registerShutdownHandler(
		() =>
			new Promise<void>((resolve) => {
				telemetry.close(() => resolve());
				telemetry.closeAllConnections();
			}),
	);
	telemetry.listen(dockerTelemetryPort, "0.0.0.0");
	await once(telemetry, "listening");
	telemetry.on("error", (err) => logger.error({ err }, "Docker telemetry listener failed"));
	const specification = new ResourceSpecification(() => telemetryCredentials.clientFingerprint);
	const state = new ServiceStorage(servicesDirectory, staticFiles, storage);
	const store = new ReconciliationStore(state);
	const events = new ServiceEventStore(state);
	const endpoints = new EndpointsStore(state, () => state.listServices(), store);
	const dockerTransport = new NodeDockerTransport(
		{
			socketPath: "/var/run/docker.sock",
			timeoutMs: 120_000,
			maxResponseBytes: 16 * 1024 * 1024,
		},
		sleep,
	);
	const dockerClient = new DockerClient(dockerTransport);
	const scraperNetworking = new ScraperNetworking(dockerClient, config);
	lifecycle.registerShutdownHandler(() => scraperNetworking.stop());
	const hostPaths = new DockerHostPathResolver(dockerClient, config.getClusterId());
	const docker = new DockerService(dockerClient, config, scraperNetworking, hostPaths, discoveryToken);
	const envoyTransport = new NodeEnvoyTransport(
		{
			directory: envoyDirectory,
			adminSocketPath: envoyAdminSocketPath,
			timeoutMs: 2000,
			maxResponseBytes: 16 * 1024 * 1024,
		},
		sleep,
		storage,
	);
	const envoyDocker = new EnvoyDocker(
		dockerClient,
		hostPaths,
		config.getClusterId(),
		async () =>
			(await Promise.all(Object.keys(config.getServices()).map((id) => docker.inspectServiceNetwork(id)))).filter(
				(network) => network !== null,
			),
		createHash("sha256")
			.update(await readFileBytes(`${envoyDirectory}/envoy.yaml`))
			.digest("hex"),
		() => envoyTransport.isReady(),
		options.envoyImage,
	);
	const dockerLogs = new DockerLogService(docker, new DockerLogClient(dockerTransport), config);
	const internetProxy = new InternetIngressProxy(dirname(staticSocket("internet")));
	lifecycle.registerShutdownHandler(() => internetProxy.stop());
	const envoy = new EnvoyService(
		new EnvoyClient(
			envoyTransport,
			sleep,
			// Check immediately and after each second of Envoy's configured drain.
			{ attempts: 30, intervalMs: 1000, drainAttempts: envoyDrainSeconds + 1 },
		),
		config,
		internetProxy,
		async (publicIngress: boolean) => {
			if (confirmedPublicIngress === publicIngress) return;
			confirmedPublicIngress = undefined;
			await envoyDocker.ensure({ publicIngress });
			confirmedPublicIngress = publicIngress;
			gatewayHint();
		},
	);
	let confirmedPublicIngress: boolean | undefined;
	await envoy.bootstrap();
	let gatewayStarted = false;
	const dnsHint = () => {
		if (gatewayStarted) ingressDns.trigger();
	};
	const platformAdmission = new PlatformAdmission();
	const selectPlatform = (routes: Parameters<typeof selectPlatformIngress>[1]) =>
		selectPlatformIngress(config, routes);
	const secureIngress = Boolean(config.getTlsConfig());
	const networking = new NetworkingService(
		endpoints,
		envoy,
		dnsHint,
		secureIngress ? { admission: platformAdmission, select: selectPlatform } : undefined,
	);
	const gatewayDocker = new TailscaleDocker(
		dockerClient,
		hostPaths,
		config.getClusterId(),
		gatewayDirectory,
		options.tailscaleCoordinator,
		options.tailscaleImage,
	);
	const enrollment = new TailscaleEnrollment(
		gatewayDocker,
		new TailscaleStorage(staticFiles, gatewayDirectory, process.geteuid!(), config.getClusterId()),
		config.getClusterId(),
		Date.now,
		() => authStore.getSetupStatus() === "incomplete",
	);
	const tailscale = new TailscaleReconciler(
		config,
		gatewayDocker,
		enrollment,
		networking,
		sleep,
		Date.now,
		() => networking.tailnetServices().forEach((serviceId) => scheduler.invalidate(serviceId)),
		dnsHint,
	);
	const ingressDnsSnapshot = new IngressDnsSnapshotReader(
		config,
		new IngressDnsPolicy(),
		() => networking.getConfirmedDnsRoutes(),
		() => endpoints.getAll(),
		async (serviceId) => (await store.read(serviceId))?.paused === true,
		() => tailscale.getStatus(),
		new PublicIngressClient(fetch),
	);
	const ingressDns = new IngressDnsReconciler(
		new DigitalOceanIngressDnsClient(
			() => config.getDnsConfig().digitalOcean.apiToken,
			options.dnsRequest ?? fetch,
			Date.now,
		),
		new IngressDnsStore(platformDirectory, readFile, secureWrite),
		() => ingressDnsSnapshot.read(),
		() => config.getReconciliationConfig(),
		sleep,
		(work) => withLogContext({ task: "ingress-dns", taskId: nanoid() }, work),
	);
	lifecycle.registerShutdownHandler(() => ingressDns.stop());
	const gatewayHint = () => {
		if (gatewayStarted) tailscale.trigger();
	};
	const unsubscribeGateway = changes.subscribe((change) => {
		if (change.desiredInputs) {
			gatewayHint();
			dnsHint();
		}
	});
	lifecycle.registerShutdownHandler(async () => {
		unsubscribeGateway();
		await tailscale.stop();
	});
	const routing = new ResourceRoutingPolicy();
	const git = new GitService(new GitClient(new NodeGitTransport(config)), `${platformDirectory}/git`, storage);
	const staticStore = new StaticStore(servicesDirectory, staticFiles, storage);
	const dashboards = new DashboardPublicationStore(dashboardDirectory, staticFiles);
	const internalCleanup = new InternalCleanup(config, git, decodeDescriptor, networking, storage, Date.now);
	const observations = new RuntimeObservations(docker, Date.now);
	const health = new ResourceHealthService(
		config,
		git,
		decodeDescriptor,
		observations,
		probe,
		changes,
		observations,
		staticStore,
		dashboards,
	);
	const progress = new DeploymentProgress(store, events, changes, Date.now, health, (serviceId) =>
		managementState.refresh(serviceId),
	);
	const deploymentContainers = new DeploymentContainers(docker, probe, sleep);
	const deployment = new DeploymentService(
		[
			new RecreateDeploymentStrategy(routing, docker, networking, deploymentContainers),
			new SurgeDeploymentStrategy(routing, docker, networking, deploymentContainers, () => nanoid(10)),
			...(["recreate", "surge"] as const).map(
				(name) =>
					new WorkerDeploymentStrategy(name, docker, deploymentContainers, () => nanoid(10), specification),
			),
		],
		progress,
	);
	const environment = new EnvironmentResolver(secretDirectory, readFile, hostPaths);
	const desiredInputs = new DesiredInputs(
		routing,
		config,
		git,
		decodeDescriptor,
		environment,
		(serviceId, resources, alias, names) => networking.prepareIngress(serviceId, resources, alias, names),
	);
	const reconciler = new ReconcilerService(
		config,
		desiredInputs,
		new WebResourceReconciler(routing, specification, docker, deployment, networking, probe),
		store,
		Date.now,
		new WorkerResourceReconciler(specification, docker, deployment, probe),
		events,
		new EventDiagnostics(config),
		changes,
		metrics,
		new StaticResourceReconciler(routing, git, staticStore, networking),
		new ServicePauseService(docker, networking),
		new DashboardResourceReconciler(git, dashboards),
		networking,
	);
	const scheduler = new ReconciliationScheduler(
		config,
		reconciler,
		store,
		desiredInputs,
		sleep,
		Date.now,
		nanoid,
		changes,
		reconciler,
	);
	scheduler.initialize();
	lifecycle.registerShutdownHandler(() => scheduler.stop());
	const abort = new AbortController();
	const pause = async (ms: number): Promise<void> => {
		try {
			await sleep(ms, abort.signal);
		} catch (error) {
			if (!abort.signal.aborted) throw error;
		}
	};
	const platformHttp = new PlatformHttp(platformAdmission);
	const platform = () => platformAdmission.current();
	const cutover = new ManagementCutover(config, networking, platform, Date.now, nanoid);
	let sessions: AuthService | undefined;
	const app = new Koa().use(createMetricsMiddleware(metrics, Date.now)).use(createRequestLogger());
	if (secureIngress)
		app.use(platformHttp.middleware()).use((ctx, next) => {
			if (platformHttp.management(ctx.req) && !sessions?.verifyAuthCookie(readManagementSessionCookie(ctx))) {
				ctx.status = 401;
				return;
			}
			return next();
		});
	app.use((ctx, next) => {
		// Reject checks from stale listeners before the frontend can serve a fallback response.
		if (/^\/auth\/check(?:\/|$)/.test(ctx.path)) {
			ctx.status = 403;
			return;
		}
		return next();
	}).use(createHealthCheckRouter().routes());
	app.on("error", (err) => logger.error({ err }, "HTTP request failed"));
	const frontend = new FrontendService(
		new DirectoryUiFiles(fileURLToPath(new URL("../../paas-ui/dist", import.meta.url)), lstat, readFileBytes),
	);
	const managementOrigin = (): string =>
		secureIngress ? (platform().management?.origin ?? "") : selectPlatform({}).management!.origin;
	const certificates = new FileCertificateStore(ingressTlsDirectory, readFile, secureWrite);
	let renewal: TlsCertRenewalTask | undefined;
	let passkeyEnrollment: PasskeyEnrollmentDependencies | undefined;
	let authAuthority: (() => string) | undefined;
	if (config.getAuthConfig() && config.getTlsConfig()) {
		const nonce = () => randomBytes(32).toString("base64url");
		const revisions = new WeakMap<PlatformAuthority, string>();
		const authIngress = () => {
			const host = platform().auth;
			if (!host) return undefined;
			const revision = revisions.get(host) ?? nanoid();
			revisions.set(host, revision);
			return { origin: host.origin, revision };
		};
		const auth = new AuthService(
			new GitHubOauth2Provider(config, fetch, options.githubEndpoints),
			new JwtClient(config, Date.now),
			config,
			nonce,
			endpoints,
			authIngress,
		);
		sessions = auth;
		const { baseDomain } = config.getIngressConfig();
		authAuthority = () => platform().auth?.authority ?? "";
		const passkeyStore = new PasskeyStore(authDatabasePath);
		const credentials = await passkeyStore.initialize().then(
			() => passkeyStore,
			(err: unknown) => {
				logger.error({ err }, "Could not initialize passkey storage");
				return undefined;
			},
		);
		let passkeys: IPasskeyAuthentication | undefined;
		if (credentials) {
			lifecycle.registerShutdownHandler(() => credentials.close());
			const webauthn = new PasskeyWebAuthn();
			passkeyEnrollment = {
				sessions: auth,
				credentials,
				authOrigin: () => platform().auth?.origin,
				registration: new PasskeyRegistration(
					{ rpId: baseDomain, origin: selectPlatform({}).management!.origin },
					auth,
					credentials,
					webauthn,
					new PasskeyAttempts(Date.now),
					managementOrigin,
				),
			};
			passkeys = new PasskeyAuthentication(
				{ rpId: baseDomain, origin: "" },
				auth,
				credentials,
				webauthn,
				new PasskeyAttempts(Date.now),
				new PasskeyLoginRateLimit(Date.now),
				nonce,
				authIngress,
			);
		}
		const publicAuthRoutes = createAuthRouter(auth, config, {
			frontend,
			passkeys,
			platform,
			validTarget: (value) => validIngressReturn(value, config, platform(), networking.getLoginRoutes()),
		}).routes();
		app.use(publicAuthRoutes);
		const provisioner = new TlsCertProvisionService(
			config,
			new AcmeClient(
				new DigitalOceanDnsAcmeChallengeProvider(config, options.dnsRequest ?? fetch),
				new AcmeAccountStore(
					new FileSystemKeyValueStore<string>(tlsDirectory, readFile, secureWrite, remove, {
						extension: "pem",
						serialize: (value) => value,
						deserialize: (value) => value,
					}),
				),
				acme,
			),
		);
		renewal = new TlsCertRenewalTask(
			provisioner,
			certificates,
			() => new Date(),
			() => provisioner.requiredDomains(),
		);
	}
	const inspection = new PaasUiService(
		routing,
		new ResourceStatusService(specification, environment, staticStore, dashboards),
		config,
		git,
		decodeDescriptor,
		observations,
		store,
		events,
		health,
		dockerLogs,
		() => {
			const confirmed = networking.getConfirmedDnsRoutes();
			if (!confirmed) return undefined;
			return Object.fromEntries(
				Object.entries(confirmed.routes).filter(
					([, endpoint]) =>
						(endpoint.network === "internet" || confirmed.gatewayReady)
						&& (!endpoint.auth || !secureIngress || platform().auth),
				),
			);
		},
	);
	const uiService = new CachedPaasUiService(
		inspection,
		config,
		changes,
		new HealthHistoryService(new HealthHistoryStore(state), Date.now),
		inspection,
	);
	serviceSnapshots = () => uiService.listServices();
	const managementState = new ManagementStateTask(health, uiService);
	const orphanCleanup = new OrphanCleanup(config, docker, scheduler, changes, nanoid);
	orphanCleanup.initialize();
	lifecycle.registerShutdownHandler(() => orphanCleanup.stop());
	const audit = new DriftAudit(
		routing,
		config,
		desiredInputs,
		docker,
		docker,
		specification,
		scheduler,
		endpoints,
		networking,
		health,
		managementState,
		(id, serviceId) => watcher.rememberNetwork(id, serviceId),
		nanoid,
		staticStore,
		orphanCleanup,
		scraperNetworking,
		dashboards,
		gatewayHint,
	);
	const envoyReconciler = new EnvoyReconciler(envoyDocker, async () => {
		gatewayHint();
		await audit.run();
	});
	lifecycle.registerShutdownHandler(() => envoyReconciler.stop());
	const watcher = new DockerEventWatcher(
		new DockerEventClient(dockerTransport),
		dockerClient,
		config,
		scheduler,
		health,
		managementState,
		audit,
		sleep,
		nanoid,
		scraperNetworking,
		() => {
			gatewayHint();
			if (gatewayStarted) envoyReconciler.trigger();
		},
	);
	lifecycle.registerShutdownHandler(() => audit.stop());
	lifecycle.registerShutdownHandler(() => watcher.stop());
	// Connect before the first owned inventory. Pending event hints survive the execution gate.
	await watcher.start();
	const gitRefreshService = new GitRefreshService(config, git, scheduler, changes);
	const gitRefresh = new ManagementRefreshService(gitRefreshService, managementState, audit, scheduler, scheduler);
	const writeSecrets: FileWriter = async (path, content) => {
		await mkdir(secretDirectory, { recursive: true, mode: 0o700 });
		await chmod(secretDirectory, 0o700);
		await atomicWriteFile(path, content, { mode: 0o600 });
	};
	const secrets = new ServiceSecrets(
		config,
		git,
		decodeDescriptor,
		new SecretStore(secretDirectory, readFile, writeSecrets),
		changes,
	);
	const versions = new VersionDiscovery(
		new GithubReleaseSource(process.env["PAAS_RELEASE_REPOSITORY"] ?? "maxine4j/homelab-paas", fetch),
		process.env["BUILD_VERSION"],
		config.getBuildRevision(),
	);
	const updateStore = new UpdateStore(staticFiles);
	const updateLauncher = new UpdateLauncher(
		dockerClient,
		docker,
		updateStore,
		new BootstrapStore(staticFiles),
		versions,
		config.getClusterId(),
		() => `update-${nanoid()}`,
		Date.now,
	);
	const ui = createPaasUiRouter(
		uiService,
		gitRefresh,
		sessions,
		managementOrigin,
		scheduler,
		secrets,
		gitRefresh,
		passkeyEnrollment,
		versions,
		{
			launch: (image, track) => updateLauncher.launch(image, track),
			readLatest: () => updateStore.readLatest(),
			history: () => updateLauncher.history(),
			release: (attemptId) => updateStore.release(attemptId),
		},
		{
			getStatus: () => {
				const { baseDomain, management } = config.getIngressConfig();
				const dns = config.getTlsConfig()?.dns;
				const { management: active, auth } = platform();
				const route =
					active?.network === management.network
						? "confirmed"
						: active || networking.isPlatformCutoverPending()
							? "pending"
							: "unavailable";
				return {
					...tailscale.getStatus(),
					revision: config.getRevision(),
					management: {
						requested: management.network,
						route,
						active: active && { origin: active.origin, network: active.network },
						auth: auth && { origin: auth.origin, network: auth.network },
					},
					dns:
						dns?.reconcileTailscale || dns?.reconcileIngress
							? ingressDns.getStatus(baseDomain)
							: { code: "manual", hostname: baseDomain },
				};
			},
		},
		(revision, key, allowed) =>
			config.saveTailscaleEnrollment(
				revision,
				key,
				() =>
					allowed()
					&& (key === undefined ? tailscale.getStatus().state === "disabled" : tailscale.canEnroll()),
			),
		secureIngress ? cutover : undefined,
		({ revision, authKey }, allowed) =>
			config.admitTailscaleRecovery(revision, () => allowed() && tailscale.requestRecovery(authKey)),
	);
	if (secureIngress)
		app.use(
			createManagementProbeRouter(
				platformHttp,
				platform,
				(token) => sessions?.verifyManagementSession(token),
				cutover,
			).routes(),
		);
	app.use(ui.routes()).use(ui.allowedMethods());
	app.use(createFrontendRouter(frontend, authAuthority).routes());
	let workloadIngressReady = false;
	for (const network of ["internet", "tailscale"] as const) {
		const effectiveEndpoints = {
			getAll: () =>
				!workloadIngressReady
					? Promise.resolve({})
					: network === "tailscale"
						? networking.getTailnetEndpoints()
						: endpoints.getAll(),
		};
		const authorization = new Koa()
			.use(createMetricsMiddleware(metrics, Date.now))
			.use(createRequestLogger())
			.use(
				createAuthorizationRouter(
					config,
					(id, token, binding) =>
						authorizeWorkload(effectiveEndpoints, network, id, binding, () =>
							sessions?.verifyAuthCookie(token),
						),
					network,
					sessions,
					secureIngress ? platform : undefined,
				).routes(),
			);
		const staticApp = new Koa()
			.use(createRequestLogger())
			.use(createStaticRouter(new StaticService(config, effectiveEndpoints, staticStore, network)));
		for (const [privateApp, path] of [
			[authorization, authSocket(network)],
			[staticApp, staticSocket(network)],
		] as const) {
			const privateServer = privateApp.listen(path);
			lifecycle.registerShutdownHandler(
				() =>
					new Promise<void>((resolve, reject) =>
						privateServer.close((error) => (error ? reject(error) : resolve())),
					),
			);
			await once(privateServer, "listening");
			await chmod(path, 0o600);
		}
	}
	const live = new UiWebSocket(
		new UiLiveService(uiService, inspection, changes),
		managementOrigin,
		sessions,
		sleep,
		secureIngress
			? {
					allowed: (request) => platformHttp.management(request) !== undefined,
					retain: (request, terminate) =>
						platformAdmission.retain(platformHttp.management(request)!, terminate),
				}
			: undefined,
	);
	for (const network of ["internet", "tailscale"] as const) {
		const path = platformSocket(network);
		const privateServer = app.listen(path);
		privateServer.on("connection", (socket) => platformHttp.bind(socket, network));
		live.attach(privateServer);
		lifecycle.registerShutdownHandler(
			() =>
				new Promise<void>((resolve, reject) => {
					privateServer.close((error) => (error ? reject(error) : resolve()));
					privateServer.closeAllConnections();
				}),
		);
		await once(privateServer, "listening");
		await chmod(path, 0o600);
	}
	const hostname = managementHostname(config.getIngressConfig().baseDomain);
	const bootstrapStatus = createBootstrapStatusRouter(async () => {
		const { state, reason, forwardingReady } = tailscale.getStatus();
		const [envoyReady, certificate] = await Promise.all([
			envoyTransport.isReady(),
			certificates.read().catch(() => undefined),
		]);
		const tlsReady = certificate !== undefined && certificate.expiresAt > Date.now();
		return {
			gateway: { state, reason, forwardingReady },
			envoy: { ready: envoyReady },
			tls: { ready: tlsReady },
			dns: ingressDns.getStatus(hostname),
			management: {
				hostname,
				ready: forwardingReady && tlsReady && envoyReady && (await envoyDocker.managementReady(hostname)),
			},
		};
	});
	const tcpApp = new Koa().use(createHealthCheckRouter().routes()).use(bootstrapStatus.routes());
	const server = tcpApp.listen(8080, "0.0.0.0");
	lifecycle.registerShutdownHandler(
		() =>
			new Promise<void>((resolve, reject) =>
				server.close((error: unknown) => (error ? reject(error) : resolve())),
			),
	);
	lifecycle.registerShutdownHandler(() => live.close());
	await once(server, "listening");
	try {
		const routes = await endpoints.getAll().catch((err: unknown) => {
			logger.error({ err }, "Cannot read persisted routing intent; starting Envoy without public ports");
			return {};
		});
		const publicIngress = hasPublishedInternetRoutes(routes, config.getServices());
		await envoyDocker.ensure({ publicIngress });
		confirmedPublicIngress = publicIngress;
	} catch (err) {
		logger.error({ err }, "Cannot start managed Envoy; reconciliation will retry");
	}
	const discovery = new TargetDiscovery(docker, config.getClusterId());
	const metricsServer = new Koa()
		.use(createMetricsRouter(metrics).routes())
		.use(createDiscoveryRouter(discovery, discoveryToken).routes())
		.listen(9090, "0.0.0.0");
	lifecycle.registerShutdownHandler(
		() =>
			new Promise<void>((resolve, reject) => metricsServer.close((error) => (error ? reject(error) : resolve()))),
	);
	await once(metricsServer, "listening");
	if (renewal) {
		try {
			await withLogContext({ task: "certificate-renewal", taskId: nanoid() }, async () => {
				try {
					await renewal!.run();
				} catch (error) {
					logger.error({ err: error }, "Certificate renewal failed; retaining the current certificate");
					throw error;
				}
			});
		} catch (cause) {
			const current = await certificates.read();
			const names = ingressCertificateDomains(config.getIngressConfig().baseDomain);
			if (!current || current.expiresAt <= Date.now() || !names.every((name) => current.domains.includes(name)))
				throw new Error("No usable ingress certificate; check ACME and DigitalOcean configuration", { cause });
		}
	}
	if (!lifecycle.isOpen()) return;
	try {
		await audit.run();
	} catch (err) {
		logger.error({ err }, "Initial safety audit failed; targeted recovery remains queued");
	}
	if (!lifecycle.isOpen()) return;
	workloadIngressReady = true;
	await scheduler.start();
	gatewayStarted = true;
	gatewayHint();
	dnsHint();
	let initialAuditCompleted = true;
	let initialEnvoyCheck = true;
	const runners = [
		new PeriodicTaskRunner({
			lifecycle,
			periodMs: 24 * 60 * 60 * 1000,
			taskName: "telemetry-certificate-renewal",
			generateTaskId: nanoid,
			task: {
				run: async () => {
					const next = await telemetryCertificates.refresh();
					const serverChanged =
						next.ca !== telemetryCredentials.ca || next.cert !== telemetryCredentials.cert;
					const clientChanged = next.clientFingerprint !== telemetryCredentials.clientFingerprint;
					if (serverChanged) telemetry.setSecureContext(next);
					telemetryCredentials = next;
					if (clientChanged) scheduler.invalidate(telemetryServiceId);
					if (serverChanged || clientChanged) logger.info("Docker telemetry certificates renewed");
				},
			},
			pause,
			report: (err) => logger.error({ err }, "Docker telemetry certificate renewal failed"),
		}),
		new PeriodicTaskRunner({
			lifecycle,
			periodMs: 15 * 60 * 1000,
			taskName: "safety-audit",
			generateTaskId: nanoid,
			task: {
				run: async () => {
					if (initialAuditCompleted) {
						initialAuditCompleted = false;
						return;
					}
					await audit.run();
					dnsHint();
				},
			},
			pause,
			report: (err) => logger.error({ err }, "Safety audit failed; retaining routes and queued recovery"),
		}),
		new PeriodicTaskRunner({
			lifecycle,
			periodMs: 6 * 60 * 60 * 1000,
			taskName: "disk-cleanup",
			generateTaskId: nanoid,
			task: {
				run: async () => {
					const results = await Promise.allSettled([
						updateLauncher.pruneUnused().then((reclaimedBytes) => {
							if (reclaimedBytes === undefined)
								logger.info("Docker cleanup deferred for control-plane update");
							else logger.info({ reclaimedBytes }, "Docker cleanup completed");
						}),
						internalCleanup.run().then(() => logger.info("Internal platform cleanup completed")),
						dashboards
							.pruneRemoved((id) => Object.hasOwn(config.getServices(), id))
							.then(() => logger.info("Dashboard publication cleanup completed")),
					]);
					const failures = results
						.filter((result) => result.status === "rejected")
						.map((result) => result.reason);
					if (failures.length) throw new AggregateError(failures, "Disk cleanup failed");
				},
			},
			pause,
			report: (err) =>
				logger.error(
					{ err },
					"Disk cleanup failed; check Docker and internal storage access; will retry in six hours",
				),
		}),
		new PeriodicTaskRunner({
			lifecycle,
			periodMs: 30_000,
			taskName: "resource-health",
			generateTaskId: nanoid,
			task: {
				run: async () => {
					try {
						if (networking.isPlatformCutoverPending()) await networking.verifyRoutes();
					} finally {
						await managementState.run();
					}
				},
			},
			pause,
			report: (err) => logger.error({ err }, "Resource health polling or platform ingress recovery failed"),
		}),
		new PeriodicTaskRunner({
			lifecycle,
			periodMs: () => config.getGitConfig().pollIntervalSeconds * 1000,
			taskName: "git-refresh",
			generateTaskId: nanoid,
			task: {
				run: async () => {
					try {
						await gitRefreshService.refreshAll();
					} finally {
						await managementState.run();
					}
				},
			},
			pause,
			report: (err) => logger.error({ err }, "Git refresh task failed; retaining cached descriptors"),
		}),
		new PeriodicTaskRunner({
			lifecycle,
			periodMs: options.configReloadPeriodMs ?? 60_000,
			taskName: "config-reload",
			generateTaskId: nanoid,
			task: { run: () => config.reload() },
			pause,
			report: (err) =>
				logger.error({ err }, "Configuration reload task failed; retaining previous configuration"),
		}),
	];
	runners.push(
		new PeriodicTaskRunner({
			lifecycle,
			periodMs: 15_000,
			taskName: "envoy-reconciliation",
			generateTaskId: nanoid,
			task: {
				run: async () => {
					envoyReconciler.trigger(!initialEnvoyCheck);
					initialEnvoyCheck = false;
				},
			},
			pause,
			report: (err) => logger.error({ err }, "Managed Envoy reconciliation failed; will retry"),
		}),
	);
	if (renewal)
		runners.push(
			new PeriodicTaskRunner({
				lifecycle,
				periodMs: 60_000,
				taskName: "certificate-renewal",
				generateTaskId: nanoid,
				task: renewal,
				pause,
				report: (err) => logger.error({ err }, "Certificate renewal failed; retaining the current certificate"),
			}),
		);
	const running = Promise.all(runners.map((task) => task.start()));
	logger.info({ port: 8080 }, "Control plane ready; background reconciliation enabled");
	lifecycle.registerShutdownHandler(async () => {
		abort.abort();
		await running;
	});
}
