#!/bin/sh
# Run against a disposable Engine: never collect the developer host's logs.
set -eu

if [ "${1:-}" != --inner ]; then
    root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
    cd "$root"
    runner="metrics-test-$$"
    telemetry_tls=$(mktemp -d)
    cleanup() {
        docker logs "$runner" > "artifacts/$runner-engine.log" 2>&1 || true
        docker rm -fv "$runner" >/dev/null 2>&1 || true
        rm -rf "$telemetry_tls"
    }
    mkdir -p artifacts
    trap cleanup EXIT
    (
        umask 077
        cd "$telemetry_tls"
        mkdir server client
        openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=metrics-test-ca -keyout ca.key -out server/ca.pem
        cp server/ca.pem client/ca.pem
        for peer in server client; do
            openssl req -new -newkey rsa:2048 -nodes -subj "/CN=telemetry-$peer" -keyout "$peer/key.pem" -out "$peer.csr"
            if [ "$peer" = server ]; then
                printf '%s\n' 'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:control-plane.paas.internal' > "$peer.ext"
            else
                printf '%s\n' 'extendedKeyUsage=clientAuth' > "$peer.ext"
            fi
            openssl x509 -req -in "$peer.csr" -CA server/ca.pem -CAkey ca.key -CAcreateserial \
                -extfile "$peer.ext" -days 1 -out "$peer/cert.pem"
        done
        rm -f server/ca.srl
    )
    for component in grafana victoriametrics telegraf; do
        docker build --build-arg BUILD_SHA=abcdef0123456789abcdef0123456789abcdef01 -f "services/metrics/$component.Dockerfile" -t "homelab-paas/metrics-$component:ci" .
    done
    docker build --build-arg BUILD_SHA=abcdef0123456789abcdef0123456789abcdef01 \
        -f services/paas/Dockerfile -t homelab-paas/paas:metrics-ci .
    docker pull victoriametrics/victoria-logs:v1.53.0
    docker pull node:24-alpine
    docker run -d --privileged --name "$runner" -e DOCKER_TLS_CERTDIR= docker:28.0.1-dind >/dev/null
    ready=false
    for attempt in $(seq 1 60); do
        if docker exec "$runner" docker info >/dev/null 2>&1; then ready=true; break; fi
        sleep 1
    done
    [ "$ready" = true ] || { echo 'Private Engine did not start'; exit 1; }
    docker save node:24-alpine homelab-paas/paas:metrics-ci homelab-paas/metrics-grafana:ci homelab-paas/metrics-victoriametrics:ci homelab-paas/metrics-telegraf:ci victoriametrics/victoria-logs:v1.53.0 |
        docker exec -i "$runner" docker load
    docker cp "$0" "$runner:/test-metrics.sh"
    docker cp scripts/fixtures/metrics-server.mjs "$runner:/metrics-server.mjs"
    docker cp scripts/fixtures/metrics-discovery.mjs "$runner:/metrics-discovery.mjs"
    docker cp scripts/fixtures/validate-dashboards.mjs "$runner:/validate-dashboards.mjs"
    docker cp scripts/fixtures/publish-dashboards.mjs "$runner:/publish-dashboards.mjs"
    docker cp services/metrics/metrics.sd.yaml "$runner:/metrics-sd.yaml"
    docker cp services/metrics/dashboards "$runner:/metrics-dashboards"
    docker cp "$telemetry_tls/server" "$runner:/telemetry-server"
    docker cp "$telemetry_tls/client" "$runner:/telemetry-client"
    docker exec "$runner" sh /test-metrics.sh --inner
    exit
fi

