# Configuration

Platform and service configuration contracts, including defaults and complete examples. See [architecture](architecture.md) for the host filesystem layout.

All platform and descriptor YAML is parsed through the canonical backend YAML utility. Syntax errors, duplicate keys, unresolved tags and other parser warnings fail validation; failures never include source excerpts or credential values. See [development](development.md#backend-infrastructure-boundaries) for the implementation boundary.

## Implemented deployment MVP

Static frontend bundles are also supported, including services containing only static resources. Their minimal configuration and repository confinement rules are defined in [static resources](#static-resources). Static ingress uses the same auth/TLS requirements as web ingress.

The current runtime supports one or more workload resources per service: any number of `web` resources with one replica each, and any number of `worker` resources with positive integer replica counts. Worker-only services do not publish ingress. Both workload types support `recreate` or `surge` deployment. Descriptors use the schema below with only `version`, `metadata`, and `resources` at the top level. Runtime-supported web fields are `type`, `image`, `ingress`, `primary`, optional `replicas: 1`, `rolloutStrategy` (`recreate` or `surge`), `healthcheckUrl`, `command`, literal or secret-reference `env` values, `volumes`, `metrics`, `hostPorts`, `devices`, `supplementaryGroups`, `limits`, and `termination.timeoutSeconds` (default 30, maximum 300). Workers support the same application settings, with `healthcheckPort` instead of `ingress`, multiple replicas, and optional `metricsScraper`. Unknown fields fail descriptor validation; unsupported runtime features fail a separate capability check before changing workloads. The public TypeScript types, Zod schema, and `parseDescriptor` validator in `@homelab-paas/shared-contracts` describe the complete service descriptor contract below. Platform configuration, runtime capability checks, and deployment state stay in the backend.

Managed databases/brokers, egress, web replicas beyond one, and removal of individual resources from descriptors are deferred. Removing a service from platform configuration triggers [orphaned workload cleanup](reconciliation-and-deployments.md#removal). See [workload ingress](#workload-ingress) for network and authentication requirements. The remaining service examples include capabilities beyond the deployed runtime.

Both workload types also support explicit [TCP and UDP host ports](#host-ports), restricted to one replica and recreate deployment, and optional [privileged mode](#privileged-mode).

## Platform configuration

The installer creates `/etc/paas/config.yaml` with the base domain and DigitalOcean API token. Its minimal shape is:

```yaml
ingress:
    baseDomain: apps.example.com
dns:
    digitalOcean:
        apiToken: replace-with-digitalocean-api-token
services: {}
```

The base domain is immutable after installation. Use a lowercase DNS name with at least two labels and at most 181 characters, leaving room for the longest workload hostname. The control plane derives its cluster ID from the base domain. Management is served at `https://paas.internal.{baseDomain}/` on Tailscale. The platform manages the gateway, DNS and wildcard TLS certificate. See [networking and authentication](networking-and-auth.md) for enrollment, ports and session policy.

`dns.publicIngressTarget` can specify a public IPv4 address, IPv6 address or DDNS hostname outside the base domain. Otherwise the platform discovers its public IPv4 address when a workload needs internet ingress. Keep the DigitalOcean token restricted to DNS access for the platform's zone. See the [ingress DNS runbook](networking-and-auth.md#tailscale-ingress-dns) for ownership and reconciliation.

The optional `releaseTrack` accepts `latest` (default) or `stable` and selects the release displayed in [Cluster → Versions](management-ui.md#paas-version-discovery). It can be changed live.

Optional Git and reconciliation settings accept positive integer seconds:

| Setting                                 | Default |
| --------------------------------------- | ------: |
| `git.pollIntervalSeconds`               |     300 |
| `git.operationTimeoutSeconds`           |      60 |
| `reconciliation.retryBackoffSeconds`    |       5 |
| `reconciliation.maxRetryBackoffSeconds` |      60 |

The maximum retry backoff must be at least the initial backoff. Git polling includes committed local-source discovery. See [targeted scheduling](reconciliation-and-deployments.md#targeted-scheduling-and-desired-inputs) and the separately managed [resource-health cadence](reconciliation-and-deployments.md#resource-health).

For normal remotes, `branch` defaults to `main` and `descriptorPath` defaults to `{serviceId}.sd.yaml` relative to the repository root. Git fetches the branch into a platform-owned repository and reads the descriptor at its resolved commit.

The special remote `local` reads committed descriptors from an existing Git repository mounted inside the control plane. It needs an absolute `descriptorPath`. Omit the branch to read the mounted repository's HEAD or set it to select a local ref. Uncommitted files are ignored.

```yaml
services:
    demo:
        remote: https://github.com/org/demo.git
    test-service:
        remote: local
        descriptorPath: /mnt/repo/services/test-service/test-service.sd.yaml
```

### Private Git repositories

Each `services.{serviceId}` source optionally accepts `privateKeyPath` for SSH or `accessToken` for HTTPS. Both may be omitted for public repositories. Supplying a key with a non-SSH remote, a token with a non-HTTPS remote, or both credentials fails configuration validation. SSH includes `ssh://git@host/path` and SCP-style `git@host:org/repo.git`. Credentials are rejected for `local` and filesystem remotes. Supplied tokens must be nonempty and contain no control characters; key paths must be absolute and contain no control characters.

```yaml
services:
    private-ssh:
        remote: git@github.com:org/private-repo.git
        privateKeyPath: /etc/paas/keys/private-repo
    private-https:
        remote: https://github.com/org/private-repo.git
        accessToken: replace-with-repository-access-token
```

Store SSH keys under `/etc/paas/keys/`, covered by the configuration directory mount. An absolute `privateKeyPath` elsewhere must be accessible inside the control-plane container. Restrict the key directory to mode `0700` and key files to `0600`, readable by the control-plane process. Use keys that work without an interactive passphrase prompt.

SSH runs noninteractively with `StrictHostKeyChecking=accept-new`: first-contact host keys are automatically trusted and saved, while changed keys fail. Each deployment and UI Git cache retains its own `known_hosts` file in persistent platform state. No manual host-key approval is required. An explicitly supplied key uses `IdentitiesOnly=yes`. HTTPS tokens use HTTP Basic authentication with username `x-access-token`; choose a repository token accepted by the Git host. Tokens are scoped to the configured repository URL and passed through the subprocess environment, without embedding them in remote URLs, command arguments or persisted Git configuration. Both descriptor and commit-metadata fetches use the configured credentials. Operators must protect configuration and logs under the [logging contract](development.md#backend-logging).

The management UI shows a token input for HTTPS and a key-path input for SSH, with neither for local sources. Tokens are never returned by the API. An unchanged redacted token is retained when saving the same service and remote; replacement and explicit removal are supported. Changing the repository clears credential drafts and requires entering credentials for the new source. See [management editing](#management-edits).

## Platform configuration reload

The control plane rereads `/etc/paas/config.yaml` every minute. Missing files, read or validation errors, and changes to the base domain retain the last accepted configuration and produce an error log. The initial configuration must load before startup can succeed.

Accepted changes apply to subsequent operations. Services added or changed are queued for reconciliation. Removing a service withdraws its routes and triggers [orphaned workload cleanup](reconciliation-and-deployments.md#removal). A new DigitalOcean token is used for subsequent DNS operations and certificate renewals.

### Management edits

The [management editor](management-ui.md) updates service sources, release track, DNS and timing settings. The base domain is read-only. The DigitalOcean API token appears as a replacement-only field with configured status. Clear the public ingress target to resume automatic public address discovery.

Repository access tokens are redacted in config and logs. An unchanged token is retained only for the same service ID and exact repository URL. Omitting a token from a submitted service removes it.

Saves share a serial queue with reloads. Each save checks the submitted revision against disk and the last accepted configuration, applies the requested fields to the disk values, validates the result, and atomically replaces the mode-`0600` file. The mounted configuration directory must be writable for replacement. Stale saves fail and leave prior settings in effect. Comments and YAML formatting may change. Successful saves return a redacted snapshot.

## Service descriptors

Each configured service has a descriptor named:

```text
{serviceId}.sd.yaml
```

The filename and repository path may be overridden in the platform configuration.

A service groups related resources—for example, an application, worker, database, and queue.

Service and resource IDs use lowercase kebab case and are at most 30 characters:

```text
^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$
```

The platform reserves `paas` and `auth` as service IDs and the `--` separator for resource hostnames. The descriptor’s `metadata.serviceId` must match its key in the platform configuration.

Each service may contain multiple web and static resources. Across both types, with more than one routable resource, exactly one must explicitly set `primary: true`; omitted or `false` values select secondary resources. A sole web or static resource is implicitly primary, including when `primary` is omitted or explicitly `false`. Other resource types do not participate in primary selection. Each web or static resource has its own [external hostname](networking-and-auth.md#external-ingress-and-authentication); the primary also receives the service hostname. Primary selection changes routing without replacing otherwise unchanged containers or static files.

```yaml
resources:
    app:
        type: web
        primary: true
        image: app:1
        ingress: { port: 3000, network: internet, auth: false }
    admin:
        type: web
        image: admin:1
        ingress: { port: 8080, network: internet, auth: true }
```

Resources are a discriminated union of `web`, `static`, `worker`, `postgres`, `rabbitmq`, and `dashboard`. Resources other than static and dashboard require a nonempty `image` and may set `limits` and `termination.timeoutSeconds` (positive integer seconds, maximum 300). Web and worker resources additionally accept `command`, `env`, `volumes`, [devices and supplementary groups](#devices-and-supplementary-groups) (`devices`, `supplementaryGroups`), `hostPorts`, `egress`, positive integer `replicas` (default 1), and `rolloutStrategy` (`recreate` by default, or `surge`). Web resources require an [ingress](#workload-ingress) object with an integer port from 1 to 65535. Workers require `healthcheckPort` (integer 1–65535) and reject `ingress`. Both accept optional `healthcheckUrl`, a relative HTTP path beginning with a single `/`. Omitted, undefined or null values disable HTTP health checks; there is no default URL. See [health checks](reconciliation-and-deployments.md#health-checks-and-termination) for readiness and polling behavior. When enabled, PaaS probes worker health endpoints on the container's service-network address; no host port, public route, or Envoy health check is created automatically. Workers with HTTP checks must listen on that container interface, rather than only loopback. Managed PostgreSQL and RabbitMQ resources accept no custom environment, credentials, volumes, devices, supplementary groups, replicas, or rollout strategy; see [managed resources](managed-resources.md).

### Workload ingress

Web and static resources accept `ingress.network` of `tailscale` (default) or `internet`, independently of `ingress.auth`, a boolean defaulting to `true`. With `auth: false`, clients on the selected network can access the workload without a platform session. All workloads serve over HTTPS on port 443. Port 80 redirects to HTTPS.

| Network     | Resource hostname                                 | Primary alias                       |
| ----------- | ------------------------------------------------- | ----------------------------------- |
| `tailscale` | `{resourceId}--{serviceId}.internal.{baseDomain}` | `{serviceId}.internal.{baseDomain}` |
| `internet`  | `{resourceId}--{serviceId}.public.{baseDomain}`   | `{serviceId}.public.{baseDomain}`   |

The primary alias uses the same network and authentication policy as its resource. See the [networking contract](networking-and-auth.md#ingress-authorization) for listener isolation and authentication.

### Static resources

```yaml
resources:
    site:
        type: static
        path: ../dist
        ingress: { network: internet, auth: true }
```

Only `type`, `path`, optional [ingress](#workload-ingress), and optional `primary` are accepted. Static ingress rejects `port`. The policy covers the entire bundle.

`path` is a nonempty directory path in the configured Git repository, relative to the service descriptor's directory. A leading `/` anchors it at the repository root, rather than the host root. For `services/frontend/service.sd.yaml`, `../dist` selects `services/dist` and `/dist` selects `dist` at repo root. `.` and `..` components are supported only while remaining inside the repository; any step above root is rejected, even if later components would return inside. `/` selects the repository root. NUL bytes and backslashes are rejected.

Bundles must already be built and committed. Only regular Git blobs from the descriptor's exact commit are published; uncommitted and untracked files are ignored. Symlinks and submodules within the selected bundle are rejected, including symlink paths used to select a bundle. Missing or non-directory paths fail reconciliation. No build command runs, and static resources have no image, container, replicas, environment, volumes or healthcheck configuration. See [static publication](reconciliation-and-deployments.md#static-publication) for replacement and recovery.

### Dashboard resources

```yaml
resources:
    charts:
        type: dashboard
        title: Docker overview
        path: services/metrics/dashboards/docker-overview.json
```

Dashboard resources publish Grafana dashboard definitions, discovered by Grafana through file provisioning. Dashboard-only services are supported, and dashboard resources may combine with workload resources in one service.

Only `type`, `title`, and `path` are accepted. The resource map key is the resource ID within the service. `title` is a nonblank display title shown by Grafana; it may differ from both the resource key and the source JSON's title. `path` is a required, normalized, repository-root-relative path ending in `.json`. Absolute paths, backslashes, control characters, empty segments, and `.` or `..` components are rejected.

Only regular Git blobs at the descriptor's exact commit are read; uncommitted and untracked files are ignored. Missing files, directories, symlinks, and submodules fail reconciliation and retain the prior publication. Dashboard resources have no image, container, service network, replicas, environment, volumes, ingress, or healthcheck configuration.

PaaS generates each dashboard's Grafana `uid`: the first 40 hexadecimal characters of SHA-256 over the UTF-8 JSON encoding of `[serviceId, resourceId, path]`. The platform overwrites the source JSON's `uid` and removes any database `id`; the descriptor `title` is authoritative. Title and content edits retain the UID, while changing the resource key or source path creates a new UID and removes the obsolete publication. The built-in metrics dashboards adopt generated UIDs, so links using their former `paas-docker` and `paas-control-plane` UIDs change. See [dashboard publication](reconciliation-and-deployments.md#dashboard-publication).

### Image tag variables

Resource `image` tags support `${COMMIT_ID:N}`, where `N` is a positive decimal integer without leading zeroes, no greater than the source commit hash length (40 for SHA-1 or 64 for SHA-256). For example:

```yaml
image: ghcr.io/example/foo:git-${COMMIT_ID:7}
```

PaaS replaces the variable with the first `N` characters of the exact Git commit used to read the descriptor. For a remote repository on branch `main`, this is the tip of `main` resolved by that fetch, even if the branch advances while reconciliation runs. Local sources use their resolved `HEAD` or explicit branch under the [Git source contract](#implemented-deployment-mvp). This is the source repository commit, not the last commit that changed the descriptor file.

Tags may combine literal text and multiple variables. Commit expansion applies only to resource image tags; literal environment values support the separate [domain templates](#environment-domain-templates). Variables in registry names, repository paths or image digests, unknown variables, malformed expressions, invalid lengths and expanded tags outside Docker's tag syntax (at most 128 characters) fail descriptor loading before workloads change. Literal image references retain existing behavior. Deployment and management inspection use the same expansion rules and each read's fetched revision. The image must already be published under the resolved tag; PaaS does not build or publish images.

### Environment domain templates

Literal `env[].value` strings on web and worker resources support these templates:

| Template             | Expansion                                                                   |
| -------------------- | --------------------------------------------------------------------------- |
| `${BASE_DOMAIN}`     | Configured `ingress.baseDomain`                                             |
| `${SERVICE_DOMAIN}`  | Primary alias for the service, using the primary resource's ingress network |
| `${RESOURCE_DOMAIN}` | Current web resource's own ingress hostname                                 |

Values are hostnames without a scheme, port or trailing slash. For example, `value: https://${SERVICE_DOMAIN}/` for a Tailscale primary on service `git` becomes `https://git.internal.apps.example.com/` with base domain `apps.example.com`. Workers can use the service alias when a primary web or static resource exists. An unavailable hostname template fails validation.

Templates can appear multiple times alongside literal text. Unknown or malformed `${...}` expressions fail descriptor validation before workloads change. Image commit variables are not supported in environment values. Secret-file contents, commands, volumes and other descriptor fields are never interpolated. Deployment, health/status comparisons and management inspection use the same expansion and configured domain; changing the base domain requires a control-plane restart under the configuration reload contract.

## Metrics endpoints and scraper workers

Web and worker resources optionally declare one unauthenticated HTTP metrics endpoint:

```yaml
metrics:
    port: 9091
    path: /metrics
```

`port` is a required integer from 1–65535. `path` defaults to `/metrics` and must be an absolute HTTP path starting with one slash; URLs, query strings, fragments, whitespace and control characters are rejected. Omitting `metrics` disables endpoint scraping. The platform adds reserved `homelab-paas.metrics.scrape=true`, `homelab-paas.metrics.port` and `homelab-paas.metrics.path` container labels and exposes that TCP port in Docker without publishing it on the host. Explicit [host ports](#host-ports) remain independent.

Workers alone may set `metricsScraper: true`. This selects trusted code with access to configured service networks in its cluster, adds the separate reserved `homelab-paas.metrics-scraper=true` label and injects reserved `PAAS_CLUSTER_ID` and `PAAS_METRICS_DISCOVERY_TOKEN`. The worker retains normal service/resource workload ownership. Omitted or false scraper settings disable this role. Changes to metrics or scraper settings trigger normal workload replacement. Omitted and explicit `/metrics` paths produce equivalent specifications. These settings do not opt containers into stdout/stderr collection.

See [scraper connectivity](networking-and-auth.md#metrics-scraper-connectivity) for attachment recovery and the [observability collection contract](../services/metrics/README.md#container-collection-and-resource-budget) for endpoint discovery and host-wide logs.

## Host ports

Web and worker resources may explicitly publish fixed TCP and UDP ports through Docker Engine:

```yaml
replicas: 1
rolloutStrategy: recreate
hostPorts:
    - protocol: tcp
      containerPort: 8096
      hostPort: 8096
      bindAddress: 127.0.0.1
    - protocol: udp
      containerPort: 7359
      hostPort: 7359
      bindAddress: 0.0.0.0
```

Every mapping requires `protocol` (`tcp` or `udp`), integer `containerPort` and `hostPort` in 1–65535, and an explicit literal IPv4 or IPv6 `bindAddress` without brackets or a zone identifier. Hostnames, dynamic ports, and port ranges are unsupported. The address refers to the Docker host. `127.0.0.1` and `::1` restrict publication to host loopback; `0.0.0.0` and `::` request wildcard publication. Actual IPv6 availability and dual-stack behavior depend on the Docker host and Engine configuration. Multiple host bindings may target the same container port. TCP and UDP may use the same numeric host port.

Omitted or empty `hostPorts` publishes nothing. Fixed bindings require exactly one replica and `recreate`; descriptors combining them with `surge` or more replicas fail validation. Adding, changing, or removing a binding replaces that resource. Recreate releases previous bindings before starting replacements, with expected downtime and no rollback guarantee if the new bind fails.

Validation rejects overlapping host address/port/protocol bindings anywhere within one descriptor before any workload changes. Equivalent IPv6 addresses and IPv4-mapped IPv6 addresses are compared canonically; the IPv6 wildcard is conservatively treated as overlapping both address families. Across services, other clusters, bootstrap containers, and existing host listeners, Docker remains the authority. An unavailable address, occupied port, or unsupported host configuration fails creation/startup and uses normal reconciliation retries; the platform does not reserve host ports in advance.

Published host traffic connects directly to the application. It bypasses Envoy authentication, TLS termination, routing, cookie stripping, and readiness gating. A web resource with `ingress.auth: true` or `ingress.network: tailscale` rejects TCP mappings that target its ingress container port on any address or host port. UDP and mappings to separate application ports, such as Forgejo SSH to container port 22, follow the normal binding rules. Bindings become reachable when Docker starts the container and the application listens, potentially before readiness succeeds, and remain reachable if later health checks fail. Applications and operators own authentication, encryption, firewall rules, and exposure for these ports. HTTP health checks still use the service network; UDP application readiness requires application-specific handling. Host publication also permits communication outside the service-network isolation boundary. It does not configure host networking, multicast forwarding, or device access.

## Environment variables and secrets

Web and worker resources may declare literal values or secret references:

```yaml
env:
    - name: FOO
      value: "123"
    - name: EXTERNAL_API_TOKEN
      secret: true
```

Literal values must be strings without NUL bytes. Environment names must be unique within a resource.

Secret references resolve by variable name from:

```text
/etc/paas/env/{serviceId}.env
```

For example, service `example-service-id` reads `/etc/paas/env/example-service-id.env`. This path must be readable inside the control-plane container. Service IDs follow the lowercase kebab-case identity rule above.

The file uses a strict single-line dotenv format: `NAME=value`, with optional whitespace around the name, equals sign and value. Blank lines and `#` comments are accepted. Single or double quotes preserve spaces and `#` within a value; values are literal, with no interpolation, escape processing, shell evaluation, `export` prefix, or multiline quoted strings. An empty assignment is a valid empty secret. Duplicate names, malformed assignments, unmatched quotes and NUL bytes fail resolution. Only variables explicitly declared by the descriptor are injected; unused file entries are ignored after syntax validation. Literal-only workloads do not require a secret file.

Missing, unreadable or invalid files and missing required names fail deployment before any workload or route changes. An existing working revision remains active. Failures use sanitized messages and the normal reconciliation retry backoff. Keep these operator-managed files restricted and update them atomically.

The [service Secrets editor](management-ui.md#service-secrets) merges write-only replacements into this file, preserving other existing variables and their values. An empty submitted value deletes that entry; handwritten empty assignments remain valid and are preserved unless explicitly edited. It creates/restricts the env directory to `0700` and atomically replaces the file with mode `0600`. Comments and original quoting are not preserved. Existing malformed files fail closed and require operator repair before editing. New values must round-trip the literal format above: CR, LF, NUL and values containing both single and double quotes are rejected rather than transformed. Values may contain literal backslashes, dollar signs, equals signs, hashes and surrounding spaces. The editor limits each replacement to 16384 characters, a request to 256 edits and 64 KiB, and the resulting file to 64 KiB. Reserved `PAAS_` names cannot be added. Saved unused variables remain available for future descriptors; they are not injected unless a resource declares a matching secret reference.

Missing-secret preflight collects the union of secret references across all workload resources before deployment. Failure events direct the user to the service's Secrets tab and retain every missing name in structured diagnostics, even when the bounded summary is truncated. After a durable accepted API save, desired inputs refresh promptly and affected services enter the serialized scheduler. Saving does not force replacement of unchanged specifications or bypass retry backoff. Rejected or failed writes do not invalidate accepted inputs.

Secret-resolution failures distinguish missing files, unreadable files, invalid dotenv syntax and missing variables. Diagnostics list all missing declared secret names, identify the container file path, and report the line for malformed or duplicate assignments. They never include file contents or secret values. On failure, the control plane inspects its cluster's uniquely identified running control-plane container and resolves the most specific Docker bind mount to report the actual host file to edit. Production's default mount maps the path above unchanged; local/custom mounts may map it elsewhere. Named volumes, absent/ambiguous container identities and unavailable Docker inspection leave the host path explicitly unavailable rather than assuming it equals the container path. These details are retained in [service events](reconciliation-and-deployments.md#service-events) and shown in both [management event views](management-ui.md#service-events).

Resolved desired inputs are cached independently of Docker observations. Secret files are re-read on accepted API writes, desired-input refresh and safety audit, including when Git is unchanged. External edits may take up to the next successful 15-minute audit to affect workloads; repair can additionally wait for deployment backlog, retry backoff and readiness. The resource specification fingerprint includes resolved environment values; changes to referenced values replace containers using the selected rollout strategy. Unchanged resolved values and changes to unused entries do not replace containers. Invalid refreshes cannot retain a cached successful desired specification. Raw values are never written to deployment state, labels or UI snapshots; labels contain only the specification hash. Operator failure logs follow the [backend logging contract](development.md#backend-logging).

Platform-generated environment-variable names are reserved. Conflicting user declarations fail validation.

## Volumes and resource limits

Web and worker resources may declare persistent volumes:

```yaml
volumes:
    - mountPath: /app/uploads
      readOnly: false
      ownership:
          uid: 472
          gid: 0
    - name: shared-cache
      mountPath: /app/cache
    - hostPath: /srv/media
      mountPath: /media
      readOnly: true
```

`mountPath` is an absolute normalized path inside the workload container, other than `/`. Mount destinations must be unique within each resource. Storage selection uses exactly one of these modes:

| Selector                      | Docker host source                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| Neither `hostPath` nor `name` | `/var/homelab-paas/{serviceId}/volumes/{resourceId}/{mountPath without its leading slash}` |
| `name: shared-cache`          | `/var/homelab-paas/{serviceId}/volumes/_shared-cache`                                      |
| `hostPath: /srv/media`        | `/srv/media`, unchanged                                                                    |

For service `metrics`, resource `grafana`, unnamed `mountPath: /var/lib/grafana` binds `/var/homelab-paas/metrics/volumes/grafana/var/lib/grafana`. The directory hierarchy is preserved without flattening or escaping. Unnamed mounts are isolated by service and resource; changing the mount destination selects different storage. Unnamed mount paths must not overlap within a resource: `/data` and `/data/cache` are rejected together. Use separate names or explicit absolute host paths when mounting nested destinations with independent storage.

`name` identifies a service-scoped storage root independently of the mount destination. It follows resource-ID syntax: lowercase letters, digits and single separating hyphens, starting with a letter, at most 63 characters; underscores are rejected. Resources in the same service using the same name share storage even at different mount destinations. Different names select separate storage. The `_` prefix separates named storage from resource directories. Named mounts retain their storage when their mount destinations change. `hostPath` and `name` are mutually exclusive.

`hostPath` must be an absolute normalized path on the **Docker host**; relative host paths are rejected. Both host and mount paths reject empty, `.` and `..` segments, repeated or trailing slashes, NUL bytes and colons (Docker's bind-string separator). `/` is accepted only as a host source. Absolute host sources may be outside `/var/homelab-paas/`; workloads and descriptor authors are trusted to choose host files or directories, including deliberate sharing. `readOnly` defaults to `false`. The old `source` and `target` fields are rejected.

One `hostPath` is reserved: `/etc/homelab-paas/grafana`, the control plane's writable directory where it publishes Grafana dashboard files. As a descriptor source it names that control-plane directory rather than an author-chosen Docker host path, and the bind must set `readOnly: true`. The platform resolves the running control-plane container's Engine-reported bind mapping to mount the same backing host directory at `mountPath`, so the workload and control plane share the published files. A writable request or an unresolved mapping fails deployment through normal retry handling. No other control-plane path is reserved; every other `hostPath` is used on the Docker host unchanged.

There is no migration or fallback for previous relative host paths. Existing host data is retained; operators must move it to the selected storage location or use an explicit absolute `hostPath` to continue mounting it.

Docker bind mounts use the resolved absolute host paths through the Engine API's `HostConfig.Binds`, with explicit `ro` or `rw` access and the shared SELinux `z` option. Docker relabels the source for access by multiple confined containers, including overlapping surge revisions. This changes host SELinux labels recursively, even for read-only mounts; choose dedicated application paths rather than system directories or paths requiring a different host policy. Unix ownership and permissions still apply.

Web and worker resources may set `selinuxLabeling: false` at resource level to disable SELinux label confinement for that container, mapped to Docker `HostConfig.SecurityOpt: ["label=disable"]`. Omitted or `true` retains Docker's default labeling and the same specification identity. Changing the effective setting replaces containers. This is separate from bind-mount `z` relabeling: relabeling a socket path does not grant permission to connect to its daemon. Use the opt-out only for trusted workloads requiring host access, such as Telegraf's Docker socket collector. It affects the entire container, not just one mount, and does not enable privileged mode, add capabilities, or bypass Unix permissions. Managed PostgreSQL and RabbitMQ reject this setting. See [Docker security options](https://docs.docker.com/reference/cli/docker/container/run/#security-opt).

Before creating a web or worker container, the platform assigns each writable mount source root to UID/GID `1000:1000` by default. Set `ownership: { uid: 472, gid: 0 }` on an individual volume to select a different numeric owner and group; both fields are required integers from `0` through `4294967294`. Add `ownership: false` to retain operator-managed ownership. These settings do not change the image's configured process user.

Ownership preparation applies to existing files and directories and to directories Docker creates for missing sources. Changes are nonrecursive: existing descendant ownership and contents are preserved, and the platform does not run chmod. Host chown semantics still apply, including clearing setuid/setgid bits where applicable. Read-only sources retain their ownership regardless of the ownership setting. Provision file sources and any required descendant ownership or permissions on the host before deployment. Managed PostgreSQL and RabbitMQ retain their resource-specific ownership requirements.

The control plane does not create, inspect or translate host paths using its own container filesystem. Ownership is prepared through Docker using a short-lived root helper per UID/GID pair from the running control-plane image, with only the selected source paths mounted, no network, and a read-only container root filesystem. All helpers must finish successfully before workload creation; failures enter normal deployment retry handling. Unusable sources fail preparation or container startup. Data belongs to the host and is retained when containers or resources are removed. Mount, access-mode and effective ownership-policy changes trigger replacement; omitted ownership and explicit `1000:1000` have the same specification identity, and read-only ownership settings do not affect identity. Existing writable volumes without an opt-out receive a one-time replacement after upgrading to the original ownership-preparation policy, even when their descriptor is unchanged. With `surge`, both revisions access the same host data concurrently; use `recreate` for applications that require exclusive access.

Resources may declare CPU and memory limits:

```yaml
limits:
    cpus: 1
    memoryMiB: 512
```

Both fields are optional. `cpus` is a positive CPU count (fractional values allowed), mapped to Docker `HostConfig.NanoCpus` by rounding `cpus × 1,000,000,000`. It must be at least one nanocpu and fit a safe integer after conversion. `memoryMiB` is a positive integer mapped to Docker `HostConfig.Memory` in bytes (`memoryMiB × 1,048,576`), also bounded to safe integer conversion. Omitted fields leave Docker's defaults in effect. Docker enforces additional host-specific minimums and capacity restrictions; invalid settings fail deployment. Limit changes replace containers through either rollout strategy.

## Devices and supplementary groups

Web and worker resources support simple Docker host device mappings, including Intel Quick Sync for applications such as Jellyfin:

```yaml
devices:
    - hostPath: /dev/dri
      mountPath: /dev/dri
      permissions: rwm
supplementaryGroups:
    - 44 # Example video GID; use the actual Docker host GIDs
    - 109 # Example render GID
```

`hostPath` names an existing device node or device directory on the **Docker host**; `mountPath` is its destination inside the workload container. Both must be absolute normalized paths other than `/`, without empty, `.` or `..` segments, trailing slashes, NUL bytes or colons. Device destinations must be unique. Docker maps directories' existing device nodes; newly added host nodes require container replacement. `permissions` defaults to `rwm` and accepts a nonempty subset in `r`, `w`, `m` order: read, write and device-node creation access in the device cgroup. These permissions do not override Unix ownership or mode bits.

Optional `supplementaryGroups` adds unique numeric Linux GIDs (0 through 4294967294) to the container process, allowing the image's configured user to access group-owned devices. Obtain the actual GIDs from the Docker host's device ownership; group names and image group IDs may differ. Image entrypoints that switch users and drop supplementary groups may require image-specific configuration to preserve device access. Group ordering is immaterial. Neither option is available on managed PostgreSQL or RabbitMQ resources.

The Engine API receives `HostConfig.Devices` and `HostConfig.GroupAdd`. Device mappings are separate from ordinary bind volumes and do not apply the volume SELinux `z` relabel option. The operator must provision compatible host drivers, application/image hardware acceleration support, device permissions and any required SELinux device-access policy. The control plane neither changes the host nor checks device existence through its own filesystem; Docker reports unavailable devices or denied access through normal deployment failures and retries.

Device paths, permissions and supplementary group changes replace web and worker containers with the configured rollout strategy. Devices may be shared between replicas and surge revisions; use recreate and one replica where the device or application requires exclusive access. Omitted or empty device/group lists retain the existing workload specification identity. NVIDIA runtimes/device requests and GPU scheduling are outside this contract.

## Privileged mode

Web and worker resources accept an optional `privileged` boolean at resource level, for example `resources.app.privileged: true`. Docker receives `HostConfig.Privileged: true` for that workload container. Privileged mode grants all Linux capabilities and access to host devices. Enable it only for trusted workloads and descriptor sources.

Omitting `privileged` or setting it to `false` uses Docker's unprivileged default and the same workload specification identity. Changing the effective value replaces containers through the configured rollout strategy. Static and managed resources reject the field.

## Example platform configuration

```yaml
version: 1

metadata:
    clusterId: prod

ingress:
    baseDomain: apps.example.com
    httpPort: 80
    httpsPort: 443

auth:
    github:
        clientId: replace-me
        clientSecret: replace-me
        allowedUsers:
            - your-github-username

    session:
        issuer: homelab-paas
        audience: homelab-paas
        signingKey: replace-with-a-long-random-secret
        ttlSeconds: 43200

git:
    pollIntervalSeconds: 300
    operationTimeoutSeconds: 60

reconciliation:
    retryBackoffSeconds: 10
    maxRetryBackoffSeconds: 300

tls:
    acme:
        email: admin@example.com
    dns:
        provider: digitalocean
        credentials:
            apiToken: replace-me

services:
    example:
        remote: git@github.com:example/example.git
        branch: main
        descriptorPath: example.sd.yaml
        credentials:
            sshPrivateKeyPath: /etc/homelab-paas/git/id_ed25519
            knownHostsPath: /etc/homelab-paas/git/known_hosts

    another-service:
        remote: https://github.com/example/another-service.git
        # branch defaults to main
        # descriptorPath defaults to another-service.sd.yaml
```

## Example service descriptor

```yaml
# example.sd.yaml
version: 1

metadata:
    serviceId: example
    description: A web application, worker, database, and queue
    labels:
        owner: homelab

resources:
    app:
        type: web
        image: ghcr.io/example/app:1.0.0
        replicas: 1
        rolloutStrategy: surge

        ingress:
            network: internet
            auth: true
            port: 3000

        healthcheckUrl: /healthcheck # optional; enables HTTP checks

        termination:
            timeoutSeconds: 60

        egress:
            - another-service

        env:
            - name: FOO
              value: "123"
            - name: EXTERNAL_API_TOKEN
              secret: true

        volumes:
            - hostPath: /srv/example/uploads
              mountPath: /app/uploads
              readOnly: false

        limits:
            cpus: 1
            memoryMiB: 512

    worker:
        type: worker
        image: ghcr.io/example/app:1.0.0
        healthcheckPort: 8081
        healthcheckUrl: /healthcheck
        command:
            - node
            - dist/worker.js
        rolloutStrategy: recreate

        egress:
            - another-service

        termination:
            timeoutSeconds: 60

        limits:
            cpus: 0.5
            memoryMiB: 256

    store:
        type: postgres
        image: postgres:17

        limits:
            cpus: 1
            memoryMiB: 1024

    queue:
        type: rabbitmq
        image: rabbitmq:4

        limits:
            cpus: 0.5
            memoryMiB: 512
```

The corresponding user-managed secret file contains only application secrets:

```dotenv
# /etc/homelab-paas/env/example.env
EXTERNAL_API_TOKEN=replace-me
```

Database and broker credentials are generated, persisted, and injected automatically.

See [networking and authentication](networking-and-auth.md) for ingress and egress behaviour, [reconciliation and deployments](reconciliation-and-deployments.md) for rollout and health-check fields, and [managed resources](managed-resources.md) for generated connection variables.
