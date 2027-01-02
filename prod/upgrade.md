# Upgrade the production platform

Open **Versions** in the management dashboard. **Latest** follows published main builds. Select **Stable** to follow published version tags. Choose an available update and keep the dashboard open while it reconnects.

The updater pulls the immutable candidate before stopping the current control plane. The replacement keeps its settings and storage mounts. It must pass Docker health and answer management HTTPS within 60 seconds of starting. The pinned image changes only after those checks pass. A failure restores the previous container and pin. **Versions** retains the attempt history.

If an interrupted update requires operator recovery, inspect `/var/lib/paas/platform/update/` and the labelled updater, replacement and prior containers. Restore the intended container under its original name and the matching pin in `/var/lib/paas/platform/update/image`, then check its ingress and management sign-in. Keep the recovery record until both checks pass. Avoid Docker pruning during an active update. See the [update transaction](../docs/reconciliation-and-deployments.md#control-plane-updates).
