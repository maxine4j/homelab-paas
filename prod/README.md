# Production deployment

This Compose bootstrap starts Envoy and the control plane on one Linux Docker host. The control plane creates workloads through Docker Engine. The platform is under development; check the [implemented runtime limits](../docs/configuration.md#implemented-deployment-mvp) before deploying applications.

## Prepare the host

For private service repositories, place SSH deploy keys under `/etc/homelab-paas/keys/` (directory `0700`, files `0600`) and configure each service's `privateKeyPath`, or supply an HTTPS `accessToken`. Arbitrary host key paths work with an explicit control-plane bind mount at the configured path. SSH trusts new host keys automatically and retains them in persistent Git caches. See [private Git repositories](../docs/configuration.md#private-git-repositories).

- Install Docker Engine and the Docker Compose plugin on a `linux/amd64` host, matching the [published images](../docs/development.md#continuous-integration-and-image-publishing). Enable Docker at host boot (on a systemd host: `sudo systemctl enable --now docker`).
- Reserve public TCP ports 80 and 443 for Envoy and allow them through the host firewall. Keep the Docker API and control-plane port 8080 private. The Compose file publishes only Envoy ingress. The control plane uses the [private Envoy admin socket](../docs/networking-and-auth.md#networking).
- Point the base domain and its wildcard at the host, for example `apps.example.com` and `*.apps.example.com`. Configure IPv6 records only if the host accepts IPv6 traffic. DigitalOcean must manage the DNS zone; provide an API token that can discover the zone and create/delete DNS challenge records. The host needs outbound access to Docker registries, Git, GitHub OAuth, DigitalOcean and Let's Encrypt. See [networking and TLS](../docs/networking-and-auth.md).
- Create a GitHub OAuth application with callback `https://auth.apps.example.com/auth/callback`, substituting your root/base domain. Have the admin's GitHub username ready for the sign-in allowlist.

Install Git, Bash, curl, and the standard `install`, `stty`, `od`, `tr`, and `sed` utilities. Run from an interactive terminal on the deployment host:

```sh
curl -fsSL https://raw.githubusercontent.com/maxine4j/homelab-paas/refs/heads/main/prod/install.sh | sudo bash
```

The [installer](install.sh) shallow-clones `main` into a private `/tmp/homelab-paas-{uuid}` checkout and removes it on exit. It asks for the root/base domain, admin's GitHub username, and ACME email, and shows the derived GitHub OAuth callback URL. The username becomes the initial entry in `auth.github.allowedUsers`. It reads the GitHub OAuth client ID, client secret, and DigitalOcean API token with hidden terminal input, generates a fresh 256-bit JWT signing key from `/dev/urandom` encoded as hexadecimal using `od`, and fills all platform settings into `config.yaml`. Credentials are never printed or passed as process arguments. The installer requires no Python runtime.

It installs `config.yaml` and `docker-compose.yaml` under `/etc/homelab-paas`, creates `/etc/homelab-paas/env` and `/var/homelab-paas`, and uses directory mode `0700` and file mode `0600`. Existing `/etc/homelab-paas` is refused without overwriting configuration or credentials; existing persistent state is retained. The installer does not install Docker or start containers. The control plane generates Envoy's bootstrap and discovery files under `/var/homelab-paas/_paas/envoy` at startup.

The control-plane image tag is pinned to the full commit SHA of the cloned `main`. Wait for that commit's CI image publication before pulling; if its build fails, choose an existing published full commit SHA or `vX.X.X` release in `/etc/homelab-paas/docker-compose.yaml`. There is no `latest` tag. Authenticate to GHCR on the host if the package is private, using the same user/context as the Compose commands below.

Open `/etc/homelab-paas/config.yaml` with a privileged editor (for example, `sudo nano /etc/homelab-paas/config.yaml`) only to add your service configurations. The installer has already supplied the domain, GitHub allowlist, ACME email, all platform credentials, and session signing key. All platform credentials live in this file; this bootstrap requires no `.env` file or credential environment overrides.

Add your services under `services`, replacing the empty mapping with service entries like the commented example. Use accessible HTTPS repositories and committed descriptors; authenticated Git remotes are deferred. See the authoritative [configuration contract](../docs/configuration.md). Keep `metadata.clusterId: prod` matched to both Compose cluster labels, and keep service names `paas` and `envoy` for internal discovery.

Prepare application bind-mount sources on the Docker host with the required ownership and permissions before adding descriptors. Docker creates missing directory sources and applies shared SELinux labels according to the [volume contract](../docs/configuration.md#volumes-and-resource-limits); file sources must already exist. For secret references, install `/etc/homelab-paas/env/{serviceId}.env` with mode `0600`; these are application secret files, separate from Compose interpolation. See [secrets](../docs/configuration.md#environment-variables-and-secrets).

The configuration directory is mounted writable into the control plane so [management edits](../docs/configuration.md#management-edits) can atomically replace the host configuration. The control plane writes persistent state and TLS private material under `/var/homelab-paas`; Envoy runs as root to read the restricted configuration files and bind the admin socket. Keep these directories restricted to host administrators. Docker socket access grants the control plane host-level control.

The Docker daemon socket is mounted without `z` or `Z` to preserve its host label. Use the Compose template's [SELinux settings](../docs/networking-and-auth.md#static-ingress-transport) for the trusted control-plane container.

On SELinux-enforcing hosts such as Fedora CoreOS, the Compose mounts use the shared `z` label for configuration, state and Envoy's generated directory. Docker relabels these dedicated directories when creating the containers. The certificate chain and private key remain together at `/var/homelab-paas/_paas/envoy/ingress.pem` with mode `0600`; see [TLS storage](../docs/networking-and-auth.md#tls). A permission-denied error reading that file can indicate an incorrect SELinux label even when the container runs as root.

Use the [Compose template](etc/homelab-paas/docker-compose.yaml) for the current mount contract. The generated Envoy directory is created by the control plane before its health check passes and Envoy starts. Filesystem migrations and legacy path fallbacks are not supported.

For the static listener upgrade, follow the [socket rollout requirements](../docs/networking-and-auth.md#static-ingress-transport).

## Start and verify

Run on the deployment host:

```sh
sudo docker compose -f /etc/homelab-paas/docker-compose.yaml up -d
```

Compose validates the configuration, pulls missing images, and starts both containers. Separate `config` and `pull` commands are unnecessary. For optional status and troubleshooting checks:

```sh
sudo docker compose -f /etc/homelab-paas/docker-compose.yaml ps
sudo docker compose -f /etc/homelab-paas/docker-compose.yaml logs --tail=100 paas envoy
curl --fail --head http://apps.example.com/
```

Substitute your domain. HTTP should redirect to HTTPS. Open `https://apps.example.com/` to verify the [management UI](../docs/management-ui.md), GitHub login and certificate; then verify each configured application's URL. Initial TLS provisioning requires working DNS and API credentials. A healthy control-plane probe alone does not confirm certificate issuance, accepted Envoy routes, or successful application deployments; check logs and the UI for failures.

Both bootstrap containers use `restart: unless-stopped`. With Docker enabled at boot, they restart after a host reboot unless explicitly stopped. Compose is not a boot service; its dependency health ordering applies to `compose up`, while Docker restart policies handle daemon restarts. After a reboot, verify bootstrap health and application routes again.

## Configuration and updates

Live settings can be saved through the management UI, or edited on the host and accepted by the periodic reload. See [configuration reload and management edits](../docs/configuration.md#platform-configuration-reload). For restart-required identity, ingress or auth/TLS mode changes, edit the host file and restart the control plane:

```sh
sudo docker compose -f /etc/homelab-paas/docker-compose.yaml restart paas
```

Descriptor changes are reconciled from committed Git revisions. Referenced application secret changes are reread on polling passes. See [reconciliation](../docs/reconciliation-and-deployments.md).

Retain `/var/homelab-paas`, configuration and secret files, generated credentials, and all application bind-mount data across restarts and updates. Bootstrap container replacement does not remove Docker-managed workloads or service networks. Do not prune platform resources or delete persistent state to repair deployment failures. Backups and disaster recovery remain operator responsibilities outside the current platform scope.

### Host-side control-plane upgrade and recovery

During a [control-plane update](../docs/reconciliation-and-deployments.md#control-plane-updates), avoid editing the installed Compose file, running another upgrade or pruning Docker resources. The management endpoint may be temporarily unavailable. From the host, check for `paas-<clusterId>-control-plane-updater` with `sudo docker ps -a`. While it exists, let the attempt finish. Use `sudo docker logs <updater-container>` to observe progress if needed.

Once the updater is gone, read `/var/homelab-paas/_paas/update/latest.yaml` if management remains unavailable. A `rollback-failed` outcome or an interrupted attempt can leave `recovery-<attemptId>.yaml` in the same directory. This private file contains the original container name, container and image IDs, and the original Compose file bytes in base64. Preserve it and keep it accessible only to trusted operators.

For an incomplete restore, inspect the saved container ID and image ID, any attempt-labelled replacement, and the current `services.paas.image` pin. Compare the installed bootstrap with the saved bytes before editing it, preserving intervening operator changes. Restore the prior pin or choose a known-good pinned release. If the original container still exists under a retired name, resolve any name conflict with the failed replacement, rename the prior container back and start it. If the original is unavailable, use the Compose recovery command below to recreate only `paas`. Preserve mounts, state and credentials, and verify Docker health, login and routes. Once recovery is verified and the updater is absent, archive the matching status and recovery files outside the update directory with restricted permissions to clear the unresolved recovery block.

Copy [upgrade-paas.sh](upgrade-paas.sh) to `~/upgrade-paas.sh` on the Docker host and run it over host access, including when the management UI is unavailable.

```sh
sudo bash ~/upgrade-paas.sh
```

Run one upgrade at a time. Use Docker Compose v2 with support for `up --wait` and `pull --policy`. Keep the `paas` image pin in the installed Compose file in the production template's unquoted `image:` format. The script resolves the latest `main` commit through Git, validates the installed Compose configuration with the proposed image pin, and pulls that commit's image before changing the running service. Wait for [CI image publication](../docs/development.md#continuous-integration-and-image-publishing) and authenticate to GHCR as the user running the script if required.

Compose replaces only `paas`. Envoy and application containers continue running on their existing networks. The installed Compose file is updated after the replacement passes its Docker health check, preserving the Envoy and network definitions. Verify logs, login, TLS and application routes using the [production checks](#start-and-verify).

If validation or pull fails, correct the reported issue and retry. If replacement or health verification fails, inspect the PaaS logs. To restore the prior image, use the installed Compose file, which still references it. The old image may need to be pulled again if [Docker cleanup](../docs/reconciliation-and-deployments.md#docker-disk-cleanup) removed its local copy.

```sh
sudo docker compose -f /etc/homelab-paas/docker-compose.yaml logs --tail=100 paas
sudo docker compose -f /etc/homelab-paas/docker-compose.yaml up -d --no-deps --wait --wait-timeout 120 paas
```

### Bootstrap or Envoy maintenance

Schedule a maintenance window for changes to Compose service definitions, Envoy's image or bootstrap, or the platform network. Review the release's bootstrap requirements, merge the required changes into the installed Compose file, and validate it with `docker compose config --quiet` before applying it. For changes that require both containers, bring up the updated `paas` first and wait for it to generate a healthy bootstrap. Then recreate Envoy with `docker compose up -d --no-deps --force-recreate envoy` against the installed file. Envoy recreation interrupts ingress. For network changes, plan the required detach and reattach operations for existing endpoints before replacing the network. Follow the [socket rollout requirements](../docs/networking-and-auth.md#static-ingress-transport) when changing the static ingress transport, and repeat the [production checks](#start-and-verify) after maintenance.
