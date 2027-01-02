#!/usr/bin/env bash
# Run only on a disposable Docker Engine. The fixture uses fixed container and network names.
set -euo pipefail
container_names=$(docker ps -a --format '{{.Names}}')
network_names=$(docker network ls --format '{{.Name}}')
if [[ $container_names =~ (^|$'\n')t285- || $network_names =~ (^|$'\n')t285- ]]; then
  echo "The disposable Engine already has TASK-285 fixture resources." >&2
  exit 1
fi
d=$(mktemp -d)
trap 'docker rm -f -v t285-peer t285-ts t285-envoy t285-headscale t285-app >/dev/null 2>&1 || true; docker network rm t285-edge t285-work t285-link >/dev/null 2>&1 || true; rm -rf "$d"' EXIT
set -E
diagnostics() {
  docker logs --tail 15 t285-headscale >&2 || true
  docker logs --tail 25 t285-ts >&2 || true
  docker logs --tail 15 t285-peer >&2 || true
  docker logs --tail 15 t285-envoy >&2 || true
}
trap diagnostics ERR
chmod 755 "$d"
mkdir "$d/hs" "$d/envoy"
chmod 755 "$d/hs" "$d/envoy"
cat >"$d/hs/config.yaml" <<'EOF'
server_url: http://172.29.237.10:8080
listen_addr: 0.0.0.0:8080
noise:
  private_key_path: /var/lib/headscale/noise.key
prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
database:
  type: sqlite
  sqlite:
    path: /var/lib/headscale/db.sqlite
derp:
  paths: [/etc/headscale/derp.yaml]
disable_check_updates: true
dns:
  magic_dns: true
  override_local_dns: false
  base_domain: tailnet.test
policy:
  mode: file
  path: /etc/headscale/policy.json
EOF
cat >"$d/hs/derp.yaml" <<'EOF'
regions:
  900:
    regionid: 900
    regioncode: unused
    regionname: Unused fixture relay
    nodes:
      - name: unused
        regionid: 900
        hostname: unused.tailnet.test
        ipv4: 192.0.2.1
        ipv6: none
EOF
echo '{"acls":[{"action":"accept","src":["*"],"dst":["*:*"]}]}' >"$d/hs/policy.json"
docker network create --subnet 172.29.237.0/24 t285-edge
docker network create t285-work
docker run -d --name t285-headscale --network t285-edge --ip 172.29.237.10 -v "$d/hs:/etc/headscale:ro" headscale/headscale:0.28.0 serve
retry() {
  for ((attempt = 0; attempt < 25; attempt++)); do
    if "$@"; then
      return
    fi
    sleep 1
  done
  return 1
}
hs() { docker exec t285-headscale headscale "$@"; }
retry hs users list >/dev/null
hs users create probe >/dev/null
new_node() {
  local name=$1 network=$2
  shift 2
  TS_AUTHKEY=$(hs preauthkeys create --user 1)
  export TS_AUTHKEY
  docker run -d --name "$name" --network "$network" --cap-drop ALL --security-opt no-new-privileges \
    -e TS_AUTHKEY -e TS_USERSPACE=true -e TS_STATE_DIR=/var/lib/tailscale -e TS_HOSTNAME="$name" \
    -e TS_EXTRA_ARGS='--login-server=http://172.29.237.10:8080 --accept-dns=false' \
    -e TS_TAILSCALED_EXTRA_ARGS=--no-logs-no-support "$@" tailscale/tailscale:v1.94.2
  unset TS_AUTHKEY
}
new_node t285-peer t285-edge -p 127.0.0.1::1055 -e TS_SOCKS5_SERVER=0.0.0.0:1055
python3 - "$d/envoy/config.json" <<'PY'
import json, sys
listeners = []
for name, host, port in [
    ('wildcard', '0.0.0.0', 18080),
    ('loopback', '127.0.0.1', 18081),
    ('protected', '127.0.0.2', 18443),
]:
    hcm = {
        '@type': 'type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager',
        'stat_prefix': name,
        'route_config': {
            'name': name,
            'virtual_hosts': [{
                'name': name,
                'domains': ['*'],
                'routes': [{
                    'match': {'prefix': '/'},
                    'direct_response': {'status': 200, 'body': {'inline_string': name}},
                }],
            }],
        },
        'http_filters': [{
            'name': 'envoy.filters.http.router',
            'typed_config': {'@type': 'type.googleapis.com/envoy.extensions.filters.http.router.v3.Router'},
        }],
    }
    listeners.append({
        'name': name,
        'address': {'socket_address': {'address': host, 'port_value': port}},
        'filter_chains': [{
            'filters': [{
                'name': 'envoy.filters.network.http_connection_manager',
                'typed_config': hcm,
            }],
        }],
    })
