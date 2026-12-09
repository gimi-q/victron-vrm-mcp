# syntax=docker/dockerfile:1
# Unofficial MCP server for the Victron VRM API. Not affiliated with or endorsed by Victron Energy.
#
# No image is published yet; build it locally first:
#   docker build -t vrm-mcp .
# stdio (default; how MCP clients run it):
#   docker run --rm -i -e VRM_TOKEN vrm-mcp
# Public demo account, no token:
#   docker run --rm -i vrm-mcp --demo
# Streamable HTTP (a non-loopback bind requires MCP_HTTP_AUTH_TOKEN, at least 32 characters):
#   docker run --rm -p 127.0.0.1:3000:3000 -e VRM_TOKEN -e MCP_TRANSPORT=http \
#     -e MCP_HTTP_HOST=0.0.0.0 -e MCP_HTTP_AUTH_TOKEN vrm-mcp

# node:24-alpine, pinned by digest (multi-arch index, resolved 2026-12-07). Dependabot bumps it.
ARG NODE_IMAGE=node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build \
  && npm prune --omit=dev --ignore-scripts \
  && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
ARG VERSION=1.0.0-alpha.0
LABEL org.opencontainers.image.title="victron-vrm-mcp" \
      org.opencontainers.image.description="Unofficial read-only MCP server for the Victron VRM API. Not affiliated with or endorsed by Victron Energy." \
      org.opencontainers.image.source="https://github.com/gimi-q/victron-vrm-mcp" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      io.modelcontextprotocol.server.name="io.github.gimi-q/victron-vrm-mcp"
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
COPY --chown=root:root LICENSE README.md ./
# Files are owned by root and read-only for the runtime user.
USER node
EXPOSE 3000
ENTRYPOINT ["node", "dist/bin.js"]
