# Niara Exchange order service: TESTNET ONLY (no real assets, no real money).
#
# Railway builds this file (it always builds a Dockerfile found at the repository root).
# Settings that are not in this file (healthcheck path, replicas, restart policy,
# variables) are set in the Railway service: see docs/deploy-railway.md.
#
# Run exactly ONE replica: the service holds a Postgres advisory lock that lets only
# one instance serve and settle (docs/deploy-railway.md, "Why exactly one replica").

# Node 22, pinned by tag AND digest (>= 22.18 runs the TypeScript sources directly,
# type stripping). 22.24.0 is the 2026-12-09 security release (OpenSSL 3.5.10). The
# digest is the multi-arch index of the official image as Docker Hub and the registry
# served it on 2026-12-17; a moved tag cannot change what builds. Repin by digest on
# every Node.js 22 security release (docs/pre-mainnet-checklist.md, item 7).
FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

ENV NODE_ENV=production
WORKDIR /app

# Production dependencies only, exactly as locked; no install scripts. .npmrc (with
# legacy-peer-deps) must be copied too, or npm ci finds the lock out of sync (EUSAGE).
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

# The service reads only src/ (code, the program IDL) and config/ (chain settings and
# the public Supabase root CA). No keys and no .env go into the image: secrets are
# Railway variables (see .dockerignore).
COPY src ./src
COPY config ./config

USER node

# Railway injects PORT; on Railway HOST defaults to 0.0.0.0.
EXPOSE 8787
CMD ["node", "src/service/main.ts"]
