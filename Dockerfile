# syntax=docker/dockerfile:1

# ---------- build: install all deps and compile server + admin SPA ----------
FROM node:24-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.server.json vite.config.ts ./
COPY server ./server
COPY web ./web
RUN npm run build

# ---------- runtime: production deps + compiled output only ----------
FROM node:24-alpine AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DATA_DIR=/data \
    ADMIN_USERNAME=admin \
    ADMIN_PASSWORD=admin123

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist

RUN mkdir -p /data && chown -R node:node /data
USER node

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8787/ || exit 1

CMD ["node", "dist/server/index.js"]
