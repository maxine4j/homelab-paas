#!/usr/bin/env bash

control_plane_name=homelab-paas-prod

create_control_plane() {
    local image=$1 config_dir=$2 state_dir=$3
    docker create --name "$control_plane_name" --init --restart unless-stopped \
        --security-opt label=type:spc_t --security-opt label=level:s0 \
        --label homelab-paas.cluster=prod --label homelab-paas.role=control-plane \
        --volume "$config_dir:/etc/homelab-paas:z" \
        --volume "$state_dir:/var/homelab-paas:z" \
        --volume /var/run/docker.sock:/var/run/docker.sock \
        --health-cmd "node -e \"fetch('http://127.0.0.1:8080/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))\"" \
        --health-interval 5s --health-timeout 3s --health-retries 10 \
        "$image"
}
