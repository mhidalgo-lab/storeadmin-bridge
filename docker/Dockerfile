# SPDX-License-Identifier: Apache-2.0
# The server as a container image: MCP over stdio (docker run -i), or with `serve` the team server.
#   docker build -f docker/Dockerfile -t storeadmin-bridge .
# How to run the team server: docs/guide/self-hosting.md.
#
# Stage 1 builds the CLI and keeps only what runs. It uses the builder's own platform for every target: what it hands
# over is JavaScript only.
FROM --platform=$BUILDPLATFORM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS build
# pnpm from its own lockfile: every package is checked against its hash.
COPY docker/pnpm /opt/pnpm
RUN npm ci --prefix /opt/pnpm --ignore-scripts --no-audit --no-fund
ENV PATH=/opt/pnpm/node_modules/.bin:$PATH
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm build \
 && pnpm --filter storeadmin-bridge deploy --prod /out \
 && mkdir /data

# Stage 2: distroless, non-root (uid/gid 65532).
FROM gcr.io/distroless/nodejs24-debian13:nonroot@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe

LABEL org.opencontainers.image.title="storeadmin-bridge" \
      org.opencontainers.image.description="Unofficial MCP server for Adobe Commerce and Magento Open Source stores" \
      org.opencontainers.image.source="https://github.com/mhidalgo-lab/storeadmin-bridge" \
      org.opencontainers.image.licenses="Apache-2.0"

# Only COPY below: the image is built for other platforms without emulation, so a RUN here would fail.
WORKDIR /app
COPY --from=build /out/package.json /out/LICENSE /out/NOTICE /app/
COPY --from=build /out/dist /app/dist
COPY --from=build /out/node_modules /app/node_modules
# For the database of the team server. A new volume takes this owner.
COPY --from=build --chown=65532:65532 --chmod=700 /data /data
ENV NODE_ENV=production
USER 65532:65532
ENTRYPOINT ["/nodejs/bin/node", "/app/dist/index.mjs"]
CMD ["stdio"]
