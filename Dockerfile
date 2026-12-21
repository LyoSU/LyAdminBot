# LyAdminBot v2 — production image.
#
# Runs the exact same execution path as development (tsx over TS sources,
# workspace packages export ./src) — zero build-step drift between what was
# tested and what runs in production.
#
# Coolify: base directory = repo root, Dockerfile build pack.
# Required env: API_ID, API_HASH, BOT_TOKEN, MONGODB_URI
# Optional env: OPENAI_API_KEY, OPENROUTER_API_KEY, QDRANT_URL, QDRANT_API_KEY,
#               LLM_MODEL (LLM_CHEAP_MODEL / LLM_STRONG_MODEL read as fallback),
#               LLM_REQUIRE_SCHEMA, LLM_TEMPERATURE (leave unset — see DEPLOY.md)
# Persistent volume: /data (mtcute session — MUST survive redeploys,
# otherwise the bot re-authorizes on every deploy).

FROM node:22-bookworm-slim

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && mkdir -p /data
WORKDIR /app

# Manifests first: dependency layer survives source-only changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/adapters/package.json packages/adapters/
COPY packages/data/package.json packages/data/
COPY packages/ui/package.json packages/ui/
COPY apps/bot/package.json apps/bot/
COPY tools/replay/package.json tools/replay/
# better-sqlite3 downloads a prebuilt binary from GitHub releases and compiles
# from source only when that fails. The slim image has no compiler, so a GitHub
# outage failed every deploy (2026-11-08: the download timed out). The toolchain
# is installed, used and purged in this one layer, so the image does not grow.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tini python3 make g++ \
 && pnpm install --frozen-lockfile \
 && apt-get purge -y --auto-remove python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

COPY . .

ENV NODE_ENV=production
ENV SESSION_PATH=/data/session

WORKDIR /app/apps/bot
# tini is process 1 and node is not: the kernel ignores a SIGKILL sent to
# process 1 from inside its own container, and that signal is how loop-watch.ts
# ends a process whose event loop has hung. It forwards SIGTERM, so the
# shutdown handlers still run, and exits with node's code.
ENTRYPOINT ["tini", "--"]
CMD ["node", "--import", "tsx", "src/main.ts"]
