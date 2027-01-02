#!/usr/bin/env bash

set +x

# Parse the complete function before doing work when stdin is curl's pipe.
main() (
    set -euo pipefail
    umask 077

    fail() { printf '%s\n' "$1" >&2; exit 1; }
    [[ $(id -u) == 0 && $(uname -s) == Linux ]] || fail 'Run on the Linux Docker host using sudo bash.'
    for tool in curl docker flock install mktemp mv rm sleep stty timeout; do
        command -v "$tool" >/dev/null || fail "Required command missing: $tool"
    done

    config_dir=/etc/paas
    state_dir=/var/lib/paas
    runtime_dir=/run/paas
    repository=ghcr.io/maxine4j/homelab-paas
    github=https://api.github.com/repos/maxine4j/homelab-paas/commits
    pin="$state_dir/platform/update/image"
    key_file="$runtime_dir/enrollment.key"
    marker="$state_dir/platform/initialized"
    staged_config="$config_dir/.bootstrap.yaml"
    pending=
    tty_settings=
    cleanup() {
        if [[ -n "$tty_settings" ]]; then stty "$tty_settings" <&3; fi
        if [[ -n "$pending" ]]; then rm -f -- "$pending"; fi
    }
    trap cleanup EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    engine() { docker --host unix:///var/run/docker.sock "$@"; }
    version=$(engine version --format '{{.Server.Version}}') || fail 'Start Docker Engine on the local Unix socket.'
    [[ "$version" =~ ^([0-9]+)\. && "${BASH_REMATCH[1]}" -ge 28 ]] || fail 'Docker Engine 28 or newer is required.'

    for directory in "$runtime_dir" "$state_dir" "$state_dir/platform" "$state_dir/platform/update" "$config_dir"; do
        [[ ! -L "$directory" ]] || fail "Refusing a symbolic link at $directory."
        install -d -m 0700 "$directory"
        [[ -O "$directory" && -d "$directory" ]] || fail "Expected a private root-owned directory at $directory."
    done
    [[ ! -L "$runtime_dir/install.lock" ]] || fail 'Unsafe installer lock.'
    exec 9>"$runtime_dir/install.lock"
    flock -n 9 || fail 'Another installer is running on this host.'

    terminal() {
        if [[ -z "$tty_settings" ]]; then
            { exec 3<>/dev/tty; } 2>/dev/null || fail 'An interactive terminal is required to finish setup.'
            tty_settings=$(stty -g <&3)
        fi
    }

    hidden() {
        terminal
        stty -echo <&3
        printf '%s' "$1" >&3
        IFS= read -r -u 3 REPLY || fail 'Could not read credential from the terminal.'
        stty "$tty_settings" <&3
        printf '\n' >&3
        [[ -n "$REPLY" ]] || fail 'Credential must not be empty.'
    }

    bootstrap() {
        engine run --rm -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
            --log-driver none --volume "$config_dir:/etc/paas:z" --volume "$state_dir:/var/lib/paas:z" \
            --entrypoint node "$image" dist/bootstrap/install-main.js "$1"
    }

    github_sha() {
        curl -fsS --connect-timeout 10 --max-time 30 \
            -H 'Accept: application/vnd.github.sha' "$github/$1"
    }

    select_image() {
        local head revision ref result description line offset
        head=$(github_sha main) || fail 'Could not resolve main from GitHub.'
        [[ "$head" =~ ^[a-f0-9]{40}$ ]] || fail 'GitHub returned an invalid main revision.'
        # Walk the first-parent history anchored to the observed main head.
        for ((offset = 0; offset < 30; offset++)); do
            revision=$head
            if ((offset > 0)); then
                revision=$(github_sha "$head~$offset") || fail 'Could not read main ancestry from GitHub.'
                [[ "$revision" =~ ^[a-f0-9]{40}$ ]] || fail 'GitHub returned an invalid ancestor revision.'
            fi
            ref="$repository:$revision"
            if description=$(engine manifest inspect "$ref" 2>&1); then
                printf 'Pulling main image %s…\n' "$revision" >&2
                result=$(engine pull "$ref") || fail 'The published image could not be pulled from GHCR.'
                while IFS= read -r line; do
                    if [[ "$line" =~ ^Digest:\ (sha256:[a-f0-9]{64})$ ]]; then
                        printf '%s@%s\n' "$repository" "${BASH_REMATCH[1]}"
                        return
                    fi
                done <<< "$result"
                fail 'Docker did not report a valid registry digest for the published image.'
            elif [[ "$description" != 'manifest unknown' ]]; then
                fail 'GHCR could not check the image manifest. Verify network and registry access.'
            fi
        done
        fail 'No published image was found in the latest 30 main commits.'
    }

    record_private() {
        local path=$1 value=$2
        [[ ! -e "$path" && ! -L "$path" ]] || fail "Refusing to replace $path."
        pending=$(mktemp "$path.XXXXXXXXXX")
        printf '%s\n' "$value" > "$pending"
        mv -- "$pending" "$path"
        pending=
    }

    if [[ -e "$pin" || -L "$pin" ]]; then
        [[ -f "$pin" && ! -L "$pin" && -O "$pin" ]] || fail 'Unsafe installed image pin.'
        image=$(< "$pin")
    else
        [[ ! -e "$marker" && ! -e "$config_dir/config.yaml" ]] || fail 'The installed image pin is missing.'
        image=$(select_image) || exit 1
    fi
    [[ "$image" =~ ^ghcr\.io/maxine4j/homelab-paas@sha256:[a-f0-9]{64}$ ]] || fail 'The image pin is not an immutable GHCR reference.'
    if ! engine image inspect "$image" >/dev/null 2>&1; then
        engine pull "$image" >/dev/null || fail 'The pinned control-plane image could not be pulled.'
    fi
    if [[ ! -e "$pin" ]]; then
        [[ $(bootstrap protocol </dev/null) == 1 ]] || fail 'The published image does not yet support appliance installation.'
        record_private "$pin" "$image"
    fi

    if [[ -e "$config_dir/config.yaml" || -L "$config_dir/config.yaml" ]]; then
        identity=$(bootstrap identity </dev/null) || fail 'Cannot resume the configured appliance.'
    elif [[ -e "$staged_config" || -L "$staged_config" ]]; then
        identity=$(bootstrap initialize </dev/null) || fail 'Cannot resume saved initialization.'
    else
        [[ ! -e "$marker" && ! -L "$marker" && ! -e "$state_dir/platform/auth/auth.sqlite" && ! -L "$state_dir/platform/auth/auth.sqlite" ]] \
            || fail 'Existing appliance state requires its initialization files.'
        terminal
        printf 'Base domain: ' >&3
        IFS= read -r -u 3 base_domain || fail 'Could not read the base domain.'
        hidden 'DigitalOcean API token: '
        identity=$(printf '%s\n%s\n' "$base_domain" "$REPLY" | bootstrap initialize) || fail 'Cannot initialize the appliance.'
        unset REPLY
    fi
    IFS=$'\t' read -r cluster hostname setup <<< "$identity"
    [[ "$cluster" =~ ^paas-[a-f0-9]{16}$ && "$hostname" =~ ^paas\.internal\.[a-z0-9.-]+$ && "$setup" =~ ^(incomplete|complete)$ ]] \
        || fail 'Invalid appliance identity.'
    name="paas-$cluster-control-plane"

    if engine container inspect "paas-$cluster-control-plane-updater" >/dev/null 2>&1; then
        fail 'A control-plane update is in progress. Retry after it finishes.'
    fi
    if current=$(engine container inspect --format '{{.Id}} {{.Image}} {{.State.Running}} {{index .Config.Labels "homelab-paas.cluster"}} {{index .Config.Labels "homelab-paas.role"}}' "$name" 2>/dev/null); then
        read -r container image_id running owner role <<< "$current"
        pinned_id=$(engine image inspect --format '{{.Id}}' "$image") || fail 'Cannot inspect the installed image.'
        [[ "$image_id" == "$pinned_id" && "$owner" == "$cluster" && "$role" == control-plane ]] \
            || fail "The existing $name container does not match this installation."
    else
        container=$(engine create --name "$name" --init --restart unless-stopped --stop-timeout 5 \
            --security-opt label=type:spc_t --security-opt label=level:s0 \
            --label "homelab-paas.cluster=$cluster" --label homelab-paas.role=control-plane \
            --volume "$config_dir:/etc/paas:z" --volume "$state_dir:/var/lib/paas:z" \
            --volume "$runtime_dir:/run/paas:z" --volume /var/run/docker.sock:/var/run/docker.sock \
            --health-cmd 'node -e "fetch(\"http://127.0.0.1:8080/health\").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"' \
            --health-interval 5s --health-timeout 3s --health-retries 10 "$image") || fail 'Could not create the control-plane container.'
        running=false
    fi
    if [[ "$running" != true ]]; then
        engine start "$container" >/dev/null || fail 'Could not start the control plane. Check Docker logs.'
    fi

    url="https://$hostname"
    printf 'Management URL: %s\n' "$url"
    if [[ "$setup" == complete ]]; then
        printf 'Onboarding is complete. Sign in with your passkey.\n'
        exit 0
    fi

    deadline=$((SECONDS + 300))
    key_entered=false
    previous=
    while ((SECONDS < deadline)); do
        if progress=$(timeout 12s docker --host unix:///var/run/docker.sock exec "$container" node dist/bootstrap/install-main.js progress 2>/dev/null); then
            IFS=$'\t' read -r gateway reason envoy tls dns management <<< "$progress"
            if [[ "$progress" != "$previous" ]]; then
                printf 'Gateway: %s (%s) | Envoy ready: %s | TLS ready: %s | DNS: %s\n' "$gateway" "$reason" "$envoy" "$tls" "$dns"
                previous=$progress
                if [[ "$gateway" == pending-approval ]]; then
                    printf 'Approve the gateway in the Tailscale admin console. This installer will continue when approved.\n'
                fi
            fi
            if [[ "$management" == true && "$dns" == verified ]]; then
                code_result=$(bootstrap setup-code </dev/null) || fail 'Could not issue a setup code.'
                if [[ "$code_result" == complete ]]; then
                    printf 'Onboarding is complete. Sign in with your passkey.\n'
                else
                    IFS=$'\t' read -r setup_code _ <<< "$code_result"
                    [[ "$setup_code" =~ ^[A-Za-z0-9_-]{16}$ ]] || fail 'Invalid setup code response.'
                    terminal
                    printf 'Single-use setup code (expires in 30 minutes): %s\n' "$setup_code" >&3
                fi
                exit 0
            fi
            if [[ "$gateway" == recovery-required ]]; then
                fail 'The gateway identity is unavailable. Inspect the Tailscale node state and Docker logs.'
            fi
            if [[ "$gateway" == waiting-for-key && "$key_entered" == false && ! -e "$key_file" && ! -L "$key_file" ]]; then
                hidden 'One-time, non-ephemeral Tailscale enrollment key: '
                [[ "$REPLY" =~ ^[a-zA-Z0-9_-]+$ && ${#REPLY} -le 512 ]] || fail 'Invalid Tailscale enrollment key format.'
                record_private "$key_file" "$REPLY"
                unset REPLY
                key_entered=true
                deadline=$((SECONDS + 300))
            fi
        fi
        sleep 2
    done
    fail 'Installation is still pending. Check gateway approval, DigitalOcean DNS and control-plane Docker logs, then rerun the installer.'
)

main "$@"
