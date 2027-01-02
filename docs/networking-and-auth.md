# Networking and authentication

Management WebSocket upgrades are restricted to `/api/ui/live`, preserve the existing session authorization/cookies and disable route request/idle timeouts for long-lived streams. The protocol, direct-upgrade protection and open-session revalidation are defined in [live management subscriptions](management-ui.md#live-subscriptions). Workload WebSockets follow the [workload upgrade contract](#workload-websockets).

The [deployment runtime](configuration.md#implemented-deployment-mvp) supports public HTTP for local development and authenticated HTTPS when auth/TLS are configured. The internal listener and inter-service discovery remain deferred. The control plane and Envoy attach to each service's dedicated Docker network. Workloads publish no host ports by default; explicit [host ports](configuration.md#host-ports) connect directly to web or worker applications outside Envoy's authentication, TLS and readiness controls. The control plane and Envoy carry their cluster and role labels for discovery and ownership checks. Envoy loads generated filesystem xDS from the shared platform state directory. Its administration/configuration interfaces have no published ports. Later sections also describe intended capabilities beyond this runtime.

## Networking

Production PaaS starts the cluster's Envoy on a dedicated public bridge before opening the control-plane health listener. It publishes the configured HTTP and HTTPS ports and passes the same 60-second listener drain used by the control plane. It reuses an owned matching container, replaces an owned peer when its specification changes, and restores existing service bridge attachments on replacement. Every 15 seconds PaaS checks the container and restarts or recreates it if missing or stopped. When the Envoy process changes, the safety audit rechecks routing and the Tailscale coordinator rechecks its forwarding bridge. The local development and test Compose bootstraps own their Envoy containers explicitly.

[Paused services](reconciliation-and-deployments.md#manual-pause-and-resume) have no effective endpoints. The shared endpoint reader excludes their web and static resource routes and primary aliases from Envoy configuration, authorization and static serving across restart. Resume restores routes through normal reconciliation and readiness.

On management ingress, only `POST /api/ui/services/:serviceId/pause` and `/resume` disable route request and idle timeouts so graceful container shutdown and readiness can finish before the API responds. Session and same-origin authorization still apply.

Ordinary proxied ingress requests on both the HTTP and HTTPS listeners carry a fixed 60-second route request timeout: web workloads, static resources, primary hostname aliases, management UI and API traffic, and the proxied OAuth login and callback routes. Envoy measures that timeout from processing the complete downstream request through processing the complete upstream response, so a slower upstream must answer within it or serve the work asynchronously. See the [route action timeout reference](https://www.envoyproxy.io/docs/envoy/v1.37.0/api-v3/config/route/v3/route_components.proto#envoy-v3-api-field-config-route-v3-routeaction-timeout). The value is fixed and replaces Envoy's 15-second default; it is not configurable. HTTPS redirects, direct 404 responses, cluster connection timeouts, health checks and the separate two-second authorization subrequest timeout are unaffected.

The reconciler uses `INetworkingService.routeTo` with a `{resourceId}.{serviceId}` routing identity to switch a ready resource endpoint and `withdraw` to stop assigning new requests before container retirement. Each endpoint includes an explicit ingress network and authentication requirement, plus its primary alias policy. `NetworkingService` serializes updates across services and records desired endpoints in its injected endpoints store before publication. Failed or uncertain publication retains that desired state for retry; callers must retain containers that may receive traffic. Startup supplies `EndpointsStore` over a shared YAML key-value store for persistent endpoints; in-memory storage remains available for tests. Domain validation is identical for both adapters. Legacy service-only persisted routes remain usable until a primary resource is republished. Any resource recreation withdraws an unowned legacy service-only route before retirement; modern routes for other resources remain intact. Publishing a new primary atomically transfers the alias marker in the desired endpoint snapshot.

An injected, side-effect-free `ResourceRoutingPolicy` owns [effective primary selection](configuration.md#service-descriptors), web/static endpoint projection and semantic endpoint comparison across desired inputs, deployment, safety audit and management inspection. Primary selection accepts validated raw resources without resolving secrets or requiring deployment capability validation. Projection uses effective resource policies and fresh observed web addresses; callers retain readiness and publication ordering. Comparison covers address, port, ingress network, authentication, primary alias, static listener selection and healthcheck path, treating absent/null healthchecks alike and applying persisted optional-field defaults. The policy never observes containers, probes readiness or writes routes; partial audit inventories remain nonauthoritative.

`EnvoyService` converts endpoint values into external routing, health checks, and optional authorization/TLS configuration. `EnvoyClient` confirms active CDS resources, writes the RDS route tables, publishes LDS listeners, and confirms active listeners and route table versions through the private admin `/config_dump` API. Listener configuration references one filesystem `rds-<name>.yaml` per table. New listeners load their table while warming. Workload hostname and route changes update RDS without replacing shared listeners or filter chains. CDS and LDS acceptance checks discovery version, active resource identities, and absence of warming replacements. `NodeEnvoyTransport` owns atomic discovery-file replacement through the canonical file utility and bounded admin HTTP I/O. Startup connects to `/var/homelab-paas/_paas/envoy-admin/admin.sock` via HTTP over a Unix socket, with 30 acceptance attempts one second apart and a two-second deadline per request, including the response body. Envoy allows `/config_dump` and one exact read-only `/stats` request filtered to the listener and filter-chain drain gauges. The admin interface uses only the Unix socket. The control plane restricts the dedicated socket directory to mode `0700`, and Envoy binds the socket with mode `0600`. PaaS mounts that directory into Envoy using a writable bind mount with shared SELinux relabeling (`z`). Envoy replaces the socket when it binds on startup. The control plane preserves the socket when it restarts. Before starting the control-plane health server, startup awaits `EnvoyService.bootstrap()`, which delegates bootstrap serialization to `EnvoyClient` and exclusive discovery-file creation to the transport. Missing `cds.yaml` and `lds.yaml` receive `version_info: bootstrap` and an empty resource list in a private directory; existing discovery files and persisted state are preserved. Bootstrap failures prevent startup. The internal listener remains deferred.

### Internet-to-Tailscale cutover

After validating the raw descriptor, reconciliation withdraws the affected internet resource hostnames and primary alias before resolving secrets, checking deployment prerequisites or restoring routes during startup or audit. If the alias transfers from a different internet resource, that resource keeps its own internet hostname. The service's route file records the pending cutover atomically with the withdrawal.

The authorization and static sockets enforce the persisted withdrawal immediately, including for new requests and new streams using stale Envoy configuration. Each public workload hostname has a separate Envoy upstream cluster connected to a private TCP relay under `_paas/static-ingress/`. A primary alias gets its own relay, even when it points to the same backend. Public workload connections close when the control-plane process restarts. After persisting withdrawal, reconciliation closes both ends of the affected relays' connections, terminating active HTTP requests, streams and WebSockets. It then publishes and confirms the withdrawn routes through xDS. Other hostnames keep their upstream connections, and workload cutover uses no shared listener drain. Publication failures leave the cutover pending. Retries, startup recovery and safety audits repeat the same barrier.

After confirmation, reconciliation clears the pending marker. Tailnet publication also requires a verified forwarding gateway, TLS, and a ready web endpoint or published static bundle. Publication failures retain the desired policy for retry. Healthy containers and unchanged bundle files are reused when only ingress policy or primary selection changes.

Each service receives a dedicated Docker network.

Docker events and the [safety audit](reconciliation-and-deployments.md#docker-events-and-safety-audit) detect supported attachment/alias and infrastructure peer drift. Event attributes never replace fresh ownership/readiness checks. Audit verification retains persisted routes; targeted reconciliation repairs endpoints only after fresh readiness.

`EnvoyClient` remembers only completely confirmed generated CDS/LDS/RDS content. Identical confirmed content skips discovery writes and admin polling; any changed or uncertain publication discards the earlier confirmation and must retry. Generated configuration includes endpoint policies, ingress hostnames/ports and authorization/TLS listeners, so relevant configuration changes cannot reuse an incompatible publication. `NetworkingService.verifyRoutes` explicitly republishes and confirms discovery at startup and for audit callers, bypassing this optimization to repair persisted discovery or live routing drift. It optionally accepts a complete freshly observed desired endpoint snapshot to repair persisted endpoint drift too. That snapshot must retain routes outside the caller's supported inventory, including removed services under the [removal contract](reconciliation-and-deployments.md#removal); an incomplete inventory must not be passed as complete desired routing. Calls without a snapshot verify the persisted endpoints. Verification failures remain uncertain and retryable.

- Resources within a service communicate directly using resource names, such as `store:5432`.
- Resources in different services have no direct service-network connectivity; explicitly published host ports are reachable according to host routing and firewall rules.
- Envoy connects to each service network and routes inter-service traffic.
- Workload ports are published only when explicitly configured with `hostPorts`.
- Envoy’s external ingress ports provide platform-managed HTTP ingress.

Envoy uses separate external and internal listeners. The internal listener, administration interface, and configuration interfaces must not be externally accessible.

No authentication or authorization is enforced for internal communication. All workloads are therefore treated as trusted peers.

The control plane's private metrics and target discovery listener uses port 9090 and the `control-plane.paas.internal` service-network alias. It has no published host port or Envoy route. See the [metrics collection contract](../services/metrics/README.md#container-collection-and-resource-budget) for scraping and discovery authentication.

### Tailscale ingress DNS

By default, [DigitalOcean DNS automation](configuration.md#implemented-deployment-mvp) uses the TLS DNS API token to publish exact 300-second records for `baseDomain`, `auth.{baseDomain}`, published web and static workloads, and their primary aliases. Each name follows its confirmed listener from the same routing generation. Tailnet names use the verified forwarding gateway's A and AAAA addresses. Internet names use the discovered public A address. An explicit `publicIngressTarget` overrides discovery with an A, AAAA, or CNAME target. Changes within a record type can update existing records in place.

PaaS looks up its IPv4 egress address with ipify and verifies it directly over TLS using a confirmed public hostname as SNI. Lookups run during DNS reconciliation, including the 15-minute safety audit. Discovery failures leave public records in place and retry independently of tailnet DNS. A proxy on another public address or a router without NAT loopback may need the proxy's DDNS hostname as `publicIngressTarget`. A DDNS CNAME follows the proxy's address changes. [ipify](https://www.ipify.org/)

The DNS worker waits for the [ingress cutover barrier](#internet-to-tailscale-cutover) and listener and forwarding confirmation. It holds existing records during uncertain observations and retries provider failures independently of deployments. Confirmed pause, withdrawal, removal, or explicit disable restores the adopted baseline and removes records created by automation. When a name returns to internet ingress without a configured public target, the worker verifies the restored RRset or the public wildcard revealed by removal. A missing public fallback keeps the work pending. Keep credentials available until cleanup completes.

DigitalOcean must host the selected zone. The worker checks the longest managed suffix, rejects unmanaged delegations and incomplete inventory, and writes only exact A, AAAA and CNAME records. Wildcards, delegation records and unrelated records remain under operator control. Existing exact owners and implicit parent names affect wildcard matching. The worker publishes exact public names before protected records and checks that private changes preserve public answers. Related public names can briefly lose inherited answers as their exact records are added. Tailnet-only mode requires a public exact record or a per-service wildcard where protected publication would suppress an inherited public answer. [DigitalOcean Domains API](https://docs.digitalocean.com/reference/api/digitalocean/#tag/Domains), [RFC 4592](https://www.rfc-editor.org/rfc/rfc4592)

#### Ownership and recovery

Inspect sanitized `IngressDnsReconciler` logs for the hostname, zone, reason and required action. Keep exclusive operator coordination while inspecting and changing these names. DigitalOcean provides no compare-and-swap operation for record contents, so coordinate with any other DNS automation before submitting a request or changing a managed RRset.

Full ingress automation takes ownership of existing exact A, AAAA and CNAME records on first reconciliation of an eligible name and saves the prior public records for restoration. After ownership is established, manual edits and ambiguous creates require explicit recovery. For recovery, handoff, or tailnet-only adoption, write requests to host-local `/var/homelab-paas/_paas/ingress-dns-actions.yaml` with mode `0600`. Use a new ID for every request, a normalized zone and fully qualified hostname without a trailing dot, and the complete current exact A, AAAA and CNAME inventory. List provider IDs, normalized data and TTLs. Use an empty list for an empty exact inventory. The worker re-reads the provider and persists the outcome with ownership. A stale request requires a fresh inventory and a new ID.

```yaml
actions:
    - id: demo-takeover-1
      action: adopt
      zone: example.net
      name: demo.example.net
      publicBaseline: true
      expected:
          - id: 123456
            type: A
            data: 192.0.2.10
            ttl: 3600
```

- `adopt` grants ownership of the approved RRset at an eligible platform or protected workload name, or an already managed name. For an initial takeover, public records are saved for restoration. Set `publicBaseline: false` for records that should be replaced without becoming the public baseline. For example, use it for an auth CNAME that follows the management hostname to Tailscale while auth is served on the public listener. During recovery of an already managed name, adoption preserves its previously saved baseline by default. Set `publicBaseline: true` to explicitly replace the baseline with the approved public RRset.
- `handoff` leaves the approved records in place and persists a hold. After the outcome is recorded, the operator can change the records independently.
- `resume` clears a hold and rechecks ownership. Changed tuples and replacement IDs need explicit adoption before writes resume.

An owned record's provider ID and tuple must still match the saved inventory. Replacement IDs and manual tuple edits, including TTL edits, require operator resolution. If a create loses its receipt, wait for the provider request to settle, verify the exact inventory and explicitly adopt it. This also applies to an empty inventory when the create outcome could not be proved. Updates and deletes recover from durable before and after states. CNAME changes may need a journaled delete followed by a create.

#### Verify DNS and access

Protected names and node IPs published in a public zone are publicly visible. DNS rebinding filters can suppress tailnet addresses. Where appropriate, configure a narrowly scoped resolver exception or operator-managed split DNS. Positive answers can persist through their previous TTL, and cached negative answers can persist through the zone's negative TTL. [Tailscale DNS rebinding guidance](https://tailscale.com/docs/reference/faq/dns-rebinding)

Check the exact RRsets in DigitalOcean, then use `dig @<authoritative-server> <hostname> A +norecurse` against the delegated nameserver. Repeat for AAAA and CNAME. Compare with the client's normal recursive resolver to spot stale caches or filtering. Test authorization separately over both listener paths by pinning the address with `curl --resolve <hostname>:<port>:<address> https://<hostname>:<port>/`, preserving TLS verification and SNI. A stale internet answer after protected cutover still reaches the internet listener, where the protected hostname is denied. After internet return, a cached tailnet answer still reaches the tailnet listener, where that hostname is no longer served. Access decisions remain with Envoy, ingress authorization and tailnet policy.

### Tailscale TCP forwarding

The transport fixture uses the official `tailscale/tailscale:v1.94.2` container and the platform's `envoyproxy/envoy:v1.37.0` image on Linux Docker Engine 28.0.4. A second Tailscale client and an in-job Headscale 0.28.0 coordinator supply disposable identities and a permissive tailnet policy. This exercises Docker isolation independently of tailnet ACLs. Run the [focused fixture](../scripts/test-tailscale-forwarding.sh) with Bash, Python 3, OpenSSL and curl on a disposable Engine. It removes the fixture containers, networks, state and test certificate on exit. Platform enrollment and routing status are defined in the [configuration contract](configuration.md#management-ingress-and-tailscale-enrollment).

The gateway and Envoy use separate network namespaces. The control plane owns two cluster-scoped bridges. The regular bridge supplies the gateway's default route. An internal bridge in Docker's isolated gateway mode carries traffic between the gateway and Envoy and has no host-side IP. Its only members are those two containers. Envoy retains its public and workload bridges. The control plane adds the `envoy-target` alias on the internal bridge, observes Envoy's IPv4 address and binds an HTTP redirect listener on port 18080 and an HTTPS listener on port 18443 using the ingress SDS certificate. Both listeners bind to the observed address. Envoy replacement triggers a new address observation and xDS publication through the same serialized snapshot as ordinary routes. Neither listener has a host port publication.

The dedicated sockets use Envoy's freebind option so Envoy can load the shared listener snapshot while Docker restores its bridge attachment. The sockets bind only the observed bridge address. [Envoy listener configuration](https://www.envoyproxy.io/docs/envoy/v1.37.0/api-v3/config/listener/v3/listener.proto#config-listener-v3-listener)

The gateway runs the digest-pinned official `tailscale/tailscale:v1.94.2` image and starts `tailscaled` directly in userspace mode with persistent state. The container drops all capabilities and uses `no-new-privileges`. Its mounts are limited to daemon state, read-only forwarding config and a temporary enrollment filesystem. It has no TUN device or host publications. The tailnet node forwards raw TCP on standard HTTP and HTTPS ports to the isolated bridge.

```sh
tailscale serve --bg --tcp=80 tcp://envoy-target:18080
tailscale serve --bg --tcp=443 tcp://envoy-target:18443
```

The control plane reconciles the entire Serve mapping on this dedicated node. It withdraws forwarding when disabled or when it detects an unsafe Docker topology. It verifies both Serve mappings and expects a 204 at `/_paas/tailscale-ready` on each internal listener. Envoy reserves those responses for the exact internal authorities and path. Tailnet grants must allow TCP 443 and, for HTTP redirects, TCP 80. Update grants and any links using the former port 8443 when upgrading. Tailnet DNS must resolve private hostnames to the gateway. Funnel, subnet routing, exit nodes, outbound proxies and per-app gateways are out of scope. See [enrollment and recovery](configuration.md#management-ingress-and-tailscale-enrollment).

The management API reports local forwarding readiness when the daemon has assigned addresses, the structured Serve mapping matches the generated intent and both probes from inside the gateway receive 204. Tailnet clients also need a working peer path and permission under tailnet policy. Use a permitted tailnet peer to verify end-to-end reachability.

Run `pnpm test:containers integration tailscale-gateway` with the control-plane, workload and Chromium [fixture images](development.md#integration-and-e2e-tests). The disposable Engine runs a local Headscale coordinator and a dedicated tailnet peer. Headscale preauthorizes devices, so the fixture models the daemon's pending-approval status while using a real registration. Chromium tests an unreachable target probe, a verified cutover through the peer, and a canonical destination that becomes reachable only after the simulated DNS delay.

The shared-namespace trial verified forwarding to IPv4 loopback (`127.0.0.1` and `127.0.0.2`), `localhost`, a Docker DNS name and a bridge IPv4 address. The CLI rejected an unqualified `127.0.0.2:18443` target and a Unix socket target. It accepted the bracketed IPv6 loopback target, which could not reach the fixture's IPv4-only listener. Explicit `tcp://` targets therefore allow a dedicated Docker bridge. In the shared namespace the test peer also reached the Envoy wildcard and `127.0.0.1` listeners directly on their original tailnet ports, without Serve entries for those ports. Userspace networking can dial local listeners for tailnet traffic outside the configured Serve mapping. A shared namespace would make isolation depend on tailnet policy and listener details. [Serve TCP options](https://tailscale.com/docs/reference/tailscale-cli/serve#use-a-tcp-forwarder) · [Tailscale v1.94.2 userspace network stack](https://github.com/tailscale/tailscale/blob/v1.94.2/wgengine/netstack/netstack.go)

| Fixture check                                          | Result with separate namespaces                                                                                                                                                                                                                                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tailnet HTTPS on 443 over IPv4 and IPv6                | Envoy returned the protected response with its test certificate verified. A different SNI name covered by the same certificate failed the TLS handshake.                                                                                                                                               |
| WebSocket over HTTPS on 443                            | Envoy returned HTTP 101 and carried a WebSocket frame to the workload and its echo back to the peer.                                                                                                                                                                                                   |
| Non-tailnet clients on the public and workload bridges | Each reached the public test listener on its own Envoy interface. TCP to both protected ports failed on that interface and the internal bridge address.                                                                                                                                                |
| Docker host publication                                | The public listener's mapped port worked. A deliberate publication of 18443 through the public interface failed to reach protected TLS with the correct SNI.                                                                                                                                           |
| Other Envoy listeners from a tailnet peer              | TCP to the wildcard, loopback and backend ports on the Tailscale node failed under the same permissive policy.                                                                                                                                                                                         |
| Independent restarts                                   | Public HTTP stayed available while Tailscale stopped. Tailscale restored its address and background Serve configuration from persisted state. Envoy's own restart recovered protected HTTPS without restarting Tailscale or applying Serve again. Existing connections can drop during either restart. |

The internal bridge isolates ordinary public clients and workload containers under Docker's default bridge configuration. A host administrator or a container with Docker control can change network membership or port forwarding and belongs inside the trust boundary. Keep the bridge dedicated to these two containers and preserve its isolation settings.

### Inter-service discovery

A web or worker resource may declare:

```yaml
egress:
    - another-service
```

The platform injects:

```dotenv
PAAS_EGRESS_URL_ANOTHER_SERVICE=http://another-service.internal:8080
PAAS_EGRESS_HOST_ANOTHER_SERVICE=another-service.internal
PAAS_EGRESS_PORT_ANOTHER_SERVICE=8080
```

The hostname resolves to Envoy’s internal listener. Envoy routes the request to the destination service’s web resource.

`egress` declarations provide connection information only; they do not restrict access.

Generated environment-variable names must be unambiguous. Normalization collisions are rejected.

## Metrics scraper connectivity

The [worker scraper role](configuration.md#metrics-endpoints-and-scraper-workers) grants trusted workers direct access to existing, verified bridge service networks in their cluster. Complete workload identity plus the separate scraper label is required; infrastructure roles, incomplete identities and foreign clusters are excluded. Resource DNS aliases remain confined to the scraper's home network; other attachments receive no resource alias. Metrics ports need no host publication or Envoy route.

An injected, serialized component reconciles attachments after service-network preparation and scraper startup/replacement. The existing Docker event watcher also requests repairs; startup, reconnect and periodic safety audits recover missed events. No additional event stream is opened. Missing scrapers are valid. Failed inventories or attachments log diagnostics and retry on later events/audits, without failing unrelated deployments or preventing attempts on other networks and scrapers.

Reconciliation restores missing attachments, removes resource aliases accidentally present on other service networks, and removes owned attachments whose services are no longer configured. The home network is always preserved and foreign networks are ignored. Existing service networks are verified by canonical name, bridge driver and cluster/service labels before mutation. Discovery and collection behavior belong to the [metrics README](../services/metrics/README.md#container-collection-and-resource-budget).

## External ingress and authentication

Every web or static resource, including a sole implicit primary, has this external URL:

```text
https://{resourceId}.{serviceId}.{baseDomain}
```

The [primary resource](configuration.md#service-descriptors), selected across web and static resources together, also receives `https://{serviceId}.{baseDomain}`. Both hostnames use the resource's selected network and authentication policy. The public HTTPS listener and its HTTP redirect include internet workload hostnames and platform hosts selected for internet ingress. Without TLS, local HTTP serves eligible internet workloads directly. The bridge listeners serve HTTPS on tailnet port 443 and redirect HTTP on port 80 for tailnet workload hostnames and selected management and auth hosts. Matching Host and SNI cannot select a workload on a different network's listener.

### Static ingress transport

Envoy applies the same fail-closed ingress authorization as for web routes. Its static upstream clusters send HTTP over `static.sock` for internet ingress and `tail-static.sock` for Tailscale ingress. PaaS creates `/var/homelab-paas/_paas/static-ingress` with mode `0700` and binds the sockets with mode `0600` before opening its health endpoint. Envoy runs as root and mounts only this socket directory for static ingress, read-only with shared SELinux relabeling (`ro,z`). Keep the directory and its parents out of workload bind mounts. The backend has no TCP listener or host port publication, so workloads on shared service bridges must reach static resources through Envoy. The socket serves only published static resource hosts and their primary aliases. Static-only services require no service Docker network or workload container.

On SELinux hosts, the production launcher runs the trusted PaaS container in `spc_t:s0`. This domain retains access to the Docker daemon socket and permits confined Envoy to connect to the static listener. The shared bind label covers filesystem access and the process label covers the Unix socket peer check. Envoy and workloads retain their Docker SELinux confinement. [Container SELinux policy](https://github.com/containers/container-selinux/blob/main/container.te)

PaaS replaces a socket left behind by an abrupt exit. Envoy resolves the socket path when opening upstream connections and can reconnect after PaaS restarts. Deploy the updated PaaS image using the [production upgrade workflow](../prod/upgrade.md). PaaS replaces Envoy when its required mounts or other managed settings change. Expect a brief interruption while PaaS publishes the static clusters and Envoy accepts them. Preserve the state directory and verify a signed-out public URL and a session-protected static URL after the rollout.

Static serving supports GET and HEAD, preserves binary contents, assigns MIME types by extension, and serves `index.html` for `/` and directory paths ending in `/`. Missing files return 404; there is no SPA fallback, directory listing or WebSocket upgrade. Paths are decoded once and traversal, NUL bytes, backslashes and symbolic links are rejected. Responses use `Cache-Control: no-cache` and `X-Content-Type-Options: nosniff`. Static resource policy applies to every file; see [static configuration](configuration.md#static-resources).

### Ingress authorization

Web and static resources select their network and authentication separately. Web resources also declare their application port. See the [workload ingress contract](configuration.md#workload-ingress) for defaults and descriptor compatibility.

```yaml
ingress:
    network: internet
    auth: true
    port: 3000
```

### Platform ingress

`ingress.management.network` applies to the entire base hostname, including the UI, assets, API, edits, passkey enrollment and live upgrades. Internet management uses the configured HTTPS port and is included in the public HTTP redirect. Tailnet management requires auth and TLS and uses standard HTTPS. Management always requires an allowlisted session with auth and TLS configured. Trusted local development without auth and TLS serves management over HTTP.

With authentication enabled, `auth.{baseDomain}` uses the public HTTPS port when management is internet-facing or a published internet web or static endpoint requires PaaS login. Otherwise it uses standard tailnet HTTPS. An endpoint with `auth: false` or without a published route does not influence auth placement. Gateway outages affect readiness and leave the selected network in effect.

Envoy forwards platform requests through private network-specific Unix sockets. The control plane checks the socket network, exact authority and current routing admission. TCP port 8080 serves health only with auth and TLS configured. Startup and platform cutover revoke affected admission and terminate affected HTTP and live connections before withdrawing routes. Replacement admission waits for active xDS confirmation and confirmed listener drain. Envoy uses a 60-second listener drain. The control plane checks immediately and then once per second through the end of the drain window. Tailnet admission additionally requires verified gateway forwarding. Failed publication or drain keeps affected admission closed until reconciliation succeeds.

Use [Cluster Config cutover and host-local recovery](management-ui.md#move-management-between-networks) when changing management placement.

#### Management probe admission

TLS reserves `paas-tailnet-probe.<baseDomain>` and `paas-internet-probe.<baseDomain>` under the wildcard certificate. Envoy publishes the alternate management network's probe virtual host only on its HTTPS listener. It serves exact `OPTIONS` and `POST` requests at `/_paas/management-cutover/probe`. The receiving Unix socket must match the current admitted probe authority and network. The probe virtual host serves no UI, workload or login routes.

The probe answers with `Cache-Control: no-store` and grants credentialed CORS only to the exact active management origin. A POST requires the same currently allowlisted session ID as preparation. The in-memory attempt is bound to both origins, the configuration revision and the admitted target listener generation. Successful workload route refreshes preserve the probe admission while its network and authority remain the same. Apply consumes fresh proof before the revision-checked write. The response is handed off before source admission is revoked. Activation uses the platform withdrawal, xDS confirmation and drain barrier, with DNS reconciliation following the confirmed generation. A publication failure leaves the requested network pending for retry.

### Workload authorization

Every workload request passes through Envoy's HTTP authorization filter, including local HTTP and WebSocket handshakes. Envoy selects `auth.sock` for internet traffic and `tail-auth.sock` for Tailscale traffic. The receiving Unix socket supplies the trusted ingress network. The TCP application listener rejects authorization checks and has no static serving handler.

Envoy discards caller-supplied route bindings and writes `x-paas-route-binding` from the matched virtual host. The versioned binding includes resource identity, network, authentication and web/static transport. Authorization requires the socket network, binding and current endpoint to agree and the request authority to select that resource hostname or its current primary alias. Static serving checks the same tuple again on its own network-specific socket before resolving a published file. Envoy removes the binding before forwarding to web containers. CDS cluster identities carry the same policy dimensions, so a CDS update cannot repoint an old listener at a destination with different policy.

A resource with `auth: true` requires a valid platform session and receives verified identity headers. A resource with `auth: false` uses its own application authentication and receives no platform identity. Envoy removes caller-supplied identity headers in both modes. The check strips platform session, OAuth and passkey cookies while preserving application cookies and the application `Authorization` header. Missing or inconsistent route policy and authorization errors fail closed.

The selected auth virtual host serves sign-in. Return URLs must use the selected management HTTPS authority or the HTTPS authority of an eligible published workload hostname or current primary alias. The chooser and both providers validate destinations at initiation and completion and preserve paths and queries.

### Workload WebSockets

Web ingress supports WebSocket upgrades on resource hostnames and primary service aliases. Upgrades use the same network, binding and session checks as ordinary requests on the listener. Other upgrade protocols remain disabled; management upgrades remain restricted to `/api/ui/live`.

Only WebSocket requests disable the route request timeout; ordinary HTTP requests use the fixed 60-second timeout described in [Networking](#networking). Workload sockets have a five-minute stream idle timeout, reset by traffic in either direction, so applications should send heartbeats when idle. Upgrades retain Envoy's normal HTTP filter chain, including authorization; no alternate filter chain bypasses authentication.

Platform authorization is checked only at the initial handshake. Session expiry or allowlist removal does not terminate established workload sockets; reconnecting requires a fresh authorization check. Applications own origin validation, message authorization and any ongoing session checks. Connections stay with their original container until closed. An [internet-to-Tailscale cutover](#internet-to-tailscale-cutover) terminates WebSockets on the withdrawn public hostnames. This differs from the management socket's continuous session revalidation.

### Authentication storage

The appliance stores users, passkey public keys, sessions and setup state in `/var/lib/paas/platform/auth/auth.sqlite`. The auth directory and database use modes `0700` and `0600`. The installer explicitly initializes the database before publishing the initial configuration. Startup requires an intact, initialized database for the installed base domain. Missing or corrupt auth data prevents startup. The installer's retry path opens the existing database without replacing it. Backing up or recovering a lost passkey or auth database is outside this release.

While setup is incomplete, the installer can issue a code that expires after 30 minutes. A replacement invalidates the old code and its pending registrations. The database retains only the code hash and limits failures across restarts to ten per five-minute window. Completing setup consumes the code and atomically creates the admin, one passkey and a management session. The completion record permanently closes setup.

Each account has a stable opaque ID, username, email and role. The passkey store records each credential's ID, public key, signature counter, transports and creation time. The authenticator retains the private key. An account can have additional passkeys and must retain at least one.

Sessions use random 256-bit bearer tokens. SQLite stores SHA-256 token hashes and binds each session to its user, audience and fixed expiration. Management and public workload sessions expire after seven days. Internal workload sessions expire after 30 days. Viewing or using a session leaves its expiration unchanged. Logout revokes the matching audience's session.

### GitHub, passkeys and JWT sessions

The configured GitHub user allowlist governs both GitHub OAuth and passkey access. `AuthService` derives the GitHub callback URL from the configured ingress domain and HTTPS port and supplies the same URL to GitHub for authorization and token exchange. See [configuration](configuration.md#implemented-deployment-mvp) for the URL to register.

Workload and management requests that require a session redirect to the [selected auth authority](#platform-ingress) at `/auth/login`, carrying the original URL as `redirect_uri`. Register `https://auth.{baseDomain}/auth/callback` with the GitHub OAuth application, including the configured nondefault public HTTPS port when auth is internet-facing. Authorization and token exchange use the same server-derived callback. OAuth state and passkey login attempts expire when their auth admission is superseded.

Only the auth virtual host routes the exact chooser (`/auth/login`), GitHub OAuth (`/oauth/github/login` and `/auth/callback`), and passkey sign-in (`/auth/passkey/options` and `/auth/passkey/verify`) paths. It also serves built files under `/assets/`, rejects management and authorization paths, and has no SPA fallback. The chooser renders **Continue with GitHub** using the server-validated destination so the link works without JavaScript. JavaScript preserves any inherited URL fragment and enables **Sign in with a passkey** for supported browsers and destinations. The chooser prohibits framing and suppresses referrers. Signed, ten-minute OAuth state is bound to a random browser nonce in a host-only, secure, HTTP-only cookie and cleared on callback.

Passkeys are available with GitHub OAuth and TLS. WebAuthn uses the configured `baseDomain` as the relying party ID and verifies the exact HTTPS origin, including the configured port when it differs from 443. Enrollment requires discoverable credentials and uses attestation `none`. Both ceremonies require user verification, and the browser opens an explicit prompt when the user selects the passkey action.

Enrollment runs on the [management host](management-ui.md#cluster-auth) and requires the same currently allowlisted GitHub OAuth session for both steps. Each bounded JSON POST independently checks the management authority and origin. A case-insensitive GitHub username has one stable, opaque WebAuthn user handle and can own multiple credentials. The [persistent store](architecture.md#configuration-and-filesystem-layout) keeps the credential ID, public key, signature counter, optional transports and owner. Private keys stay with the authenticator. If the store fails to initialize, passkey operations report unavailability and GitHub remains available.

Passkey sign-in accepts bounded JSON POSTs from the exact configured auth authority and HTTPS origin. Options accepts `{ redirectUri }`, binds the validated and normalized return URL of up to 4,096 characters to the attempt, and sets a five-minute, host-only `__Host-paas_passkey` cookie with `Secure`, `HttpOnly` and `SameSite=Lax`. The chooser directs users to GitHub if the normalized destination exceeds that limit. Verify consumes an attempt only when the assertion challenge matches the attempt identified by the cookie. Only options responses write the attempt cookie. After consumption the spent nonce expires in the browser or is replaced by the next options response, so a late verification response cannot erase a newer attempt cookie. Successful verification returns the stored redirect URI and shared session cookie. Duplicate attempt cookies, unknown credentials, missing or mismatched user handles and stale counter updates are rejected. Authenticators that report a zero counter can sign in. The username comes from the verified stored credential, with no GitHub requests.

Registration and sign-in each have a separate in-memory store for up to 1,024 pending attempts with a five-minute lifetime. Expired attempts are removed before admission, and new attempts are refused at capacity. Registration binds the attempt to the signed session ID. Sign-in binds the attempt to the random cookie value. Retrying with a live cookie replaces that attempt and rotates the cookie, even when the attempt store is full. Envoy supplies the address of its direct peer for the options endpoint and discards any caller-supplied value. The control plane allows up to 12 options requests per peer address in a five-minute window and tracks up to 1,024 peer addresses. Rate-limited requests receive HTTP 429. GitHub sign-in remains available. The matching attempt is atomically consumed before WebAuthn verification. Failures expose fixed, safe messages.

The chooser preserves the browser's inherited URL fragment for either provider when the validated destination has no explicit fragment.

Both providers use the secure, HTTP-only `__Secure-paas_session` cookie scoped to the base domain with `SameSite=Lax`. Newly issued JWT session claims record the provider and a unique session ID. JWTs use HS256 with required signature, issuer, audience, purpose, and expiration validation. OAuth state and session tokens have distinct purposes. Duplicate session cookies do not authenticate a request. Removing a username from the allowlist denies session issuance and access on the next session check. GitHub access tokens are used only during OAuth login and are never stored in session cookies. There is no service-specific allowlist or administrator role.

Applications whose native clients cannot complete platform login can use `auth: false` and handle their own authentication.

### Authenticated workload identity headers

For private web/static ingress, successful authorization forwards `X-WEBAUTH-USER` (GitHub username), `X-WEBAUTH-EMAIL` (primary verified GitHub email, when available), and `X-WEBAUTH-FULLNAME` (profile name, when available). Envoy removes all client-supplied copies before authorization on every ingress listener. Public resources receive none of these headers, even when a valid platform session is present. Management routes do not receive workload identity headers. The same policy applies to WebSocket handshakes.

GitHub login requests the `user:email` scope and reads the profile and email list once during login. Only a primary verified email is retained. GitHub email and name are held in the signed session when available. Passkey sessions supply the stored GitHub username alone. Identity values are bounded and validated against control characters. Full names use UTF-8 bytes in the upstream header. Identity headers are never added to access logs or management status.

These headers are trusted identity assertions, not credentials for direct application access. Workloads enabling proxy authentication must trust only the platform proxy and prevent untrusted HTTP access that bypasses it. Host ports bypass this protection. The [Forgejo descriptor](../services/git/git.sd.yaml) exposes SSH only and trusts private Docker IPv4 ranges for HTTP proxy traffic; deployments using different Docker network ranges must adjust `REVERSE_PROXY_TRUSTED_PROXIES`. Forgejo uses the forwarded identity for browser login and automatic account creation; SSH retains native key authentication, and ordinary HTTPS Git/API clients still require a platform session. Forgejo configuration variables are persisted into `/data/gitea/conf/app.ini`; removing an environment override does not erase its saved setting. See [Forgejo Docker configuration](https://forgejo.org/docs/v17.0/admin/installation/docker/#configuration) and [proxy authentication](https://forgejo.org/docs/v17.0/admin/setup/reverse-proxy/#proxy-authentication).

## Ingress access logs

Every external HTTP connection manager, including HTTP redirects and HTTPS ingress, writes structured JSON access logs to Envoy stdout. Records include `component: ingress`, start time, method, host, path without query, final response status, duration in milliseconds, upstream cluster, response flags and response-code details. They exclude cookies, authorization headers, response headers, request bodies and query strings. The upstream cluster identifies the selected workload; requests rejected before upstream selection may have none. These records describe the actual ingress response; control-plane `/auth/check` records describe only the authorization decision. WebSocket access records normally complete when the connection closes.

The management UI exposes the redacted Envoy container tail under [Cluster → Ingress logs](management-ui.md). PaaS logs remains the control-plane stream. Authorization-check log severity and retained metrics follow the [backend logging contract](development.md#backend-logging).

## TLS

Envoy sets exactly one `Strict-Transport-Security: max-age=31536000` header on HTTPS ingress responses, including redirects, authorization denials, and local errors. It replaces any workload-supplied HSTS values. Browsers that receive the policy over trusted HTTPS remember it for one year for that hostname. Plain HTTP responses omit HSTS, and the HTTP listener redirects to HTTPS when TLS is configured.

The policy omits `includeSubDomains` and preload. Each hostname receives its own policy when visited over HTTPS. Enabling `includeSubDomains` in a future rollout requires an operator commitment to serve valid HTTPS on every descendant of the policy hostname, including names outside this platform.

The control plane provisions and renews one Let’s Encrypt certificate covering:

```text
{baseDomain}
*.{baseDomain}
*.{serviceId}.{baseDomain}  (for every configured service)
```

Validation uses DNS-01. **DigitalOcean is the only supported DNS provider in v1.**

The platform owns certificate paths, ACME account storage, renewal timing, and Envoy certificate updates. These are not configurable.

Renewal must update Envoy without restarting workloads. Renewal failures retain the current certificate and report an error.

The production ACME account key persists at `_paas/acme-account.pem`. A base-domain wildcard does not cover nested resource names, so each configured service receives its own wildcard SAN. DigitalOcean zone discovery selects the longest managed suffix of each challenged name; challenge records are tracked individually and cleanup removes only records created for that challenge. The certificate chain and matching private key are validated before atomic replacement of `_paas/envoy/ingress.pem`. `_paas/envoy/sds.yaml` references that combined PEM; filesystem SDS watches its directory and reloads Envoy's TLS context on replacement. Private material uses mode `0600` within the platform state directory. Envoy reads TLS material from this generated directory; see the [filesystem layout](architecture.md#configuration-and-filesystem-layout). ACME issuance limits still apply; provisioning errors retain full operator diagnostics and never silently omit required names.

Startup checks the actual persisted certificate SANs and provisions missing coverage, including certificates issued before resource hostnames were supported, before publishing the HTTPS listener. Coverage and expiry checks then run every sixty seconds and renew with fewer than thirty days remaining or when configured service additions require new wildcard SANs. Removing a service does not force renewal. A renewal failure retains an existing usable certificate; startup fails if no usable certificate exists. Names absent from the retained certificate remain unusable over verified TLS until issuance succeeds. Production PaaS publishes the configured HTTPS port through managed Envoy. The local Compose fixture publishes loopback ports 80 and 443 for `local.maxine4j.com`.

DNS records pointing the base domain, service and authentication hostnames, and nested resource hostnames (or per-service wildcard records) at the Docker host are an operator prerequisite. Certificate DNS-01 automation creates challenge TXT records only; application DNS remains operator-managed.

See [configuration](configuration.md) for complete platform and service examples and [reconciliation and deployments](reconciliation-and-deployments.md) for routing changes during rollout.

## Docker telemetry broker

The control plane serves Telegraf over mutual TLS at `control-plane.paas.internal:9091` using its existing service-network DNS alias. Service network peers can reach the port, but the listener requires a client certificate issued by the dedicated telemetry CA. The listener has no host port publication or Envoy route.

PaaS provisions the CA and peer identities before opening the listener and starting reconciliation. The runtime image includes the OpenSSL CLI. Provisioning requires only the existing persistent state bind. PaaS keeps the CA signing key and the broker's `serverAuth` identity in `/var/homelab-paas/_paas/telemetry/`. The broker certificate includes the DNS SAN `control-plane.paas.internal`. The `metrics/telegraf` workload mounts only the `client/` subdirectory, read-only, containing the CA certificate and its separate `clientAuth` identity. PaaS resolves this reserved bind through the control plane's actual Docker host mapping. Files use mode `0600` and directories use `0700`. Retain the state across upgrades and restarts.

PaaS checks certificate lifetimes at startup and daily. It renews the ten-year CA certificate with the same signing key when 180 days remain and renews the 90-day peer certificates when 30 days remain. It publishes complete key and certificate pairs atomically, reloads the broker TLS context, and queues Telegraf for replacement through normal reconciliation when the client trust bundle changes. Telegraf reports ready after collecting its first Docker metrics. Startup fails if the credentials or listener cannot initialize. Renewal failures are logged and retried on the next check.

The contract follows Telegraf 1.39.3 and its Moby client. Only unversioned `HEAD/GET /_ping` and these `GET` endpoints under `/v1.48` are accepted:

| Endpoint                 | Allowed query and response                                                                                                                                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/info`                  | No query. Engine identity, capacity, counters and device-mapper metrics.                                                                                                                                                                     |
| `/containers/json`       | No query for running containers, or `all=1` for inventory. IDs, names, images, state, and the five configured PaaS labels.                                                                                                                   |
| `/containers/{id}/json`  | No query. TTY, restart count, and selected state and health counters/timestamps.                                                                                                                                                             |
| `/containers/{id}/stats` | `stream=false` for one response with current and previous CPU samples. Also returns memory, network and block I/O metrics.                                                                                                                   |
| `/containers/{id}/logs`  | `follow=1`, `stdout=1`, `stderr=1`, `timestamps=1`, and `since` as positive Unix seconds with nine fractional digits or Telegraf's saved zero time (`-62135596800.000000000`). Docker's raw log framing and nanosecond cursor are preserved. |

Container IDs must be full lowercase 64-character hexadecimal IDs. The broker constructs its Docker requests and projects JSON responses. The inspect projection omits environment, command, mounts, networking, and health-check output. Log messages remain application output. Log follows are capped at 256 with at most one per container, and JSON reads have a separate 128-request limit and four-second upstream deadline. Excess requests receive 429. Log follows respect downstream backpressure, close after five seconds of stalled writes, and cancel the upstream stream on disconnect.
