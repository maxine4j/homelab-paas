ARG TAILSCALE_IMAGE
FROM ${TAILSCALE_IMAGE}
RUN mv /usr/local/bin/tailscale /usr/local/bin/tailscale-real
COPY --chmod=0755 tailscale-approval.sh /usr/local/bin/tailscale
