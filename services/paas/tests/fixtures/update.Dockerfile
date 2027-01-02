ARG PAAS_BASE_IMAGE
FROM ${PAAS_BASE_IMAGE} AS fixture
ARG FIXTURE_VERSION
ARG FIXTURE_CLUSTER
ENV BUILD_VERSION=${FIXTURE_VERSION}
LABEL homelab-paas.test-fixture=${FIXTURE_CLUSTER}
COPY services/paas/tests/fixtures/update-bootstrap.mjs services/paas/tests/fixtures/update-version-discovery.mjs ./tests/
CMD ["node", "tests/update-bootstrap.mjs"]

FROM fixture AS unstartable
# Docker resolves the user before launching the container's init process.
USER missing-fixture-user

FROM fixture AS replacement
# The control-plane probe still applies, with enough grace for the updater deadline.
HEALTHCHECK --start-period=90s CMD wget -q -Y off -O /dev/null http://127.0.0.1:8080/health
