#!/usr/bin/env bash

# Parse the complete function before doing work when stdin is a pipe.
main() (
    set -euo pipefail
    umask 077

    fail() { printf '%s\n' "$1" >&2; exit 1; }

    [[ $(id -u) == 0 ]] || fail 'Run as root: sudo bash ~/upgrade-paas.sh'
    for tool in git docker mktemp mv rm; do
        command -v "$tool" >/dev/null || fail "Required command missing: $tool"
    done
    config_dir=/etc/homelab-paas
    compose_file="$config_dir/docker-compose.yaml"
    [[ -f "$compose_file" ]] || fail 'Existing /etc/homelab-paas/docker-compose.yaml is required.'

    checkout=$(mktemp -d /tmp/homelab-paas-upgrade.XXXXXXXXXX)
    proposal=
    cleanup() {
        rm -rf -- "$checkout"
        [[ -z "$proposal" ]] || rm -f -- "$proposal"
    }
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM
    printf 'Cloning the latest main branch…\n'
    git clone --depth 1 --single-branch --branch main https://github.com/maxine4j/homelab-paas "$checkout"
    revision=$(git -C "$checkout" rev-parse HEAD)
    [[ "$revision" =~ ^[0-9a-f]{40}$ ]] || fail 'Could not resolve the main commit SHA.'

    # Stage beside the installed file so Compose uses the same project directory
    # and the final rename is atomic.
    proposal=$(mktemp "$config_dir/.docker-compose.upgrade.XXXXXXXXXX")
    image=ghcr.io/maxine4j/homelab-paas
    image_line="        image: $image:"
    image_tag='^([[:alnum:]_][[:alnum:]_.-]{0,127})([[:blank:]]+([#].*)?)?$'
    in_paas=false
    matches=0
    while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ "$line" == '    paas:' ]]; then
            in_paas=true
        elif [[ "$line" =~ ^[[:space:]]{0,4}[^[:space:]#] ]]; then
            in_paas=false
        fi
        if $in_paas && [[ "$line" == "$image_line"* && "${line#"$image_line"}" =~ $image_tag ]]; then
            previous_image="$image:${BASH_REMATCH[1]}"
            line="$image_line$revision${BASH_REMATCH[2]}"
            matches=$((matches + 1))
        fi
        printf '%s\n' "$line"
    done < "$compose_file" > "$proposal"
    [[ "$matches" == 1 ]] || fail 'Expected one pinned PaaS image in the installed Compose file. Use the production template layout.'

    compose=(docker compose -f "$proposal")
    "${compose[@]}" config --quiet || fail 'Proposed Compose configuration is invalid. Correct the installed configuration and retry.'
    printf 'Pulling %s:%s…\n' "$image" "$revision"
    "${compose[@]}" pull --policy always paas || fail 'Could not pull the PaaS image. Check CI publication and GHCR access, then retry.'

    replacement_failed() {
        printf 'Inspect the PaaS logs: docker compose -f %s logs --tail=100 paas\n' "$compose_file" >&2
        fail "The upgrade did not complete. The installed Compose file still references $previous_image. See the recovery steps in prod/README.md."
    }

    printf 'Starting PaaS at %s and waiting for health…\n' "$revision"
    "${compose[@]}" up -d --no-deps --pull never --wait --wait-timeout 120 paas || replacement_failed
    container=$("${compose[@]}" ps -q paas) || replacement_failed
    [[ -n "$container" ]] || replacement_failed
    health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$container") || replacement_failed
    [[ "$health" == healthy ]] || replacement_failed
    mv -f -- "$proposal" "$compose_file" || replacement_failed
    printf 'PaaS is healthy at %s. Verify logs, login, TLS and application routes.\n' "$revision"
)

main "$@"
