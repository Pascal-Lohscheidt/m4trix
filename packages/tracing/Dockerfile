# Build context: repository root
# docker build -f packages/tracing/Dockerfile -t ghcr.io/pascal-lohscheidt/m4trix-tracing-sidecar .

# The bundle is plain JavaScript, so it is built once on the build host's platform, also for
# multi-platform images (no emulated pnpm install per platform).
FROM --platform=$BUILDPLATFORM node:24-slim AS build
WORKDIR /app
RUN corepack enable
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
# Workspace manifests pnpm needs to resolve the tracing package's links.
COPY packages/core/package.json packages/core/
COPY packages/tracing/package.json packages/tracing/
# --ignore-scripts: the package's `prepare` build would run before the sources are copied.
RUN pnpm install --filter @m4trix/tracing --frozen-lockfile --ignore-scripts
COPY packages/tracing packages/tracing
RUN pnpm --filter @m4trix/tracing run build:sidecar

# The CLI is a single self-contained file (AWS SDK bundled), so the runtime image needs no install.
# Its SBOM (trace-shipper-cli.cdx.json) lists the bundled npm packages for vulnerability scanners.
FROM node:24-slim
WORKDIR /app
# Optional cache buster (passed by CI) so rebuilds always pull fresh Debian security updates.
ARG APT_CACHE_BUST=""
# Upgrade Debian packages so security fixes published after the node:24-slim base image build
# are picked up. Only `node` runs here: npm, npx, corepack and yarn are removed, so their bundled
# dependencies can neither be used nor fail the vulnerability scan.
RUN : "${APT_CACHE_BUST}" \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
      /usr/local/lib/node_modules /opt/yarn-v* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && mkdir /traces && chown node:node /traces
COPY --from=build /app/packages/tracing/dist/trace-shipper-cli.mjs /app/packages/tracing/dist/trace-shipper-cli.cdx.json ./
USER node
ENV NODE_ENV=production \
    TRACE_ROOT=/traces
VOLUME ["/traces"]
ENTRYPOINT ["node", "trace-shipper-cli.mjs"]
CMD ["--root", "/traces", "--interval", "2s"]
