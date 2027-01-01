#!/bin/sh
# Headscale preauthorizes devices. Model the daemon's approval signal while preserving real registration.
if [ "$*" = 'status --json --peers=false' ] && [ -f /var/lib/tailscale/fixture-pending-approval ]; then
  status=$(/usr/local/bin/tailscale-real "$@") || exit $?
  printf '%s\n' "$status" | sed 's/"BackendState": "Running"/"BackendState": "NeedsMachineAuth"/'
else
  exec /usr/local/bin/tailscale-real "$@"
fi
