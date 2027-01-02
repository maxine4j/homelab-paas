#!/usr/bin/env bash

# Parse the complete function before doing work when stdin is a pipe.
main() (
    set -euo pipefail
    umask 077

    fail() { printf '%s\n' "$1" >&2; exit 1; }
    [[ $(id -u) == 0 ]] || fail 'Run as root: sudo bash ~/upgrade-paas.sh'
    for tool in git docker mktemp mv rm sleep; do
        command -v "$tool" >/dev/null || fail "Required command missing: $tool"
    done
    config_dir=/etc/homelab-paas
    state_dir=/var/homelab-paas
    pin="$config_dir/image"
    [[ -f "$pin" && ! -L "$pin" ]] || fail 'A standalone installation with /etc/homelab-paas/image is required.'
    previous_image=$(< "$pin")
    repository=ghcr.io/maxine4j/homelab-paas
    [[ "$previous_image" =~ ^ghcr\.io/maxine4j/homelab-paas(:[[:alnum:]_][[:alnum:]_.-]{0,127}|@sha256:[a-f0-9]{64})$ ]] || fail 'Invalid installed image pin.'

    checkout=$(mktemp -d /tmp/homelab-paas-upgrade.XXXXXXXXXX)
    proposal=
    cleanup() {
        rm -rf -- "$checkout"
        [[ -z "$proposal" ]] || rm -f -- "$proposal"
    }
    trap cleanup EXIT
    git clone --depth 1 --single-branch --branch main https://github.com/maxine4j/homelab-paas "$checkout"
    revision=$(git -C "$checkout" rev-parse HEAD)
    [[ "$revision" =~ ^[0-9a-f]{40}$ ]] || fail 'Could not resolve the main commit SHA.'
    source "$checkout/prod/control-plane.sh"
    image="$repository:$revision"
    docker pull "$image" || fail 'Could not pull the PaaS image. Check CI publication and GHCR access.'

    prior=$(docker container inspect --format '{{.Id}} {{.Image}} {{index .Config.Labels "homelab-paas.cluster"}} {{index .Config.Labels "homelab-paas.role"}}' "$control_plane_name")
    read -r prior_id prior_image cluster role <<< "$prior"
    [[ "$cluster" == prod && "$role" == control-plane && "$prior_image" == "$(docker image inspect --format '{{.Id}}' "$previous_image")" ]] || fail 'The installed pin and control-plane container do not match.'
    retired="$control_plane_name-retired"
    if docker container inspect "$retired" >/dev/null 2>&1 || docker container inspect paas-prod-control-plane-updater >/dev/null 2>&1; then
        fail 'An earlier upgrade needs attention before another upgrade can start.'
    fi
    proposal=$(mktemp "$config_dir/.image.upgrade.XXXXXXXXXX")
    printf '%s\n' "$image" > "$proposal"
    candidate=
    rollback() {
        trap - INT TERM
        if [[ -n "$candidate" ]]; then docker rm -f "$candidate" >/dev/null || fail 'Could not remove the replacement. See the production recovery instructions.'; fi
        docker rename "$prior_id" "$control_plane_name" || fail 'Could not restore the prior container name.'
        docker start "$prior_id" >/dev/null || fail 'Could not restart the prior control plane.'
        fail "The upgrade failed. The previous container and image pin ($previous_image) were restored."
    }
    docker stop "$prior_id" >/dev/null || fail 'Could not stop the control plane.'
    if ! docker rename "$prior_id" "$retired"; then
        docker start "$prior_id" >/dev/null || fail 'Could not restart the prior control plane.'
        fail 'Could not reserve the control-plane container name.'
    fi
    trap rollback INT TERM
    candidate=$(create_control_plane "$image" "$config_dir" "$state_dir") || rollback
    docker start "$candidate" >/dev/null || rollback
    deadline=$((SECONDS + 120))
    while ((SECONDS < deadline)); do
        health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$candidate") || rollback
        case "$health" in
            healthy) break ;;
            unhealthy) rollback ;;
        esac
        sleep 1
    done
    [[ "$health" == healthy && $(< "$pin") == "$previous_image" ]] || rollback
    mv -f -- "$proposal" "$pin" || rollback
    trap - INT TERM
    docker rm "$prior_id" >/dev/null || fail 'The new control plane is healthy, but the retired container could not be removed.'
    printf 'PaaS is healthy at %s. Verify login and application routes.\n' "$revision"
)

main "$@"
