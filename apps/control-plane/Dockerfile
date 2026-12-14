# Control-plane image: same hardened base images as the CLI image (owner decision
# 2026-11-07). ghcr.io/rhanka/base/node-dev for the build stages, base/node for
# the runtime (no shell), pinned by digest from rhanka/base-images `rollout.json`,
# Node 26. Stages: `manifests`, `builder` (dev install + tsup), `prod` (production
# install + dist only). The runtime takes no RUN; Corepack is gone (npm is shipped).

FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS manifests
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/control-plane/package.json apps/control-plane/
COPY packages/remote-protocol/package.json packages/remote-protocol/
COPY packages/remote-k8s-orchestrator/package.json packages/remote-k8s-orchestrator/

FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS builder
USER 0
WORKDIR /app
ENV CI=true
COPY --from=manifests /app/ ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY packages/remote-protocol/ packages/remote-protocol/
COPY packages/remote-k8s-orchestrator/ packages/remote-k8s-orchestrator/
COPY apps/control-plane/ apps/control-plane/
RUN npm run build -w @sentropic/remote-protocol \
 && npm run build -w @sentropic/remote-k8s-orchestrator \
 && npm run build -w @sentropic/remote-control-plane

FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS prod
USER 0
WORKDIR /app
COPY --from=manifests /app/ ./
# Scoped to the three workspaces this image ships: an unscoped `npm ci` installs
# the production closure of all 11 workspaces, including the uncompiled node-pty.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --include-workspace-root \
    -w @sentropic/remote-control-plane -w @sentropic/remote-protocol \
    -w @sentropic/remote-k8s-orchestrator
RUN rm -rf node_modules/node-pty node_modules/node-addon-api
COPY --from=builder /app/apps/control-plane/dist apps/control-plane/dist
COPY --from=builder /app/packages/remote-protocol/dist packages/remote-protocol/dist
COPY --from=builder /app/packages/remote-k8s-orchestrator/dist packages/remote-k8s-orchestrator/dist

FROM ghcr.io/rhanka/base/node:26@sha256:f1c4092f4e76e2aabea0e664a63e2f87be4939e8ac9d68e40d420adda87ccaf0 AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0
WORKDIR /app
COPY --from=prod /app/node_modules /app/node_modules
COPY --from=prod /app/apps/control-plane/package.json apps/control-plane/
COPY --from=prod /app/apps/control-plane/dist apps/control-plane/dist
COPY --from=prod /app/packages/remote-protocol/package.json packages/remote-protocol/
COPY --from=prod /app/packages/remote-protocol/dist packages/remote-protocol/dist
COPY --from=prod /app/packages/remote-k8s-orchestrator/package.json packages/remote-k8s-orchestrator/
COPY --from=prod /app/packages/remote-k8s-orchestrator/dist packages/remote-k8s-orchestrator/dist
EXPOSE 8080
USER 65532:65532
ENTRYPOINT ["/usr/bin/node", "/app/apps/control-plane/dist/index.js"]
