# Development

## Toolchain

Use the existing pnpm workspace and Node.js 24. The exact pnpm version is pinned by `packageManager` in the root `package.json`; `.nvmrc` supplies the local Node version.

The existing tooling is part of the stack:

- TypeScript with ES modules.
- Oxc's `oxlint` and `oxfmt`, using the checked-in configuration and lint rules.
- Vitest for tests.
- React and Vite for the [management UI](management-ui.md).

Keep versions and commands in their existing manifests and configuration files. Do not introduce a competing package manager, formatter, linter, or test runner.

## Workspace

| Path                               | Purpose                                                                    |
| ---------------------------------- | -------------------------------------------------------------------------- |
| `services/paas/`                   | TypeScript/Node.js control plane                                           |
| `services/paas-ui/`                | Management UI and passkey onboarding; see [its contract](management-ui.md) |
| `packages/shared-contracts/`       | Public contracts shared by the control plane and UI                        |
| `packages/backend-infrastructure/` | Canonical filesystem, YAML, timer and logger boundaries shared by backends |
| `scripts/`                         | Repository tooling and development scripts                                 |

The [architecture](architecture.md) and linked requirements describe the intended platform. Existing implementation, packaging, and deployment scripts may need later changes to match it; their presence does not establish additional product requirements.

Import shared public contracts from `@homelab-paas/shared-contracts`. Do not duplicate schemas or import backend implementation into the UI. No contract-generation workflow is prescribed here.

## Commands

Run from the repository root:

| Command                          | Purpose                                                                          |
| -------------------------------- | -------------------------------------------------------------------------------- |
| `pnpm install --frozen-lockfile` | Install pinned dependencies                                                      |
| `pnpm format:check`              | Check formatting                                                                 |
| `pnpm format`                    | Apply formatting                                                                 |
| `pnpm lint`                      | Run Oxc lint checks with warnings treated as errors                              |
| `pnpm typecheck`                 | Build shared contracts and typecheck workspace packages                          |
| `pnpm check`                     | Run formatting, lint, and type checks                                            |
| `pnpm test`                      | Build shared contracts and run workspace tests                                   |
| `pnpm test:integration`          | Run in-process backend integration scenarios with real local transports          |
| `pnpm test:e2e`                  | Run Playwright inside the private Linux test runner                              |
| `pnpm test:containers`           | Run integration/E2E with a private Docker Engine in a disposable Linux container |
| `pnpm build`                     | Build workspace packages                                                         |
| `pnpm image`                     | Build the control-plane Docker image tagged `homelab-paas/paas:dev`              |
| `pnpm dev:deploy`                | Build or replace the control plane in a managed development cluster              |
| `pnpm dev:down`                  | Remove this checkout's development cluster and its state                         |

Run checks appropriate to the change. For code changes, use `pnpm check`, relevant tests, and `pnpm build` when build output or packaging is affected. For documentation-only changes, check formatting and relative links; application tests are unnecessary.

Check the [installer](../prod/README.md) with `bash -n prod/install.sh` and `python3 -m unittest discover -s prod -p 'test_*.py'`. The standard-library tests use isolated paths, simulated GitHub and Docker responses, and a pseudo-terminal for piped input and credential prompts. CI runs both commands.

On macOS, `./scripts/bootstrap.sh` installs the tools in `Brewfile` and the pinned workspace dependencies. Add Homebrew's `node@24/bin` directory to your shell `PATH` and start Docker Desktop before running container commands.

Open the management hostname through Envoy to develop and test the UI. The control plane serves the built application on the authenticated Tailscale listener. Its TCP health endpoint does not serve the UI or proxy API requests.

## Build metadata

The management UI embeds `BUILD_SHA` during the Vite build and displays it in its footer. CI supplies the full `GITHUB_SHA` through the control-plane Docker build argument `BUILD_SHA`, including when publishing images from `main` or release tags. This identifies the source commit independently of the image tag and requires no runtime environment variable or API call. The Docker build context excludes `.git`.

