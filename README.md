# homelab-paas

Run Git-managed services on a single Linux Docker host. The control plane manages Envoy, Tailscale, DigitalOcean DNS and TLS.

## Install

```sh
curl -fsSLo install.sh https://raw.githubusercontent.com/maxine4j/homelab-paas/main/prod/install.sh &&
    sudo bash ./install.sh
```

Have your base domain, a DigitalOcean DNS token and a one-time, non-ephemeral Tailscale enrollment key ready. The installer hides both credentials. Approve the device in Tailscale if prompted. See [production deployment](prod/README.md) for prerequisites and how to resume an interrupted install.

From a device on your tailnet, open the printed management URL. Enter the single-use code within 30 minutes, choose a username, enter your email and register a passkey. Add your first Git source in the [management UI](docs/management-ui.md).

## Local development

Use Node.js 24, the pnpm version pinned in `package.json`, and Docker Engine. On macOS, `./scripts/bootstrap.sh` installs the Homebrew tools and workspace dependencies.

```sh
nvm use
pnpm install --frozen-lockfile
```

Start Docker and launch the development environment.

```sh
pnpm dev:deploy
```

See [development](docs/development.md) for fixtures, browser sign-in, verification and shutdown.

Run the repository checks.

```sh
pnpm check
pnpm test
pnpm build
```

## Documentation

- [Production deployment](prod/README.md)
- [Architecture](docs/architecture.md)
- [Configuration and service descriptors](docs/configuration.md)
- [Networking and authentication](docs/networking-and-auth.md)
- [Reconciliation and deployments](docs/reconciliation-and-deployments.md)
- [Managed resources](docs/managed-resources.md)
- [Development](docs/development.md)
