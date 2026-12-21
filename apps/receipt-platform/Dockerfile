# syntax=docker/dockerfile:1

# Patched base for the published stages: the upstream image lags Debian security fixes.
FROM oven/bun:1.3-slim AS base
# CI passes a new value per run so this layer is never served stale from cache
ARG APT_REFRESH=local
RUN echo "apt refresh: $APT_REFRESH" && apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*

# ==========================================
# 1. Dependencies Stage (Bun 1.3 Debian-slim glibc)
# ==========================================
FROM oven/bun:1.3-slim AS deps
WORKDIR /app

COPY package.json bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

# ==========================================
# 2. One-Shot DB Migrator Stage (Advisory-Locked Init Container)
# ==========================================
FROM base AS migrator
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY scripts/migrate.ts ./scripts/migrate.ts
COPY src/lib/db/migrations ./src/lib/db/migrations

ENV NODE_ENV=production
CMD ["bun", "run", "scripts/migrate.ts"]

# ==========================================
# 2b. Rust CSV/ZIP Engine Builder (Standalone, Zero-Python)
#     Uses BuildKit named context `parser` (e.g. `--build-context parser=../../parser`).
#     Built on Bookworm (glibc 2.36) for forward compatibility with Bookworm/Trixie runners.
# ==========================================
FROM rust:1-slim-bookworm AS rust-builder
WORKDIR /parser

COPY --from=parser Cargo.toml Cargo.lock ./
COPY --from=parser src ./src

RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/parser/target \
    cargo build --release --locked --no-default-features --bin aira-csv-inspect \
    && cp target/release/aira-csv-inspect /usr/local/bin/aira-csv-inspect \
    && strip /usr/local/bin/aira-csv-inspect

# ==========================================
# 3. Next.js Builder Stage
# ==========================================
FROM oven/bun:1.3-slim AS builder
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
RUN bun run build
RUN bun build scripts/seed-prod-showcase.ts --target=bun --external=sharp --external=pg --outfile=dist/seed-prod-showcase.js

# ==========================================
# 4. Production Runner Stage (Non-Root, glibc)
#    Escape hatch: if Bun runtime exhibits Next.js standalone memory spikes,
#    change base to `FROM node:24-slim AS runner` and CMD ["node", "server.js"].
# ==========================================
FROM base AS runner
WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME="0.0.0.0" \
    OMP_THREAD_LIMIT=1 \
    MALLOC_ARENA_MAX=2

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      poppler-utils \
      tesseract-ocr \
      tesseract-ocr-eng \
      tesseract-ocr-ind \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1001 nodejs \
    && useradd --system --uid 1001 --gid nodejs nextjs \
    && mkdir -p /data/uploads \
    && chown -R nextjs:nodejs /data/uploads

# Standalone output does NOT copy public/ or .next/static/ automatically
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/scripts/user-admin.ts ./scripts/user-admin.ts
COPY --from=builder --chown=nextjs:nodejs /app/dist/seed-prod-showcase.js ./scripts/seed-prod-showcase.js
COPY --from=rust-builder --chmod=0755 /usr/local/bin/aira-csv-inspect /usr/local/bin/aira-csv-inspect

USER nextjs
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3000/api/health || exit 1

CMD ["bun", "server.js"]