For a local image with revision metadata, run `docker build --build-arg BUILD_SHA="$(git rev-parse HEAD)" -f services/paas/Dockerfile -t homelab-paas/paas:dev .`. For a local UI build or dev server, prefix its pnpm command with `BUILD_SHA="$(git rev-parse HEAD)"`. Omitted or empty metadata displays `Build unknown`.

The control-plane Docker image retains `BUILD_SHA` for telemetry identity. PaaS target discovery projects deployed workload revisions for VictoriaMetrics. See the [metrics contract](../services/metrics/README.md#built-in-dashboards-and-application-metrics) for revision semantics and built-in dashboards.

## Backend infrastructure boundaries

Backend filesystem operations go through `@homelab-paas/backend-infrastructure/file`, implemented in `packages/backend-infrastructure/src/file.ts` and re-exported by the PaaS `util/file.ts` facade, including Git and Envoy transports, stores, and startup wiring. Optional text reads return absence only for `ENOENT`; permission and other I/O failures propagate to the owning adapter for contextual error translation with the original `cause`. Binary reads preserve bytes. Atomic writes use an exclusively created, restricted, unique sibling file and rename, cleaning up temporary files after failure. Exclusive create-if-missing preserves existing discovery files. Callers create private directories with mode `0700`; private files default to `0600`. Existing files are not rewritten merely to initialize them.

YAML parsing and serialization use `@homelab-paas/backend-infrastructure/yaml` (the PaaS `util/yaml.ts` facade re-exports it). Parsing rejects errors, duplicate keys and warnings, limits aliases, and retains parser failures as causes beneath a contextual message and file location. The platform configuration store retains the location and safe message and drops parser excerpts that can contain credentials. Tests also use these utilities; only the filesystem utility's own boundary tests use raw filesystem APIs to independently inspect bytes and permissions. Oxc enforces these import boundaries.

Services receive infrastructure effects through constructor contracts. Timers use injected `ISleep` from `@homelab-paas/backend-infrastructure/sleep` (also re-exported by PaaS `util/sleep.ts`), including abortable delays for cancellation and deadlines. Concrete implementations are supplied by `start.ts`. Direct global `fetch` is permitted inside clients, infrastructure transports and the `util/healthcheck.ts` HTTP probe adapter, which belong to the client layer; injection remains available for testing. These adapters own protocol details, validation and sanitized failures; a generic HTTP wrapper adds no required boundary. The canonical logger is also an intentional shared dependency. PaaS Git retains its bounded, noninteractive `execFile` transport and builds no shell commands through a general subprocess helper.

Generic file key-value stores own serialization and key-to-path mapping. Domain stores own state validation and error translation, receive injected key-value stores, and keep filesystem paths out of services. The [persisted-state contract](reconciliation-and-deployments.md#implemented-deployment-mvp) remains compatible across this separation.

Observation/write suppression has deterministic operation-count coverage. The real HTTP/WebSocket health scenario measures three stable health/list/detail refreshes: shared observations reduce Docker reads from 9 inventories, 6 container inspections and 3 network inspections to 3 of each. Store contract tests reduce initial plus three identical checkpoint/endpoint updates from 8 YAML writes to 2. Three identical confirmed xDS applications reduce 6 discovery writes and 6 admin reads to zero; uncertain publication and explicit repair still retry. The complete two-service integration scenario settles the idle scheduler and performs three health/management cycles: 18 Docker GETs, zero checkpoint, endpoint, discovery or health-history writes and zero Envoy admin reads. The fixed test clock keeps coverage unchanged and produces zero notifications; advancing observation timestamps can publish fresh snapshots in normal operation. [Health timeline](management-ui.md#health-timelines) tests observe ten 30-second stable samples after the first observation and measure one initial read and two writes, one on the first observation and one at five minutes. The prior implementation performed 60 Docker GETs in the same three integration cycles with fresh deployment reconciliation each time. Healthy services receive no scheduler timer. These are controlled operation counts, not measured CPU improvement.

Private Git sources use the existing Git/OpenSSH runtime tools. Put deploy keys under `/etc/paas/keys/` by default, or mount another host location into the control plane. SSH automatically accepts new host keys and persists them in each Git cache. See the authoritative [Git credential contract](configuration.md#private-git-repositories) for path, protocol, token and host-key semantics.

## Backend logging

The control plane writes Pino JSON lines to stdout with ISO UTC timestamps, numeric severity, and a message. Import `logger` or use `private readonly log = createLogger(Component.name)` from `@homelab-paas/backend-infrastructure/logger` (also re-exported by PaaS `util/logger.ts`); child loggers add a stable `component` field. Source file/line stack inspection is intentionally omitted; component and event fields identify operations without per-log stack capture or production source maps.

Task runners establish AsyncLocalStorage context for each execution. Every nested log automatically receives `task` (the configured task name) and `taskId` (a fresh nanoid generated at execution, including retries). Supply the ID generator from the composition root. Queued task envelopes receive the execution ID when dispatched. Callers never pass tracing fields to log methods. Context remains isolated across overlapping runs and is restored when an execution finishes; failure reports run inside the same context.

Log detected drift and the resulting action, changed descriptor revisions, deployment outcomes, retry schedules/recovery, and certificate renewal. Successful unchanged polling passes and certificate checks stay silent. Koa logs method, path without query, status, elapsed milliseconds, and caught failures; successful `/health` checks stay silent. Successful `/auth/check` requests (including its path descendants) use DEBUG below 250 ms and INFO at or above 250 ms. Redirects remain INFO, denials WARN and server failures ERROR; the global logger remains at INFO. Request counts and duration histograms record every outcome independently of log severity. Authorization logs add only validated `targetHost`, `serviceId` and `targetId` when known, plus a fixed `authReason`: `allowed`, `login-required`, `unknown-host`, `endpoint-missing`, `invalid-path` or `authorization-error`. Unknown hosts are not echoed. Management targets use `targetId: management` without a service ID. Cookies, tokens and query strings are never added to request outcomes. Request logging records outcomes rather than dumping request/response objects. Envoy's separate [ingress access logs](networking-and-auth.md#ingress-access-logs) provide application response outcomes.

Operator logs do not redact error fields, commands, or failure details. Log caught failures under `err` with an actionable message and operation identifiers. Error wrappers preserve the original failure using `new Error(message, { cause })` or `ErrorOptions` on typed errors. Pino serializes `err`, `error`, and `failure` with type, message, enumerable properties, structured nested causes, and a combined stack containing the cause chain. HTTP adapter failures retain response status and error body; YAML and schema failures retain parser diagnostics. Non-Error rejections retain their original value. Logs can therefore contain credentials or other sensitive material present in failures. API/UI response redaction and sanitized persisted status messages remain separate contracts.

Fatal process failures use the same serialization under `failure` and shut down the process with exit code 1.

## Continuous integration and image publishing

The reusable [CI workflow](../.github/workflows/ci.yml) runs directly on pull requests. The [publish workflow](../.github/workflows/publish.yml) runs on pushes to `main` and pushed release tags matching `vX.X.X` (nonnegative integers without leading zeroes), calling the full CI workflow with image publishing enabled. Publishing is disabled by default and restricted to push events. Prerelease and build metadata suffixes are not supported. Other branch pushes do not trigger CI independently of a pull request.

Every run validates the release tag, then starts the five-image Docker Build matrix, Metrics images and collection, E2E image preparation, Typecheck, Linting & formatting, Unit tests, Integration tests, and Installer checks. Node jobs use the shared workspace setup action to install pinned dependencies. The Dockerfiles build the project.

E2E image preparation builds the `linux/amd64` control-plane, test-service and Chromium images once, with separate GitHub Actions BuildKit cache scopes across runs. It bundles those images with Envoy, Headscale, Tailscale and a private registry in a compressed artifact for the current run. Eight Playwright shards and the Tailscale gateway integration job download that artifact and load it directly into their own disposable Docker Engines. Each shard runs one worker with a test list generated from Playwright discovery. The [shard runner](../services/paas/tests/shards.mts) assigns the longest tests first using recorded CI durations and estimates 25 seconds for new or renamed tests. Shard failures leave the other shards running, and each job retains its own diagnostics. The target is less than five minutes per shard, measured from the start of the shard job through completion, including artifact download, runner startup and diagnostics. The shared image build is outside this target.

The metrics job builds the three custom images and runs `sh scripts/test-metrics-images.sh` in its own disposable Engine, checking fresh-data Grafana provisioning/plugin loading, discovery across separate networks, actual metrics/log ingestion, and collector restart with persisted state. It retains its own diagnostics. The optional publish job depends only on the successful five-image Docker Build matrix, which requires release-tag validation. It checks out the same commit and checks each SHA and release tag in GHCR. Only missing tags are published. An uncertain registry result stops publication. Pull requests run the same checks without publishing.

Pull requests validate images without publishing. Pushes to `main` publish `ghcr.io/maxine4j/homelab-paas:<full-commit-sha>`. Release tag pushes publish the same image name with the exact Git tag, for example `ghcr.io/maxine4j/homelab-paas:v1.2.3`. Image publication uses full commit SHAs and release versions. Invalid release tags caught by the broad trigger fail before building or publishing.

The custom [observability images](../services/metrics/README.md) publish as `ghcr.io/maxine4j/homelab-paas/metrics-grafana`, `metrics-victoriametrics`, and `metrics-telegraf` under the same namespace. Their configuration and the Grafana datasource plugin are baked in at build time.

Publishing uses the workflow's `GITHUB_TOKEN` with `packages: write`; no registry secret is required. The repository must be allowed to publish the GHCR package. Package visibility and deployment credentials for pulling private images are managed separately in GitHub. See [GitHub's container registry documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).

## Integration and E2E tests

The [event watcher and safety audit](reconciliation-and-deployments.md#docker-events-and-safety-audit) have real Unix-socket streaming integration coverage with the actual scheduler, including initial/reconnect scan overlap, missed mutable drift and finite platform-event feedback. Built-image recovery coverage exercises manual stop/removal, network disconnection, mutable memory limits and production startup/restart. These complement the unchanged-workload operation counts above; no CPU profile has been captured and no measured CPU improvement is claimed.

Ordinary `pnpm test` selects source unit tests and backend test-utility unit tests explicitly. `pnpm test:integration` selects `services/paas/tests/integration/` with Vitest. These scenarios compose real services, stores, Git, SQLite sessions, routers and clients within the test process. Small typed mocks serve DigitalOcean over HTTP, and Envoy and the focused Docker Engine endpoints over HTTP on Unix sockets. They validate captured request parameters and meaningful ordering, and fail teardown on unexpected traffic. They do not globally replace fetch or emulate complete external systems.

Set `PAAS_TEST_ENVOY_BINARY` to the absolute path of a local Envoy 1.37.0 binary to include the active-route authorization regression in `pnpm test:integration`. CI extracts that binary from the pinned Envoy image and runs the case on its Linux host. The test runs Envoy against temporary discovery files, Unix sockets, and loopback HTTP and WebSocket workloads. It pauses and fails route publication after desired state is persisted and checks that another workload keeps its HTTP and WebSocket connections.

Direct integration needs Git, OpenSSL and permission to open local HTTP/Unix-socket listeners; the private Linux runner supplies these tools for containerized runs. E2E additionally needs Docker Engine and the three test images below. Run `nvm use` first, then:

```sh
pnpm install --frozen-lockfile
pnpm test:integration
docker build -f services/paas/Dockerfile -t homelab-paas/paas:ci .
docker build -f services/test-service/Dockerfile -t homelab-paas/test-service:ci .
version=$(pnpm --filter @homelab-paas/paas exec node -p "require('@playwright/test/package.json').version")
docker build -f services/paas/tests/fixtures/browser.Dockerfile --build-arg "PLAYWRIGHT_VERSION=$version" -t homelab-paas/playwright:ci .
pnpm test:containers
```

`PAAS_IMAGE`, `TEST_SERVICE_IMAGE` and `PLAYWRIGHT_IMAGE` can select existing images. Playwright resolves these references to immutable local image IDs before starting workers, including replacement workers after failures. Each test creates a unique cluster ID, bare Git remote, committed descriptors, configuration, restricted state and test CA under ignored `artifacts/`. Control-plane, workload and browser containers use image IDs directly under the [image resolution contract](reconciliation-and-deployments.md#container-updates-and-images). Absolute remote bind paths match inside the control-plane container. Fixtures use no operator credentials. Tests poll observable routing/checkpoints with deadlines, without startup sleeps or blanket retries. Cluster mutations run serially; browser contexts and mocks are fresh per test.

Before starting the control plane, each cluster keeps its workload, control-plane, browser and Envoy images in use with labelled, network-isolated sleep containers. The initial deployment test explicitly prunes the disposable Engine to verify that local-only image bytes survive host cleanup. Tags can still be removed, so deployments and later tests use the resolved IDs. The platform's own [scheduled cleanup](reconciliation-and-deployments.md#docker-disk-cleanup) only targets abandoned volume helpers. Cluster teardown removes these containers together with its workloads and leaves the shared test images available for later tests. Private-runner teardown removes the disposable Engine and all remaining images.

`pnpm test:containers` is the CI and cross-platform path. It builds a Linux Node 24 test runner from the current checkout and starts its own Docker 28 daemon in a privileged container. Local runs stream the already built images into that daemon using Docker save/load. CI sets `PAAS_TEST_IMAGE_ARCHIVE` to the downloaded Docker image archive. The runner mounts it read-only and loads it into the private Engine. Tests and dockerd share a native Linux filesystem and network namespace, so inner bind paths, Unix sockets and loopback ingress work on Docker Desktop and Linux. The runner keeps artifacts on its Linux filesystem during the tests and copies them to the host before teardown. The outer host Docker socket is never mounted. Teardown removes the runner, its disposable Engine volume and its temporary image, including after test failure. This isolates Docker objects and image state, not the host kernel or resource capacity. Docker-in-Docker [requires privileged mode](https://github.com/docker-library/docs/blob/master/docker/README.md); it is intended for trusted repository tests, not a security sandbox.

Use `pnpm test:containers integration` for containerized integration only, or `pnpm test:containers e2e --grep production` for a focused E2E run. Reproduce a CI shard with `pnpm test:containers e2e --balanced-shard=1`, substituting a shard number from 1 to 8. Preview its selection without starting Docker with `node services/paas/tests/shards.mts 1 --list`. Use `pnpm test:integration` for fast in-process tests. Browser tests run in the private Engine because the appliance binds ports 80 and 443 and the fixture peer uses the host network namespace.

The test runner starts a local Headscale coordinator with an embedded DERP relay and an independent Tailscale peer. The gateway and peer trust the coordinator's fixture CA. It launches one control plane against the private Engine. The control plane creates Envoy, the userspace Tailscale gateway and the workloads. A test-only composition injects the coordinator, local image IDs and a DigitalOcean fixture with its own record inventory. The production entry point accepts none of these overrides.

The E2E runner maps `ghcr.io` to a fixed private registry address before starting Docker. Update tests start a TLS registry at that address, publish fixture images and exercise digest pulls with the same reference format used in production.

A private test CA signs a certificate for the two wildcard names. Chromium trusts it through an isolated NSS database. Internal requests traverse a TCP relay to the peer's SOCKS listener. Internet requests reach the published Docker ports. The browser verifies the original hostname in both cases. Tests leave the host trust store unchanged. The browser image version must match the pinned Playwright dependency.

Run `pnpm test:containers e2e --grep 'passkey|audiences|listener admission'` for the authentication and exposure checks. Chromium uses a virtual authenticator with resident keys and user verification for first registration and subsequent sign-in. Tests of unrelated management actions use an already initialized administrator and real database-backed sessions. Use `pnpm test:containers integration tailscale-gateway` to exercise enrollment, device approval and repairs.

Before teardown, the runner collects scoped container and network inspection, logs, an Envoy configuration dump, deployment checkpoints, discovery files and routes. Traces, reports and final Engine diagnostics live under `artifacts/paas-tests-*/`. Treat these files as sensitive because fixtures include test-only credentials. CI retains artifacts for seven days. The runner stops reconciliation before removing cluster-labelled workloads and networks. If interrupted, identify the outer container by its `homelab-paas.test-run` label and remove only that runner and its private volume.

The DNS integration test uses a local DigitalOcean HTTP fixture and an injected ACME client. Live DNS propagation, public certificate issuance and real tailnet policy require a separate deployment check.

## Management web app phone smoke test

Use a disposable non-production cluster running the built control-plane image, with DNS and trusted HTTPS for both the management and auth hostnames on both phones. Use a test account for sign-in.

1. Connect to the tailnet and sign in at the management hostname in Chrome on Android and Safari on iPhone. Follow the [phone installation instructions](management-ui.md#install-on-a-phone).
2. Inspect both home-screen icons. Check that the spaghetti and fork remain visible under the Android launcher mask and that the iPhone launcher displays the spaghetti touch icon.
3. Launch from each home screen and confirm that the app opens the management root in a standalone window. If the installed app prompts for sign-in on its first launch, sign in there, close it, and reopen it to verify launch with a valid session.
4. Open Account in each installed app and sign out. Close and relaunch each app, sign in with a passkey and verify that it opens the management root.
5. Record the phone model, OS and browser versions, installation result, launcher artwork, standalone launch, and the result of both session checks for each device.

## Local container environment

Run `pnpm dev:deploy` from the repository root with a local Docker Engine running. The command builds the current control-plane and test-service images and starts a private Docker Engine for this checkout. The control plane manages Envoy and one Tailscale gateway inside that Engine. A local Headscale coordinator and userspace peer carry traffic through the gateway. A DNS fixture implements the provider API and a development CA issues the two wildcard certificates. The development appliance starts with no configured services.

The command prints the management HTTPS URL, public CA file and a one-time setup code while setup is incomplete. It also prints commands for a dedicated Chromium profile and a certificate-verified `curl` check.

1. Import the printed development CA into the trust store for the browser you use for development.
2. Use the printed launch command for Google Chrome on macOS or Chromium on Linux. Replace the executable name if your browser is installed under a different name.
3. Enter the setup code and register a passkey. Subsequent access uses that passkey.

The runner publishes an ephemeral loopback port and forwards encrypted traffic through the fixture tailnet. Chromium's resolver rule directs the development hostname to that port while preserving the HTTPS origin and WebAuthn relying party. This avoids requiring permission to bind a privileged host port or changing system DNS. The development CA is specific to this cluster. Remove its trust after teardown. The printed `curl` command follows the same mapping and uses the CA for that request.

```bash
curl --cacert /path/to/development-ca.pem \
  --connect-to paas.internal.example.paas.test:443:127.0.0.1:49152 \
  https://paas.internal.example.paas.test/auth/status
```

Rerun `pnpm dev:deploy` after code changes. It rebuilds and replaces the control-plane container in the existing private Engine while preserving configuration, sessions, passkeys and gateway identity. Source files are baked into each build. An unsuccessful replacement restores the previous control-plane image. While onboarding remains incomplete, a rerun issues a replacement code.

Run `pnpm dev:down` to remove this checkout's private Engine and all development appliance state. The command retains Docker inventory, recent infrastructure logs and the public CA under the printed `artifacts/` directory. To inspect a running private Engine, use the runner name printed as part of that artifact path.

```bash
docker exec <runner-name> docker ps
docker exec <runner-name> docker logs <control-plane-container>
```

The development appliance exercises the same [management authorization](management-ui.md#first-sign-in), [network isolation](networking-and-auth.md#platform-ingress) and [runtime reconciliation](reconciliation-and-deployments.md) as production. The bootstrap supplies fixture credentials and runs all appliance Docker operations through the private Engine.
