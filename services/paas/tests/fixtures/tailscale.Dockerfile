ARG TAILSCALE_IMAGE
FROM ${TAILSCALE_IMAGE} AS gateway
ENV SSL_CERT_FILE=/var/lib/tailscale/fixture-ca.pem

FROM gateway AS approval
RUN mv /usr/local/bin/tailscale /usr/local/bin/tailscale-real
COPY --chmod=0755 tailscale-approval.sh /usr/local/bin/tailscale
