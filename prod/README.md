# Production installation

The installer starts one standalone Docker container named `homelab-paas-prod`. PaaS creates and reconciles Envoy, the optional Tailscale gateway, and service workloads through Docker Engine.

## Prepare the host

Install Docker Engine and Git on a Linux host. Reserve the configured HTTP and HTTPS ports, normally TCP 80 and 443, and allow ingress through the firewall. Keep the Docker API and control-plane port 8080 private. Configure DigitalOcean DNS and a GitHub OAuth application for the selected domain.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/maxine4j/homelab-paas/refs/heads/main/prod/install.sh | sudo bash
```

The installer asks for the domain, GitHub administrator, ACME email, GitHub OAuth credentials, and DigitalOcean token. It prints the derived OAuth callback, hides credential input, and generates a session signing key. It clones `main` into a temporary directory, pulls the image tagged with that commit, installs the private configuration and image pin, and starts the control plane. If the image is unavailable, wait for CI publication and check GHCR access. Run the installer with an interactive terminal. It refuses an existing `/etc/homelab-paas`.

Add service sources under `services` in `/etc/homelab-paas/config.yaml`. Use [private Git repository configuration](../docs/configuration.md#private-git-repositories) for private sources, and write application secrets to `/etc/homelab-paas/env/{serviceId}.env`. Restrict credential files to mode `0600`. Provision host bind mounts according to the [volume contract](../docs/configuration.md#volumes-and-resource-limits).

The control plane mounts `/etc/homelab-paas`, `/var/homelab-paas`, and the Docker socket. The first two binds use shared SELinux relabeling. PaaS generates Envoy’s bootstrap, discovery, TLS, and socket paths in the state directory, and mounts only the required ingress directories into Envoy. Docker socket access grants the control plane host-level control. Both containers use `unless-stopped`. [Ingress lifecycle](../docs/networking-and-auth.md#networking)

## Start and verify

```sh
sudo docker ps --filter label=homelab-paas.cluster=prod
sudo docker logs --tail=100 homelab-paas-prod
sudo docker logs --tail=100 paas-prod-envoy
```

Check the management URL from its configured network. Verify the trusted certificate, sign-in, and each published application’s URL. Initial TLS provisioning requires working DigitalOcean access. The control-plane Docker health check reports process availability. Envoy’s logs and the application URLs verify ingress.

Live settings reload after edits. For restart-required changes, run `sudo docker restart homelab-paas-prod`. Keep `/etc/homelab-paas`, `/var/homelab-paas`, and all application mounts across upgrades or recovery.

## Host-side control-plane upgrade and recovery

Use the management UI’s [Versions workflow](../docs/management-ui.md#control-plane-update-api) for normal upgrades. For a standalone installation without UI access, download and run [`upgrade-paas.sh`](upgrade-paas.sh) as root. It pulls the published `main` commit, replaces the control-plane container, verifies Docker health, then updates `/etc/homelab-paas/image`. If startup or health fails, it restarts the previous container. Schedule ingress maintenance for changes to the Envoy specification because PaaS replaces Envoy when that specification changes.

Do not run a host upgrade or prune Docker objects while a management update is active. For an interrupted management update, inspect `/var/homelab-paas/_paas/update/` and the labelled updater and control-plane containers. Restore the intended prior container under its original name and the matching image pin, then verify its health and ingress. Keep the recovery record until both are verified. [Update transaction and rollback](../docs/reconciliation-and-deployments.md#control-plane-updates)

### Switch an existing Compose installation

Use a maintenance window. Keep the existing configuration, state and Compose file until the standalone container passes verification. Check that no updater is active and pull a published image from the new release before stopping anything. From a checkout of that release, run the following on the host with the release’s image reference substituted for `<published-image>`.

```sh
sudo docker pull <published-image>
sudo docker compose -f /etc/homelab-paas/docker-compose.yaml rm -sf paas
sudo bash -s -- <published-image> "$PWD/prod/control-plane.sh" <<'SH'
set -euo pipefail
umask 077
source "$2"
printf '%s\n' "$1" > /etc/homelab-paas/image
container=$(create_control_plane "$1" /etc/homelab-paas /var/homelab-paas)
docker start "$container"
SH
```

PaaS replaces the uniquely labelled Envoy peer and reattaches existing service bridges. The Tailscale reconciler repairs its own bridge. After verifying login and application routes, archive the old Compose file outside the active configuration directory. Leave workload containers, networks, volumes, and gateway state in place.
