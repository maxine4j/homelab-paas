# PaaS observability stack

`metrics.sd.yaml` deploys Grafana with private ingress, plus VictoriaMetrics, VictoriaLogs, and Telegraf workers. Grafana queries both stores over the dedicated service network using resource DNS names. Grafana is available to authenticated users on Tailscale. All metrics and log storage endpoints stay on the service network. See [networking](../../docs/networking-and-auth.md).

VictoriaMetrics discovers opted-in application endpoints, including Grafana and both stores, every 30 seconds and scrapes every 30 seconds. It retains metrics for 30 days. VictoriaLogs retains logs for 14 days. Telegraf collects Docker container resource metrics and stdout/stderr logs automatically; see [collection](#container-collection-and-resource-budget).

## Fresh-host deployment

Register the service on a configured PaaS host. The custom Grafana, VictoriaMetrics, and Telegraf images include their configuration. Grafana includes the pinned VictoriaLogs datasource plugin outside its persistent data mount and discovers dashboards published by the PaaS control plane through a read-only bind. Docker and PaaS create persistent data directories automatically.

Grafana runs as UID 472. Its data mount declares `ownership: { uid: 472, gid: 0 }`; PaaS prepares ownership before starting Grafana. Telegraf's state directory retains root ownership; other writable data directories use default ownership. See [volume semantics](../../docs/configuration.md#volumes-and-resource-limits), including SELinux relabeling. All resources use recreate deployment to avoid concurrent access to persistent data.

PaaS provisions the [telemetry broker certificates](../../docs/networking-and-auth.md#docker-telemetry-broker) during startup and injects the discovery token when it creates VictoriaMetrics. The Telegraf recreate rollout preserves `/var/lib/telegraf/telegraf.state`. Verify collector health and fresh stdout and stderr entries in VictoriaLogs. Ownership preparation changes only the mount root. When restoring data, preserve Grafana's UID 472 ownership and writable permissions for its files and subdirectories.

VictoriaMetrics uses the private HTTP listener and standard SELinux labeling. See [SELinux settings](../../docs/configuration.md#volumes-and-resource-limits).

Grafana's auth proxy signs users in using the appliance account username from `X-WEBAUTH-USER` and email from `X-WEBAUTH-EMAIL`. Grafana creates accounts on first access with the `Admin` organization role. Anonymous access, the Grafana login form, and basic authentication are disabled. Keep Grafana behind private PaaS ingress on a trusted service network with no direct HTTP access for untrusted clients. See [Grafana auth proxy](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/auth-proxy/) and [authenticated workload identity headers](../../docs/networking-and-auth.md#authenticated-workload-identity-headers).

The default Grafana home screen lists dashboards and omits the tutorial and blog panels.

Grafana stores users, dashboard edits, settings, and installed plugins in its writable service volume at `/var/lib/grafana`.

The Docker host must be able to pull the published GHCR images. CI must publish them before deployment. The three GHCR packages need public registry visibility for credential-free pulls. The descriptor pins the three custom images with `${COMMIT_ID:40}`, resolving to the exact source commit used to read the descriptor; see [image tag variables](../../docs/configuration.md#image-tag-variables). CI publishes matching full-commit tags; see [image publishing](../../docs/development.md#continuous-integration-and-image-publishing). Grafana does not download plugins at startup, report analytics, or check for updates.

## Register and access

Add `metrics` to the platform configuration's `services` map, using the repository remote, branch, and descriptor path. For the mounted local-development repository:

```yaml
services:
    metrics:
        remote: local
        descriptorPath: /mnt/repo/services/metrics/metrics.sd.yaml
```

Merge this entry into the existing map, retaining other services. Commit the descriptor before reconciliation; local Git sources read committed content. See [Git configuration](../../docs/configuration.md#platform-configuration).

Open `https://metrics.internal.{baseDomain}` and sign in with a passkey. The Grafana resource is also available at `https://grafana--metrics.internal.{baseDomain}`. VictoriaMetrics is the default datasource. Select VictoriaLogs in Explore to query ingested logs.

PaaS resolves the service's persistent data binds on the Docker host. Claiming a new source commit selects new image SHA tags for the three custom workloads. The tags must be published before reconciliation can pull them.

## Built-in dashboards and application metrics

The descriptor declares the built-in dashboards as dashboard resources: **Docker overview** (`services/metrics/dashboards/docker-overview.json`) and **PaaS control plane** (`services/metrics/dashboards/paas-control-plane.json`). The control plane publishes them under `/var/lib/paas/platform/grafana/dashboards/metrics/`. Grafana mounts only the generated dashboard tree read-only at `/etc/grafana/dashboards` and loads the **Homelab PaaS** folder from it. Dashboard UIDs are derived from `[serviceId, resourceId, path]`. Edit the committed source JSON and redeploy to change dashboards; provisioning replaces them on publication. Datasource UID `victoriametrics` is stable. See [configuration](../../docs/configuration.md#dashboard-resources) and [dashboard publication](../../docs/reconciliation-and-deployments.md#dashboard-publication).

Docker overview covers running/stopped container counts, per-container CPU, memory and limits, network throughput, block I/O, and Engine capacity. CPU 100% means one fully used core; memory usage includes cache. Engine capacity describes the Docker host (the Linux VM on Docker Desktop), not a multi-host cluster. Engine totals ignore service/revision filters; per-container panels include only running containers.

The control plane exposes Prometheus text at private port **9090**, path `/metrics`. VictoriaMetrics scrapes `control-plane.paas.internal:9090` every 30 seconds over the metrics service network. Port 9090 is neither published nor routed through Envoy. All service networks contain the trusted control-plane peer; the platform maintains its `control-plane.paas.internal` DNS alias (distinct from valid resource names), and reconciles the attachment when required.

| Metric                                               | Meaning                                                                                              |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `paas_http_requests_total`                           | Completed control-plane HTTP requests by method and status, including health and authorization calls |
| `paas_http_request_duration_seconds_count`, `_sum`   | Request duration observations; dashboard shows mean latency                                          |
| `paas_reconciliations_total`                         | Actual per-service attempts by `success`/`failure`, excluding backoff skips                          |
| `paas_reconciliation_duration_seconds_count`, `_sum` | Attempt duration observations                                                                        |
| `paas_service_health`                                | Current management health, value 1 with a `health` label                                             |
| `paas_service_sync`                                  | Current management sync, value 1 with a `sync` label                                                 |

Health and sync reuse the shared management snapshots and their polling cadence. Removed services disappear from status metrics. Snapshot collection failures return HTTP 503 instead of silently exporting stale results. These request metrics describe the control plane; workload HTTP rates need application instrumentation/exporters.

The control plane uses the maintained [`@prometheus-io/client`](https://github.com/prometheus/client_js) library with an isolated registry. Durations are histograms and also export `_bucket` series for quantile queries; counters, gauges, escaping and Prometheus serialization are managed by the library.

Every service metric carries `serviceId` and `revision` (the first seven commit characters). Docker telemetry derives these from container ownership/source labels; it also normalizes the cluster label to `cluster`. Bootstrap containers with `homelab-paas.role=control-plane` or `homelab-paas.role=envoy` use `serviceId="paas"` for both metrics and logs. This telemetry mapping uses existing role labels and does not give bootstrap containers workload ownership. Non-PaaS containers use `serviceId="unmanaged"`; unavailable revisions use `revision="unknown"`, including Envoy without a source revision label. Engine-wide Docker metrics use unmanaged/unknown because they do not belong to a service. The full source revision is replaced by the short tag; specification fingerprints and arbitrary labels are excluded from telemetry. Logs receive the same normalized tags.

Control-plane request metrics use `serviceId="paas"` and its image build revision. Reconciliation metrics use the attempted desired revision (last known desired revision on Git failure); health uses active revision and sync uses desired revision. Unchanged workloads can legitimately retain older source revisions. Endpoint scrapes derive `cluster`, `serviceId`, `resourceId` and short lowercase `revision` from workload labels, retaining `containerId` and the target address to distinguish replicas and overlapping deployments. Supply `--build-arg BUILD_SHA=<full-sha>` when building the control-plane image locally; CI supplies it automatically.

Counters and duration observations reset on process restart. Each counter family retains at most 2,048 label sets, evicting the oldest inserted set; VictoriaMetrics retains previously ingested history for its configured retention period. HTTP labels omit paths, URLs, query parameters, users and credentials. Unknown methods collapse to `OTHER`.

## Container collection and resource budget

The collector uses upstream Telegraf's [supported custom build](https://github.com/influxdata/telegraf/blob/v1.39.3/docs/CUSTOMIZATION.md) to compile only the two Docker inputs, rename/regex/defaults tag processors and three required outputs. This avoids loading the stock image's hundreds of unrelated plugins. The pinned source archive has a build-time SHA-256 check; no compiler or build dependencies ship in the runtime image.

Telegraf discovers **all running containers on the same Docker Engine**, including bootstrap containers, this stack, and workloads outside PaaS. Through the [private telemetry broker](../../docs/networking-and-auth.md#docker-telemetry-broker), every 30 seconds it discovers containers and collects CPU, memory, network, block I/O, and state metrics. It follows stdout/stderr logs and sends batches every five seconds. Collection needs no connectivity to other service networks. Container names, images, and selected `homelab-paas.*` labels identify telemetry.

Metrics use VictoriaMetrics' InfluxDB ingestion API and remain queryable through the provisioned Prometheus datasource. For example, `docker_container_mem_usage` shows container memory usage. Logs use VictoriaLogs' Loki ingestion API; select VictoriaLogs in Grafana Explore and query `container_name:my-container`. Log records contain the original `message` and container identity in logfmt format.

Docker must expose logs through its logs API; Telegraf supports the `local`, `json-file`, and `journald` logging drivers. Files written only inside containers are not collected. Application metrics need instrumentation/exporters; Docker stats cannot supply them. Short-lived containers that stop between discovery passes can be missed. Host OS metrics remain outside this stack's scope.

VictoriaMetrics polls `http://control-plane.paas.internal:9090/discovery/metrics` using [Prometheus HTTP service discovery](https://docs.victoriametrics.com/victoriametrics/sd_configs/#http_sd_configs). The listener is private to the Docker networks and requires a scraper bearer token for discovery. PaaS generates the token in the mode-0600 `/var/lib/paas/platform/metrics-discovery.token` file, retains it across restarts and injects it into newly created [scraper workers](../../docs/configuration.md#metrics-endpoints-and-scraper-workers). Preserve that file with platform state. [Scraper networking](../../docs/networking-and-auth.md#metrics-scraper-connectivity) provides direct access to the targets.

Discovery reads the running workload inventory for the local cluster and uses each container's deployed metrics opt-in, port and path. It returns the IP on the workload's own service network and the scrape labels described above. Container identity preserves separate replica and overlapping deployment targets. The next successful poll reflects additions, replacements, endpoint changes, opt-outs and removals. The fixed control-plane scrape keeps its own configuration and `honor_labels: true` preserves exported per-service health and reconciliation identities.

Discovery returns HTTP 401 for invalid or missing credentials and HTTP 503 for Docker inventory failures. VictoriaMetrics logs failed refreshes and retries at the next interval. It keeps the last successful target set until discovery succeeds again. A fresh scraper starts with no workload targets until its first successful refresh, and a successful empty response clears the workload target list. The fixed control-plane scrape is independent of discovery.

Docker stdout/stderr collection is host-wide and independent of metrics labels or service-network access, covering control plane, Envoy, observability components, managed workloads and unmanaged containers. Persistent Telegraf positions and both stores' history survive restarts with retained volumes. Collection remains best-effort; outages can lose buffered records and containers disappearing between discovery passes can be missed.

Telegraf is limited to 0.1 CPU and 128 MiB RAM as a starting homelab budget, not a guaranteed requirement. It gathers aggregate rather than per-device metrics and bounds each output buffer to 1,000 records, in batches of 100. When storage is unavailable, retries consume that bounded buffer; overflow drops the oldest records. Buffers are in memory and pending records can be lost on restart. Persisted Docker log positions support resumption after graceful restarts, but this is not an exactly-once or lossless log archive. Tune limits/buffers for sustained traffic; check `docker stats` and collector logs for pressure or dropped records.

Run `sh scripts/test-metrics-images.sh` from the repository root to build images and verify provisioning, cross-network discovery, actual metrics/log ingestion, bootstrap service grouping, and collector restart in a disposable Docker Engine. It checks that Envoy metrics and logs belong to `paas`, workloads retain their service identity, and unlabelled containers and unknown roles remain unmanaged. The test requires permission to start a privileged test runner; the deployed collector itself is not privileged. Its CPU/memory sample describes that small fixture, not a production benchmark.
