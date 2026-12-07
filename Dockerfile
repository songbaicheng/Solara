# Dependencies and native modules are installed only inside the build container.
FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node:22-bookworm-slim AS runtime
ARG VCS_REF=development
ARG BUILD_DATE
LABEL org.opencontainers.image.title="Solara NAS" \
      org.opencontainers.image.description="NAS-focused Solara music search and download workbench" \
      org.opencontainers.image.source="https://github.com/songbaicheng/Solara" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}"
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DB_PATH=/app/data/solara.db \
    NAS_DOWNLOAD_DIR=/app/downloads \
    SOLARA_VERSION=nas-1 \
    SOLARA_REVISION=${VCS_REF}
COPY --from=dependencies /app/node_modules ./node_modules
COPY --chown=node:node . .
RUN mkdir -p /app/data /app/downloads \
    && chown node:node /app/data /app/downloads
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