with open(sys.argv[1], 'w') as f:
    json.dump({'static_resources': {'listeners': listeners}}, f)
PY
docker run -d --name t285-envoy --network t285-edge -p 127.0.0.1::18080 -p 127.0.0.1::18443 -v "$d/envoy:/fixture:ro" envoyproxy/envoy:v1.37.0 -c /fixture/config.json --concurrency 1
docker network connect t285-work t285-envoy
new_node t285-ts container:t285-envoy
ts() { docker exec t285-ts tailscale "$@"; }
retry ts ip -4
retry docker exec t285-peer tailscale ip -4
ip=$(ts ip -4)
socks=$(docker port t285-peer 1055/tcp)
peer() { curl -fsS --max-time 4 --socks5 "$socks" "http://$ip:$1"; }
deny() {
  local label=$1
  shift
  if "$@"; then
    echo "UNEXPECTED ACCESS: $label" >&2
    return 1
  fi
  echo "Denied: $label"
}
peer_returns() {
  local response
  response=$(peer "$1") && [[ $response == "$2" ]]
}
check_target() {
  ts serve --bg --tcp=8443 "$1"
  peer_returns 8443 "$2"
  echo "Forwarded $1 to $2"
}
ts serve --bg --tcp=8443 tcp://127.0.0.1:18081
retry peer_returns 8443 loopback
peer_returns 18080 wildcard
peer_returns 18081 loopback
echo "Shared namespace exposed both wildcard and loopback listeners without Serve entries"
deny "unconfigured 18443 bound on 127.0.0.2 in the shared namespace" peer 18443
edge_ip=$(docker inspect -f '{{(index .NetworkSettings.Networks "t285-edge").IPAddress}}' t285-envoy)
check_target tcp://127.0.0.1:18081 loopback
check_target tcp://localhost:18081 loopback
check_target tcp://127.0.0.2:18443 protected
deny "target without a scheme on 127.0.0.2" ts serve --bg --tcp=8443 127.0.0.2:18443
check_target tcp://t285-envoy:18080 wildcard
check_target "tcp://$edge_ip:18080" wildcard
ts serve --bg --tcp=8443 'tcp://[::1]:18081'
deny "IPv6 loopback target for an IPv4-only listener" peer 8443
deny "Unix socket target" ts serve --bg --tcp=8443 unix:/fixture/nonexistent.sock