diagnostics() {
    docker ps -a
    docker network ls
    for container in grafana victoriametrics victorialogs telegraf fixture managed paas-control-plane paas-envoy unknown-role; do
        docker logs --tail 80 "$container" 2>&1 || true
    done
    docker exec paas-control-plane node -e 'fetch("http://victoriametrics:8428/api/v1/targets").then(r=>r.text()).then(console.log)' 2>&1 || true
}
trap diagnostics EXIT
docker network create --label homelab-paas.cluster=fixture --label homelab-paas.service=metrics paas-fixture-metrics >/dev/null
docker network create --internal unrelated >/dev/null
# Exercise the compiled control-plane exporter with deterministic observations.
export PAAS_METRICS_DISCOVERY_TOKEN=metrics-smoke-fixture-token
docker create --name paas-control-plane --network paas-fixture-metrics --network-alias control-plane.paas.internal \
    -e PAAS_METRICS_DISCOVERY_TOKEN \
    -v /var/run/docker.sock:/var/run/docker.sock:ro -v dashboard-publication:/etc/homelab-paas/grafana \
    -v /telemetry-server:/telemetry-server:ro \
    --label homelab-paas.role=control-plane --label homelab-paas.cluster=fixture homelab-paas/paas:metrics-ci \
    node metrics-server.mjs >/dev/null
docker cp /metrics-server.mjs paas-control-plane:/app/services/paas/metrics-server.mjs
docker cp /metrics-discovery.mjs paas-control-plane:/app/services/paas/metrics-discovery.mjs
docker cp /validate-dashboards.mjs paas-control-plane:/app/services/paas/validate-dashboards.mjs
docker cp /publish-dashboards.mjs paas-control-plane:/app/services/paas/publish-dashboards.mjs
docker start paas-control-plane >/dev/null
docker exec paas-control-plane mkdir -p /fixture-src/services/metrics
docker cp /metrics-sd.yaml paas-control-plane:/fixture-src/services/metrics/metrics.sd.yaml
docker cp /metrics-dashboards paas-control-plane:/fixture-src/services/metrics/dashboards
# Publish the real metrics descriptor through the compiled fixture pipeline;
# Grafana must discover its dashboards from the shared publication directory.
publish_dashboards() { docker exec paas-control-plane node publish-dashboards.mjs "$@"; }
uid_of() { printf '%s\n' "$1" | awk -v resource="$2" '$1 == "uid" && $2 == resource {print $3}'; }
publishes=$(publish_dashboards publish)
docker_uid=$(uid_of "$publishes" docker-overview)
cp_uid=$(uid_of "$publishes" paas-control-plane)
[ "$(printf '%s\n%s\n' "$docker_uid" "$cp_uid" | grep -Ec '^[0-9a-f]{40}$')" = 2 ]
[ "$docker_uid" != "$cp_uid" ]
docker run -d --name victoriametrics --network paas-fixture-metrics -e PAAS_METRICS_DISCOVERY_TOKEN \
    -v metrics-data:/storage \
    --label homelab-paas.cluster=fixture --label homelab-paas.service=metrics \
    --label homelab-paas.resource=victoriametrics --label homelab-paas.revision=abcdef0123456789 \
    --label homelab-paas.spec=fixture --label homelab-paas.metrics-scraper=true \
    --label homelab-paas.metrics.scrape=true --label homelab-paas.metrics.port=8428 --label homelab-paas.metrics.path=/metrics \
    homelab-paas/metrics-victoriametrics:ci >/dev/null
docker run -d --name victorialogs --network paas-fixture-metrics -v logs-data:/storage \
    --label homelab-paas.cluster=fixture --label homelab-paas.service=metrics \
    --label homelab-paas.resource=victorialogs --label homelab-paas.revision=abcdef0123456789 \
    --label homelab-paas.spec=fixture --label homelab-paas.metrics.scrape=true \
    --label homelab-paas.metrics.port=9428 --label homelab-paas.metrics.path=/metrics \
    victoriametrics/victoria-logs:v1.53.0 -storageDataPath=/storage >/dev/null
# The image must not bake dashboard JSON; only the published directory feeds Grafana.
docker run --rm --entrypoint sh homelab-paas/metrics-grafana:ci -c \
    'test ! -e /etc/homelab-paas && test ! -e /etc/grafana/dashboards &&
     test -z "$(find /etc /usr/share/grafana /opt \( -name docker-overview.json -o -name paas-control-plane.json \) 2>/dev/null)"'
