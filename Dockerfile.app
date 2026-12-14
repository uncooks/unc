# =============================================================================
# unc — Next.js Control Plane
# =============================================================================
# Multi-stage build. Cannot use Next.js standalone mode because custom
# server.ts imports app source via tsx path aliases at runtime.
#
# Build context: repo root (not app/)
# =============================================================================

# pnpm registry override (CI passes a mirror when npmjs is unreachable from
# the build host); inline so it is not baked into the image. pnpm 11+ only reads
# pnpm_config_* env vars (npm_config_* was dropped), hence the prefix here.
ARG pnpm_config_registry=https://registry.npmjs.org

# --- pnpm and the install inputs, shared by both installs ---
FROM node:26-bookworm-slim AS pnpm-base

# PNPM_HOME makes pnpm's content-addressable store resolve to /pnpm/store,
# which the install steps below mount as a BuildKit cache.
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install -g pnpm@12.28.0

WORKDIR /app

COPY app/pnpm-lock.yaml app/package.json app/pnpm-workspace.yaml ./
# pnpm-workspace.yaml's patchedDependencies point here; install hashes them.
COPY app/patches ./patches

# --- Builder ---
FROM pnpm-base AS builder

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT=1200000
ARG pnpm_config_registry
# Cache the pnpm store in a BuildKit cache mount so it persists across builds on
# the reused `tunnel` builder — only the lockfile delta is re-fetched. The
# network-tuning vars mirror the test-app job's pnpm config: this build egresses
# through the same lossy hysteria tunnel (bound at the netns level by the buildx
# tunnel builder, which is why proxy/registry routing needs no config here), so
# the install needs the same resilience or large tarballs truncate mid-download.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm_config_registry="$pnpm_config_registry" \
    pnpm_config_network_concurrency=3 \
    pnpm_config_fetch_timeout=1200000 \
    pnpm_config_fetch_retries=5 \
    pnpm install --frozen-lockfile

# The Playwright package is pinned in app/package.json, which pins this browser
# revision as part of the production image rather than resolving system
# Chromium at runtime.
RUN pnpm exec playwright install --only-shell chromium && chmod -R a+rX /ms-playwright

COPY app/ ./

# Build-time env placeholders — Next.js page rendering validates these
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build \
    BETTER_AUTH_SECRET=build-placeholder-minimum-32-characters!! \
    MCP_SESSION_JWT_SECRET=build-placeholder-16ch \
    UNC_PUBLIC_URL=http://localhost:3000

# Default heap is sized from container memory; too small for next build on a laptop VM.
ENV NODE_OPTIONS=--max-old-space-size=4096

# Hold the cache lock through validation and copy: retries can purge a
# truncated download. Only the default model goes into the image.
RUN --mount=type=cache,id=hf-models,target=/hf-cache,sharing=locked \
    HF_HOME=/hf-cache node --import tsx scripts/bake-embed-model.ts /app/models

# .next/cache is the Turbopack build cache (~740 MB), never read by the running server.
# The .map files are Turbopack's server source maps (~1.3 GB). The running server reads
# them only to map error stacks through bundled chunks (tsx enables Node source maps);
# the image drops them, so those frames stay minified. Code tsx runs from source keeps
# its TypeScript frames.
RUN pnpm build && rm -rf .next/cache && find .next -name '*.map' -delete

# Migration snapshots (~630 MB) feed only drizzle-kit generate/check. Every migrator
# (scripts/db-migrate.ts, drizzle-kit migrate, the e2e PGlite bootstrap) reads
# <migration>/migration.sql alone.
RUN find drizzle -name snapshot.json -delete

# --- Production dependencies ---
# Depends only on the install inputs, so its node_modules layer stays identical
# until they change.
FROM pnpm-base AS deps

