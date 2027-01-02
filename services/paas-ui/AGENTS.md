# Management UI

The management UI and its API contract are defined in [management UI](../../docs/management-ui.md). Keep behaviour within that scope unless explicitly requested.

Keep setup and passkey sign-in separate from authenticated management views. Verify changes to these flows with the browser fixtures described in [development](../../docs/development.md#integration-and-e2e-tests).

Follow the root [agent instructions](../../AGENTS.md). Read [development](../../docs/development.md) when changing tooling, dependencies, shared contracts, or verification.

Use the existing React/Vite setup with Node.js 24, pnpm, TypeScript, Vitest, and Oxc. Import public contracts from `@homelab-paas/shared-contracts`; do not duplicate schemas or import backend implementation into the UI.

Ask the owner before adding a third-party dependency.