docker rm -f -v t285-ts t285-envoy
docker network create --internal --subnet 172.29.238.0/24 t285-link
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=app.ingress.test -addext 'subjectAltName=DNS:app.ingress.test,DNS:wrong.ingress.test' -keyout "$d/envoy/key.pem" -out "$d/envoy/cert.pem" 2>/dev/null
chmod 644 "$d/envoy/key.pem"
cat >"$d/envoy/ws.py" <<'PY'
import base64, hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class App(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.headers['Upgrade'].lower() == 'websocket'
        key = self.headers['Sec-WebSocket-Key']
        digest = hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()
        self.send_response(101)
        self.send_header('Upgrade', 'websocket')
        self.send_header('Connection', 'Upgrade')
        self.send_header('Sec-WebSocket-Accept', base64.b64encode(digest).decode())
        self.end_headers()
        assert self.rfile.read(2) == b'\x81\x82'
        mask = self.rfile.read(4)
        payload = bytes(byte ^ mask[i] for i, byte in enumerate(self.rfile.read(2)))
        self.wfile.write(b'\x81\x02' + payload)

ThreadingHTTPServer(('0.0.0.0', 9000), App).serve_forever()
PY
docker run -d --name t285-app --network t285-work -v "$d/envoy/ws.py:/ws.py:ro" python:3.13-alpine python /ws.py
python3 - "$d/envoy/config.json" <<'PY'
import json, sys
from copy import deepcopy
path = sys.argv[1]
with open(path) as f:
    config = json.load(f)
resources = config['static_resources']
listener = resources['listeners'][-1]
listener['address']['socket_address']['address'] = '172.29.238.10'
redirect = deepcopy(listener)
redirect['name'] = 'tailnet-redirect'
redirect['address']['socket_address']['port_value'] = 18082
redirect_hcm = redirect['filter_chains'][0]['filters'][0]['typed_config']
redirect_hcm['stat_prefix'] = 'tailnet-redirect'
redirect_hcm['route_config'] = {
    'name': 'tailnet-redirect',
    'virtual_hosts': [{
        'name': 'redirect',
        'domains': ['app.ingress.test'],
        'routes': [{'match': {'prefix': '/'}, 'redirect': {'https_redirect': True}}],
    }],
}
resources['listeners'].append(redirect)
listener['listener_filters'] = [{
    'name': 'envoy.filters.listener.tls_inspector',
    'typed_config': {'@type': 'type.googleapis.com/envoy.extensions.filters.listener.tls_inspector.v3.TlsInspector'},
}]
chain = listener['filter_chains'][0]
chain['filter_chain_match'] = {'server_names': ['app.ingress.test']}
chain['transport_socket'] = {
    'name': 'envoy.transport_sockets.tls',
    'typed_config': {
        '@type': 'type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext',
        'common_tls_context': {
            'tls_certificates': [{
                'certificate_chain': {'filename': '/fixture/cert.pem'},
                'private_key': {'filename': '/fixture/key.pem'},
            }],
        },
    },
}
hcm = chain['filters'][0]['typed_config']
hcm['upgrade_configs'] = [{'upgrade_type': 'websocket'}]
hcm['route_config']['virtual_hosts'][0]['domains'] = ['app.ingress.test']
hcm['route_config']['virtual_hosts'].append({
    'name': 'bridge-ready',
    'domains': ['envoy-target:18443'],
    'routes': [{'match': {'path': '/_paas/tailscale-ready'}, 'direct_response': {'status': 204}}],
})
hcm['route_config']['virtual_hosts'][0]['routes'].insert(0, {
    'match': {'path': '/ws'},
    'route': {'cluster': 'app', 'timeout': '0s'},
})
resources['clusters'] = [{
    'name': 'app',
    'type': 'STRICT_DNS',
    'connect_timeout': '2s',
    'load_assignment': {
        'cluster_name': 'app',
        'endpoints': [{
            'lb_endpoints': [{
                'endpoint': {'address': {'socket_address': {'address': 't285-app', 'port_value': 9000}}},
            }],
        }],
    },
}]
with open(path, 'w') as f:
    json.dump(config, f)
PY
docker run -d --name t285-envoy --network name=t285-edge,gw-priority=1 --network t285-work --network name=t285-link,ip=172.29.238.10,alias=envoy-target -p 127.0.0.1::18080 -p 127.0.0.1::18443 -v "$d/envoy:/fixture:ro" envoyproxy/envoy:v1.37.0 -c /fixture/config.json --concurrency 1
new_node t285-ts t285-edge -e TS_AUTH_ONCE=true -v /var/lib/tailscale
docker network connect t285-link t285-ts
retry ts ip -4
ip=$(ts ip -4)
ipv6=$(ts ip -6)
ts serve --bg --tcp=80 tcp://envoy-target:18082
ts serve --bg --tcp=443 tcp://envoy-target:18443
https() {
  curl -fsS --max-time 5 --http1.1 --cacert "$d/envoy/cert.pem" --socks5 "$socks" --connect-to "$1:443:$2:443" "https://$1/"
}
attempted_port=$(docker port t285-envoy 18443/tcp)
public() {
  local address
  address=$(docker port t285-envoy 18080/tcp) &&
    test "$(curl -fsS --max-time 3 "http://$address/")" = wildcard
}
tls() { test "$(https app.ingress.test "$ip")" = protected; }
redirects() {
  test "$(curl -fsS --max-time 5 -o /dev/null -w '%{redirect_url}' --socks5 "$socks" \
    --connect-to "app.ingress.test:80:$1:80" 'http://app.ingress.test/path?q=1')" = 'https://app.ingress.test/path?q=1'
}
retry public
retry tls
retry redirects "$ip"
redirects "[$ipv6]"
echo "Verified certificate and response over IPv4"
https app.ingress.test "[$ipv6]" | grep -qx protected
echo "Verified certificate and response over IPv6"
deny "wrong Host using valid SNI" curl -fsS --max-time 5 --cacert "$d/envoy/cert.pem" --socks5 "$socks" --connect-to "app.ingress.test:443:$ip:443" -H 'Host: wrong.ingress.test' https://app.ingress.test/
deny "wrong SNI with a certificate covering both names" https wrong.ingress.test "$ip"
deny "non-tailnet host using the attempted host publication" curl -sSf --max-time 3 --cacert "$d/envoy/cert.pem" --connect-to "app.ingress.test:443:$attempted_port" https://app.ingress.test/
for port in 18080 18081 18082 18443; do
  deny "unconfigured TCP $port on tailnet node" peer "$port"
done
docker inspect -f '{{json .NetworkSettings.Ports}}' t285-envoy
for net in t285-edge t285-work; do
  observer_ip=$(docker inspect -f "{{(index .NetworkSettings.Networks \"$net\").IPAddress}}" t285-envoy)
  docker run --rm --network "$net" python:3.13-alpine python -c '
import socket, sys
with socket.create_connection((sys.argv[1], 18080), timeout=3):
    pass
for host in (sys.argv[1], "172.29.238.10"):
    for port in (18082, 18443):
        try:
            with socket.create_connection((host, port), timeout=3):
                raise SystemExit(f"unexpected TCP access to {host}:{port}")
        except OSError:
            print(f"Denied: {sys.argv[2]} observer to {host}:{port}")
' "$observer_ip" "$net"
done
python3 - "$socks" "$ip" "$d/envoy/cert.pem" <<'PY'
import socket, ssl, sys

socks_host, socks_port = sys.argv[1].split(':')
with socket.create_connection((socks_host, int(socks_port)), timeout=6) as raw:
    io = raw.makefile('rb')
    raw.sendall(bytes.fromhex('050100'))
    assert io.read(2) == bytes.fromhex('0500')
    raw.sendall(bytes.fromhex('05010001') + socket.inet_aton(sys.argv[2]) + (443).to_bytes(2, 'big'))
    assert io.read(4) == bytes.fromhex('05000001')
    io.read(6)
    io.close()
    with ssl.create_default_context(cafile=sys.argv[3]).wrap_socket(raw, server_hostname='app.ingress.test') as client:
        client.sendall(b'GET /ws HTTP/1.1\r\nHost: app.ingress.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')
        with client.makefile('rb') as ws:
            assert ws.readline().split()[1] == b'101'
            while ws.readline() not in (b'\r\n', b''):
                pass
            client.sendall(b'\x81\x82\x00\x00\x00\x00hi')
            assert ws.read(4) == b'\x81\x02hi'
print('Verified WebSocket 101 and bidirectional payload')
PY
docker stop -t 3 t285-ts
public
deny "tailnet endpoint while Tailscale is stopped" tls
docker start t285-ts
retry tls
test "$(ts ip -4)" = "$ip"
echo "Tailscale restarted independently with the same address and Serve mapping"
docker stop -t 3 t285-envoy
docker exec t285-ts tailscale ip -4 | grep -Fx "$ip"
deny "tailnet endpoint while Envoy is stopped" tls
docker start t285-envoy
retry public
retry tls
echo "Envoy restarted independently with the same protected destination"
