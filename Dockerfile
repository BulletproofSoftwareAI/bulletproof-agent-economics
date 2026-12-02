# =============================================================================
# Multi-stage Dockerfile for Agent Economics
# Stage 1: migrations — runs database migrations
# Stage 2: api — runs the Express API server
#
# Dependencies are installed and the TypeScript is compiled in build stages.
# The runtime stages copy only node_modules + dist and carry no package
# manager: the npm CLI bundled with the node base image (and corepack/yarn)
# is deleted, so its own dependency tree is not shipped. Nothing at runtime
# needs it; both images start with `node dist/...`.
# =============================================================================

# --- Production dependencies (build-time only) ---
FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev

# --- Build ---
FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ src/
COPY migrations/ migrations/
RUN npx tsc

# --- Runtime base: Node only, OS packages upgraded, no package managers ---
FROM node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5 AS runtime
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package.json ./package.json

# --- Migrations ---
FROM runtime AS migrations
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/migrations ./migrations
# Drop root — the node:22-alpine base image ships a non-root `node` user.
USER node
CMD ["node", "dist/run-migrations.js"]

# --- API ---
FROM runtime AS api
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/migrations ./migrations
# Production mode: the API refuses to start without a JWT secret, and
# DATABASE_URL is required (no development fallbacks).
ENV NODE_ENV=production
# Outside a container the API listens on loopback only. Inside one, loopback
# would make a published port unreachable, so the image listens on every
# container interface and leaves exposure to the port mapping: publish it on
# the host's loopback (`-p 127.0.0.1:8097:8097`, as compose.yaml does) and put
# a TLS reverse proxy in front for remote clients (docs/ADMINISTRATOR.md).
ENV ECONOMICS_BIND_HOST=0.0.0.0
# Audit-forwarder spool (used only when AUDIT_FORWARDER_ENABLED=true). Created
# node-owned so a fresh named volume mounted here inherits writable ownership.
RUN mkdir -p /var/lib/economics-audit/spool && chown -R node:node /var/lib/economics-audit
# Drop root — the node:22-alpine base image ships a non-root `node` user.
USER node
EXPOSE 8097
CMD ["node", "dist/api/server.js"]
