# h2a-cli container image (DEC-060)
#
# Hardened base images (owner decision 2026-11-07): ghcr.io/rhanka/base/node for
# the runtime (no shell, no package manager), .../node-dev for the build stages,
# pinned by digest from rhanka/base-images `rollout.json`, Node major 26
# (packages/track: `engines.node >= 20`, the only engine constraint here). No
# Python and no compiler in any stage. node-pty is dropped: it ships no Linux
# prebuild, and a source build needs node-gyp + a compiler + Python; its lazy
# `nativePtyRequirements()` probe reports it as unavailable.
#
# Build: docker build -t h2a-cli:dev . && docker run --rm h2a-cli:dev --help

FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS manifests
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/focus/package.json packages/focus/
COPY packages/focus-interactive/package.json packages/focus-interactive/
COPY packages/agent-stats/package.json packages/agent-stats/
COPY packages/h2a/package.json packages/h2a/
COPY packages/h2a-cli/package.json packages/h2a-cli/
COPY packages/h2a-runtime/package.json packages/h2a-runtime/
COPY packages/track/package.json packages/track/

FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS builder
USER 0
WORKDIR /app
COPY --from=manifests /app/ ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY packages/focus packages/focus
COPY packages/focus-interactive packages/focus-interactive
COPY packages/agent-stats packages/agent-stats
COPY packages/h2a packages/h2a
COPY packages/h2a-cli packages/h2a-cli
COPY packages/h2a-runtime packages/h2a-runtime
COPY packages/track packages/track
COPY scripts/clean-workspace-dist.mjs scripts/copy-vendored-engram-live.mjs scripts/generate-mcp-descriptor.mjs scripts/
RUN npm run build

FROM ghcr.io/rhanka/base/node-dev:26@sha256:c5040cd55a12d3a71cda6e9cdab192daf9df12f084959d41b5cde687e2fc5b51 AS prod
USER 0
WORKDIR /app
COPY --from=manifests /app/ ./
# `--ignore-scripts` skips @sentropic/engram's postinstall, which only guards a
# nested `engram-memory` install the published package does not ship (measured).
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
RUN rm -rf node_modules/node-pty node_modules/node-addon-api
RUN mkdir -p /opt/empty-workspace
COPY --from=builder /app/packages ./packages
# Published surface only: dist/ plus the registry, schema, skills and fixture
# assets. No sources, no tests, no TypeScript or test-runner configuration.
RUN rm -rf packages/*/src packages/*/test packages/*/tests packages/h2a/focus-kit/test \
 && rm -f packages/*/tsconfig*.json packages/*/vitest.config.* \
    packages/*/vitest.native-isolation.mjs packages/*/*.tsbuildinfo

FROM ghcr.io/rhanka/base/node:26@sha256:f1c4092f4e76e2aabea0e664a63e2f87be4939e8ac9d68e40d420adda87ccaf0 AS runtime
# No RUN here: base/node has no shell. The tree is prepared in `prod` and
# copied as-is, so this stage only declares paths, identity and the entrypoint.
# `h2a` is not on PATH: the base has no /usr/bin/env, so a shebang'd symlink
# could not run — the entrypoint execs node on the bin file directly.
# `/workspace` is copied with the base image's uid/gid BEFORE `WORKDIR` (which
# would create it root-owned and break a standalone `docker run … init`).
COPY --from=prod --chown=65532:65532 /opt/empty-workspace /workspace
WORKDIR /workspace
COPY --from=prod /app/node_modules /opt/h2a/node_modules
COPY --from=prod /app/packages /opt/h2a/packages
USER 65532:65532
ENTRYPOINT ["/usr/bin/node", "/opt/h2a/packages/h2a/dist/bin.js"]
CMD ["--help"]