ARG pnpm_config_registry
# The pnpm workspace state stamps lastValidatedTimestamp, which would change the
# node_modules layer digest on every build.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm_config_registry="$pnpm_config_registry" \
    pnpm_config_network_concurrency=3 \
    pnpm_config_fetch_timeout=1200000 \
    pnpm_config_fetch_retries=5 \
    pnpm install --frozen-lockfile --prod \
    && rm node_modules/.pnpm-workspace-state-v1.json

# Packages the production install still links that the server never loads:
# - onnxruntime-web: @huggingface/transformers' node build inlines its own copy;
# - @next/swc-*: next's build compiler, never loaded by the production server;
# - typescript: only a resolved peer of @trpc/* and vue; tsx compiles with esbuild;
# - onnxruntime-node's darwin, win32 and other-arch binaries: it loads
#   bin/napi-v6/<platform>/<arch>, so only this build's linux/<arch> stays.
# Fails the build unless exactly one onnxruntime-node is installed and its host
# binding exists.
WORKDIR /app/node_modules/.pnpm
RUN rm -rf onnxruntime-web@* @next+swc-* typescript@* @typescript+* \
    && set -- onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6 \
    && [ "$#" -eq 1 ] && [ -d "$1" ] \
    && ort="$1" && keep="linux/$(node -p process.arch)" \
    && [ -f "$ort/$keep/onnxruntime_binding.node" ] \
    && for dir in "$ort"/*/*; do [ "$dir" = "$ort/$keep" ] || rm -rf "$dir" || exit 1; done \
    && find "$ort" -mindepth 1 -maxdepth 1 -type d -empty -delete

# --- Runner ---
FROM node:26-bookworm-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Shared libraries required by Playwright's pinned Chromium build. Browser
# downloads stay in the builder stage; the runner only installs Debian libs.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libdbus-1-3 libxcb1 libxkbcommon0 libatspi2.0-0 libx11-6 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 \
    libcairo2 libasound2 \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 --gid nodejs nextjs

# Production dependencies only (tsx runs the server, drizzle-kit the hosted migrations)
COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./
COPY --from=builder /ms-playwright /ms-playwright

# Next.js build output
COPY --from=builder /app/.next ./.next
COPY --from=builder /app/public ./public

# Custom server + source (tsx resolves @/* path aliases via tsconfig at runtime)
COPY --from=builder /app/server.ts ./
COPY --from=builder /app/src ./src
COPY --from=builder /app/tsconfig.json ./

# Drizzle migrations, config, and guarded maintenance scripts.
COPY --from=builder /app/drizzle ./drizzle
COPY --from=builder /app/drizzle.config.ts ./
COPY --from=builder /app/scripts ./scripts

# Uploads dir (named volume mounts here; ownership is inherited on first mount)
RUN mkdir -p /app/uploads && chown nextjs:nodejs /app/uploads

# Keep the bundled model outside the writable cache volume.
COPY --from=builder /app/models ./models
# Upstream notice: https://github.com/FlagOpen/FlagEmbedding/blob/master/LICENSE
COPY docker/bge-small-en-v1.5.LICENSE ./models/Xenova/bge-small-en-v1.5/LICENSE
ENV MEMORY_EMBED_MODEL_DIR=/app/models

# Persist downloads for projects that select a non-default model.
ENV HF_HOME=/app/.cache/huggingface
RUN mkdir -p /app/.cache/huggingface && chown -R nextjs:nodejs /app/.cache

ARG UNC_COMMIT_SHA=""
ENV UNC_COMMIT_SHA=${UNC_COMMIT_SHA}

USER nextjs
RUN --network=none node --import tsx scripts/check-embed-model.ts

ENV PORT=3000
ENV HOSTNAME=0.0.0.0

EXPOSE 3000

# node is PID 1 so SIGTERM reaches the shutdown handler, which pushes the
# restart notice and closes sockets cleanly. A wrapper (npx, sh) in between
# dies on SIGTERM without forwarding it.
CMD ["node", "--import", "tsx", "server.ts"]
