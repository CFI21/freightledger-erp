# FreightLedger ERP - single-port Node 22 + Fastify 5 + PGlite (on-disk PostgreSQL WASM)
# State lives in the volume mounted at /app/data (set ERP_DB_DIR to the persistent path).
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    ERP_DB_DIR=/app/data/pgdb_working \
    COOKIE_SECURE=1

WORKDIR /app

# Dependencies first for layer cache
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Application (web/, src/, test/, docs). node_modules and data are excluded via .dockerignore.
COPY . .

# PGlite writes its Postgres data directory here; first start seeds demo master data.
VOLUME ["/app/data"]
EXPOSE 3000

# Node 22 has a global fetch - no extra dependency needed for the health probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/server.mjs"]