# Empty persistent data must not hide the baked plugin.
docker run -d --name grafana --network paas-fixture-metrics -v grafana-data:/var/lib/grafana \
    -v dashboard-publication:/etc/homelab-paas/grafana:ro \
    --label homelab-paas.cluster=fixture --label homelab-paas.service=metrics \
    --label homelab-paas.resource=grafana --label homelab-paas.revision=abcdef0123456789 \
    --label homelab-paas.spec=fixture --label homelab-paas.metrics.scrape=true \
    --label homelab-paas.metrics.port=3000 --label homelab-paas.metrics.path=/metrics \
    homelab-paas/metrics-grafana:ci >/dev/null
request() { docker exec grafana curl --max-time 5 -fsS "$@"; }
discovery() { docker exec paas-control-plane node metrics-discovery.mjs "$@"; }
await_contains() {
    expected=$1
    shift
    for attempt in $(seq 1 90); do
        if result=$(request "$@" 2>/dev/null) && { [ -z "$expected" ] || printf '%s' "$result" | grep -Fq "$expected"; }; then return; fi
        sleep 1
    done
    echo "Expected response containing: $expected" >&2
    return 1
}
await_gone() {
    for attempt in $(seq 1 90); do
        if ! request "$@" >/dev/null 2>&1; then return; fi
        sleep 1
    done
    echo "Expected HTTP failure for: $*" >&2
    return 1
}
await_contains 'VictoriaMetrics' http://localhost:3000/api/datasources
await_contains 'VictoriaLogs' http://localhost:3000/api/datasources
await_contains 'victoriametrics-logs-datasource' http://localhost:3000/api/plugins/victoriametrics-logs-datasource/settings
await_contains 'Docker overview' http://localhost:3000/api/dashboards/uid/"$docker_uid"
await_contains 'PaaS control plane' http://localhost:3000/api/dashboards/uid/"$cp_uid"
docker exec paas-control-plane node validate-dashboards.mjs
await_contains 'abcdef0' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=paas_service_health{serviceId="demo",revision="abcdef0",health="Healthy"}'
await_contains 'abcdef0' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=grafana_build_info{serviceId="metrics",revision="abcdef0"}'
[ "$(docker exec grafana curl --max-time 5 -sS -o /dev/null -w '%{http_code}' \
    http://control-plane.paas.internal:9090/discovery/metrics)" = 401 ]
