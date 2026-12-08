# syntax=docker/dockerfile:1
# Grip the Blip game server. Build: docker build -t griptheblip .
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
# scripts/: build.mjs, and bot-agent.ts, which the server bundles for its house bots (AI partner)
COPY scripts scripts
COPY src src
COPY public public
RUN npm run build

FROM node:22-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-slim
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    GTB_LOG_DIR=/data/matches
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY showcase showcase
COPY package.json ./
RUN mkdir -p /data/matches && chown -R node:node /data
USER 1000:1000
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Run `node` directly as PID 1: it handles SIGTERM itself (graceful close, exit 0).
# GTB_API_KEYS is required at runtime; there is deliberately no default.
CMD ["node", "dist/server.js"]
