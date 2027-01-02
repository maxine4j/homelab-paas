# Production installation

## Prepare the host

The published appliance image targets `linux/amd64`. Use an x86-64 Linux host with Docker Engine 28 or newer, Bash, curl and the standard Linux utilities used by the installer, including `flock`. Run from an interactive terminal with sudo. Keep the Docker API and control-plane port 8080 private.

Use a base domain managed by DigitalOcean DNS. Prepare a DigitalOcean token with access to its DNS records and a one-time, non-ephemeral Tailscale enrollment key. The browser you use for onboarding must be on the same tailnet as the gateway. Reserve TCP 80 and 443 if you plan to publish internet workloads.

## Install

```sh
curl -fsSLo install.sh https://raw.githubusercontent.com/maxine4j/homelab-paas/main/prod/install.sh &&
    sudo bash ./install.sh
```

Run the downloaded file from your terminal. Piping the script into `sudo bash` can leave the installer stopped at the base domain prompt on affected Ubuntu versions. [Ubuntu bug 2150073](https://bugs.launchpad.net/bugs/2150073)

Enter the base domain and DigitalOcean token when prompted. The installer checks up to 30 commits on the first-parent history of `main` for the newest published image, pins its GHCR digest, and runs the image to initialize configuration and authentication storage. It starts the control plane, then requests the Tailscale key when the gateway is ready. Both credentials are entered with terminal echo disabled.

If your tailnet requires approval, approve the device in the Tailscale admin console. The installer reports gateway enrollment, Envoy readiness, DNS and TLS. When the management HTTPS endpoint is ready, the installer prints its URL and a single-use setup code. Open the URL from the tailnet and enter the code, your username and email. Register one passkey to open the dashboard. The code expires after 30 minutes. See [first sign-in](../docs/management-ui.md#first-sign-in).

Rerun the same command after an interruption or to issue a replacement code while onboarding is incomplete. The installer resumes from the saved configuration and pinned image. A gateway awaiting approval retains its enrollment. Completed onboarding uses the existing administrator passkey.

For new containers, the installer configures Docker to check the control plane's loopback `/health` endpoint with the image's BusyBox `wget` every five seconds, with a three-second timeout and ten retries. Resuming installation reuses the existing container, and upgrades retain its configured health check.

## Manage the appliance

Register service sources and manage secrets in the dashboard. See [platform configuration](../docs/configuration.md) and the [filesystem layout](../docs/architecture.md#configuration-and-filesystem-layout). Preserve `/etc/paas`, `/var/lib/paas` and all application mounts across outages and upgrades.

For startup or ingress failures, locate the labelled containers and inspect their logs.

```sh
sudo docker ps -a --filter label=homelab-paas.role
sudo docker logs --tail=100 <container-name>
```

Verify the gateway approval and the DigitalOcean DNS zone if installation remains pending. Check the management URL and its TLS certificate from a device on the tailnet. [Ingress lifecycle](../docs/networking-and-auth.md#networking)

Use the [Versions workflow](upgrade.md) to upgrade the control plane.