vm_config=$(request http://victoriametrics:8428/config)
if printf '%s' "$vm_config" | grep -Fq "$PAAS_METRICS_DISCOVERY_TOKEN"; then
    echo 'Discovery credential exposed by VictoriaMetrics config' >&2
    exit 1
fi
discovery stack
docker cp /telemetry-server/ca.pem grafana:/tmp/telemetry-ca.pem
docker exec -u 0 grafana chmod 0644 /tmp/telemetry-ca.pem
if request --cacert /tmp/telemetry-ca.pem https://control-plane.paas.internal:9091/_ping; then
    echo 'Telemetry listener accepted a client without a certificate' >&2
    exit 1
fi
docker run -d --name telegraf --network paas-fixture-metrics --memory 128m --cpus 0.1 \
    -v /telemetry-client:/etc/telegraf/telemetry:ro -v telegraf-state:/var/lib/telegraf \
    homelab-paas/metrics-telegraf:ci >/dev/null
await_contains '' http://telegraf:8080
docker run -d --name paas-envoy --network unrelated --entrypoint sh \
    --label homelab-paas.cluster=fixture --label homelab-paas.role=envoy \
    homelab-paas/metrics-telegraf:ci -c 'while true; do echo envoy-marker; echo envoy-stderr >&2; sleep 2; done' >/dev/null
# Similar role names must not acquire platform service identity.
docker run -d --name unknown-role --network unrelated --entrypoint sh \
    --label homelab-paas.role=envoy-custom \
    homelab-paas/metrics-telegraf:ci -c 'while true; do echo unknown-role-marker; sleep 2; done' >/dev/null
docker run -d --name managed --network unrelated --entrypoint sh \
    --label homelab-paas.cluster=fixture --label homelab-paas.service=demo \
    --label homelab-paas.revision=abcdef0123456789abcdef0123456789abcdef01 \
    homelab-paas/metrics-telegraf:ci -c 'while true; do echo managed-marker; echo managed-stderr >&2; sleep 2; done' >/dev/null
await_contains 'abcdef0' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=docker_container_mem_usage{container_name="managed",serviceId="demo",revision="abcdef0",cluster="fixture"}'
await_contains 'managed' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=docker_container_cpu_usage_percent{container_name="managed",cpu="cpu-total"}'
await_contains 'abcdef0' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=docker_container_mem_usage{container_name="paas-control-plane",serviceId="paas",revision="abcdef0"}'
await_contains 'demo' -G http://victorialogs:9428/select/logsql/query \
    --data-urlencode 'query=container_name:managed AND serviceId:demo AND revision:abcdef0 AND "managed-marker"'
await_contains 'paas-envoy' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=docker_container_mem_usage{container_name="paas-envoy",serviceId="paas",revision="unknown",cluster="fixture"}'
await_contains 'envoy-marker' -G http://victorialogs:9428/select/logsql/query \
    --data-urlencode 'query=container_name:paas-envoy AND serviceId:paas AND revision:unknown AND cluster:fixture AND "envoy-marker"'
await_contains 'unknown-role' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=docker_container_mem_usage{container_name="unknown-role",serviceId="unmanaged",revision="unknown"}'
await_contains 'unknown-role-marker' -G http://victorialogs:9428/select/logsql/query \
    --data-urlencode 'query=container_name:unknown-role AND serviceId:unmanaged AND "unknown-role-marker"'
# Start an unlabelled workload later, on a network the collector cannot reach.
docker run -d --name fixture --network unrelated --entrypoint sh homelab-paas/metrics-telegraf:ci \
    -c 'while true; do echo metrics-discovery-marker; echo unmanaged-stderr >&2; sleep 2; done' >/dev/null
await_contains 'fixture' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=docker_container_mem_usage{container_name="fixture",serviceId="unmanaged",revision="unknown"}'
await_contains 'metrics-discovery-marker' -G http://victorialogs:9428/select/logsql/query \
    --data-urlencode 'query=container_name:fixture AND serviceId:unmanaged AND revision:unknown AND "metrics-discovery-marker"'
# Exercise real deployment adapters against images with zero and multiple image EXPOSE entries.
vm_started=$(docker inspect victoriametrics --format '{{.State.StartedAt}}')
vl_started=$(docker inspect victorialogs --format '{{.State.StartedAt}}')
docker network create --label homelab-paas.cluster=fixture --label homelab-paas.service=late paas-fixture-late >/dev/null
first=$(discovery create app late 9091 /custom node:24-alpine)
second=$(discovery create app late 9091 /custom node:24-alpine true two)
discovery reconcile
discovery targets 2
docker network create --label homelab-paas.cluster=fixture --label homelab-paas.service=other paas-fixture-other >/dev/null
third=$(discovery create app other 9192 /different homelab-paas/paas:metrics-ci)
optout=$(discovery create disabled other 9193 /disabled node:24-alpine false)
discovery reconcile
discovery targets 3
for replica in "$first" "$second"; do
    await_contains '"37"' -G http://victoriametrics:8428/api/v1/query \
        --data-urlencode "query=task37_endpoint{job=\"workloads\",serviceId=\"late\",resourceId=\"app\",revision=\"abcdef0\",cluster=\"fixture\",containerId=\"$replica\"}"
done
history_time=$(docker exec paas-control-plane node -p 'Date.now()/1000')
# Additional networks must not produce duplicate targets; disconnects recover through the audit component.
docker network connect unrelated "$first"
docker network disconnect paas-fixture-other victoriametrics
discovery reconcile
discovery targets 3
docker stop "$first" "$second" >/dev/null
docker rm "$first" "$second" >/dev/null
replacement=$(discovery create app late 9293 /changed node:24-alpine)
discovery targets 2
await_contains '9293/changed' http://victoriametrics:8428/api/v1/targets
docker stop "$third" >/dev/null
docker rm "$third" >/dev/null
discovery targets 1
docker stop "$replacement" >/dev/null
docker rm "$replacement" >/dev/null
disabled_replacement=$(discovery create app late 9293 /changed node:24-alpine false)
discovery targets 0
[ "$vm_started" = "$(docker inspect victoriametrics --format '{{.State.StartedAt}}')" ]
[ "$vl_started" = "$(docker inspect victorialogs --format '{{.State.StartedAt}}')" ]
# Logs stay independent of endpoint opt-in and network access, for both streams.
for stream in stdout stderr; do
    await_contains "late-$stream" -G http://victorialogs:9428/select/logsql/query \
        --data-urlencode "query=serviceId:other AND \"late-$stream\""
done
# Emit through each real container's PID 1 streams, including images without a shell.
# Helpers share only the target PID namespace and have no network or socket access.
for container in paas-control-plane paas-envoy grafana victoriametrics victorialogs telegraf fixture; do
    docker run -d --name "log-emitter-$container" --network none --pid "container:$container" --cap-add SYS_PTRACE \
        -e LOG_MARKER="$container" node:24-alpine node -e \
        'const fs=require("node:fs");setInterval(()=>{for(const fd of [1,2])fs.writeFileSync(`/proc/1/fd/${fd}`,`${process.env.LOG_MARKER}-stream-${fd}\n`)},1000)' >/dev/null
    for stream in 1 2; do
        await_contains "$container-stream-$stream" -G http://victorialogs:9428/select/logsql/query \
            --data-urlencode "query=container_name:$container AND \"$container-stream-$stream\""
    done
    docker stop "log-emitter-$container" >/dev/null
    docker rm "log-emitter-$container" >/dev/null
done
docker stop telegraf >/dev/null
docker run --rm --entrypoint sh -v telegraf-state:/state homelab-paas/metrics-telegraf:ci \
    -c 'test -s /state/telegraf.state'
docker start telegraf >/dev/null
await_contains '' http://telegraf:8080
await_contains 'metrics-discovery-marker' -G http://victorialogs:9428/select/logsql/query \
    --data-urlencode 'query=container_name:fixture AND "metrics-discovery-marker" AND _time:5s'
docker restart victoriametrics victorialogs >/dev/null
await_contains '37' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=task37_endpoint{serviceId="late"}' --data-urlencode "time=$history_time"
await_contains 'late-stdout' -G http://victorialogs:9428/select/logsql/query \
    --data-urlencode 'query="late-stdout"'
await_contains 'metrics-discovery-marker' -G http://victorialogs:9428/select/logsql/query \
    --data-urlencode 'query=container_name:fixture AND "metrics-discovery-marker" AND _time:5s'
resumed=$(discovery create resumed late 9394 /resumed node:24-alpine)
discovery targets 1
await_contains '37' -G http://victoriametrics:8428/api/v1/query \
    --data-urlencode 'query=task37_endpoint{resourceId="resumed"}'
docker stats --no-stream telegraf
[ "$(docker inspect telegraf --format '{{.State.OOMKilled}}')" = false ]
# Title-only edits keep the derived UID; removing a resource deletes its file while Grafana runs.
grafana_started=$(docker inspect grafana --format '{{.State.StartedAt}}')
publishes=$(publish_dashboards update-title)
[ "$(uid_of "$publishes" docker-overview)" = "$docker_uid" ]
await_contains 'Docker overview updated' http://localhost:3000/api/dashboards/uid/"$docker_uid"
publishes=$(publish_dashboards remove-resource)
[ "$(uid_of "$publishes" paas-control-plane)" = "$cp_uid" ]
await_gone http://localhost:3000/api/dashboards/uid/"$docker_uid"
await_contains 'PaaS control plane' http://localhost:3000/api/dashboards/uid/"$cp_uid"
[ "$grafana_started" = "$(docker inspect grafana --format '{{.State.StartedAt}}')" ]
echo 'Metrics image smoke checks passed'
