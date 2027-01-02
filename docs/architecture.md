# Architecture

These documents define the intended platform. Existing code may still need to be aligned with these requirements.

## Overview

homelab-paas is a single-host platform for running microservices and self-hosted applications such as Jellyfin.

The stack consists of:

- Docker Engine for containers, networks, and storage mounts.
- Envoy for external ingress, inter-service routing, and load balancing.
- A single TypeScript/Node.js control-plane container.

The control plane manages Git reconciliation, Docker resources, Envoy configuration, Tailscale enrollment, DigitalOcean DNS, TLS certificates and managed resource credentials. It serves the [management UI and API](management-ui.md) on the tailnet. The Koa router delegates aggregation to an injected frontend service. Platform configuration edits and secret redaction belong to the configuration service.

Only the [installer](../prod/README.md) initializes authentication storage. SQLite holds setup state, users, passkeys and revocable sessions. Startup requires an existing database bound to the configured base domain. [First sign-in](management-ui.md#first-sign-in) creates the administrator. Deployment state stays in YAML.

The Docker client exposes low-level network, container, and image operations through platform-owned types. It validates Engine responses and translates failures into sanitized typed errors. Inspection returns absence explicitly; callers decide whether missing resources are acceptable. The Docker service owns platform labels, naming, image resolution, and service-scoped container and network helpers. Container queries include stopped containers and validate deployment identity labels. Lifecycle operations verify ownership; stopping or removing an absent container succeeds. Service-network preparation validates the cluster's control-plane and Envoy identities before creating or attaching resources. Reconcilers use these helpers to observe actual state and compare it with the descriptor's desired state. `ReconcilerService` fetches committed descriptors through the Git service, validates them, and delegates to resource reconcilers. `start.ts` composes these layers with deployment strategies and networking. Reconciliation and management inspection share the [three-tier Git cache](reconciliation-and-deployments.md#shared-git-cache); remote refresh and health/retry reconciliation run on independent schedules.

[Production installation](../prod/README.md) starts a standalone control-plane container. It manages one Envoy, one Tailscale gateway and the application workloads through Docker Engine. [Development](development.md#local-container-environment) and container tests use the same infrastructure lifecycle.

The control plane reconciles its pinned Envoy and gateway images at startup, after Docker events or a subscription reconnect, and on periodic health checks. It repairs missing, stopped, unhealthy and drifted containers, pulling a replacement image before stopping the current container. Docker allows five seconds for graceful termination before forcing the process to stop. Envoy's infrastructure drain is bounded to ten seconds. Workloads follow their own [termination policy](reconciliation-and-deployments.md#removal).

Published internet routing intent controls both public port bindings. Startup validates the persisted intent and closes host publications if it cannot read it. A change recreates Envoy and confirms discovery against the replacement. The control plane recreates runtime sockets and reattaches the gateway after replacement.

Independent health and management inspection share an injected backend [runtime observation component](reconciliation-and-deployments.md#shared-runtime-observations). Deployment and ownership operations keep fresh Docker observations. The [reconciliation scheduler and desired-input cache](reconciliation-and-deployments.md#targeted-scheduling-and-desired-inputs) serialize affected services and recover persisted retry deadlines without periodic healthy-service deployment passes. Management/observational change notifications remain separate from desired-input scheduling, so updating a snapshot cannot request a deployment.

One [Docker event watcher and serialized safety audit](reconciliation-and-deployments.md#docker-events-and-safety-audit) feed the scheduler through invalidation hints. The stream connects before initial inventory; reconnect and periodic audits recover missed events without blocking consumption. Live mutable settings remain independently observed through platform-owned Docker types.

## Initial scope

The platform supports:

- Git-managed service descriptors.
- Web, static, worker, PostgreSQL, RabbitMQ, and dashboard resources.
- HTTPS ingress with independent network and authentication choices per web or static resource.
- Inter-service HTTP communication through Envoy.
- Recreate and surge deployments.
- Multiple web or worker replicas.
- Persistent host storage.
- Simple explicit host device mappings and numeric supplementary groups; see [devices](configuration.md#devices-and-supplementary-groups).
- Explicit TCP and UDP host ports for web and worker applications; see the [host-port contract](configuration.md#host-ports).

The initial version excludes multi-host scheduling, internal authorization, backups, disaster recovery, automated database upgrades, and cross-service database or broker endpoints.

## Configuration and filesystem layout

| Host path                                                              | Purpose                                                             |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `/etc/paas/config.yaml`                                                | Platform configuration and credentials                              |
| `/etc/paas/env/{serviceId}.env`                                        | User-managed service secrets                                        |
| `/var/lib/paas/platform/auth/auth.sqlite`                              | Users, passkeys, sessions and onboarding                            |
| `/var/lib/paas/platform/envoy/`                                        | Generated Envoy bootstrap and discovery                             |
| `/var/lib/paas/platform/grafana/dashboards/{serviceId}/`               | Generated dashboard JSON and publication manifests                  |
| `/var/lib/paas/platform/git/{repositoryHash}/repo.git/`                | Shared bare Git repository                                          |
| `/var/lib/paas/platform/ingress-dns.yaml`                              | Retained ingress DNS ownership, pending changes and action outcomes |
| `/var/lib/paas/platform/ingress-dns-actions.yaml`                      | Host-local operator requests for ingress DNS ownership              |
| `/var/lib/paas/platform/tailscale/`                                    | Gateway enrollment, daemon state and forwarding configuration       |
| `/var/lib/paas/platform/telemetry/`                                    | Metrics transport credentials                                       |
| `/var/lib/paas/platform/tls/`                                          | ACME account key and the `ingress/` certificate and SDS files       |
| `/var/lib/paas/platform/update/`                                       | Image pin, current attempt and release history                      |
| `/var/lib/paas/services/{serviceId}/resources/{resourceId}/`           | Managed resource storage and generated `credentials.env`            |
| `/var/lib/paas/services/{serviceId}/volumes/`                          | Named and resource-scoped application volumes                       |
| `/var/lib/paas/services/{serviceId}/{state,events,health,routes}.yaml` | Service checkpoints, events, sampled health and desired routes      |
| `/var/lib/paas/services/{serviceId}/static/`                           | Published static bundles and manifests                              |
| `/run/paas/envoy-admin/`, `/run/paas/static-ingress/`                  | Unix sockets recreated on startup                                   |

The control plane mounts `/etc/paas`, `/var/lib/paas`, `/run/paas` and the Docker socket. It resolves generated bind sources through the control plane’s actual host mounts. Explicit absolute host paths name the Docker host filesystem directly. See [volume configuration](configuration.md#volumes-and-resource-limits).

Envoy mounts `platform/envoy/` and `platform/tls/ingress/` read-only. Its writable admin socket directory is separate from the read-only ingress socket directory. Grafana mounts only the generated dashboard tree read-only. Its application data lives in a service volume. See [dashboard publication](reconciliation-and-deployments.md#dashboard-publication).

Startup creates the storage and socket directories. Platform state, runtime directories and secret directories use mode `0700`. Configuration and credential files use mode `0600`. The dashboard tree is readable by the Grafana runtime through its dedicated bind mount.

The [six-hour cleanup](reconciliation-and-deployments.md#docker-disk-cleanup) reclaims generated artifacts and retains application data and credentials. DNS ownership and operator requests survive service removal. Status responses omit secrets. See the [backend logging contract](development.md#backend-logging).

### Tailscale gateway state

The enrollment record at `/var/lib/paas/platform/tailscale/enrollment.json` is bound to the cluster and retained together with the corresponding `node/` daemon state. The gateway mounts only `node/` and the generated `forward/` directory. Preserve their ownership and permissions with the rest of the platform state.

During setup the installer stages an owner-only enrollment key at `/run/paas/enrollment.key`. The gateway worker removes this file before submitting the key and records the submission before sending it. It observes the daemon to distinguish approval, success and an unsettled attempt. Pending approval retains the original identity. Established or lost identities cannot accept an initial enrollment key.

See [configuration](configuration.md) for input formats, [networking and authentication](networking-and-auth.md) for traffic and identity, [reconciliation and deployments](reconciliation-and-deployments.md) for lifecycle behaviour, and [managed resources](managed-resources.md) for database and broker presets.
