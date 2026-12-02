FROM node:20-slim AS builder
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=true
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ src/
RUN npx tsc
RUN npm prune --omit=dev

FROM node:20-slim
WORKDIR /app
COPY --from=builder /app/dist/ dist/
COPY --from=builder /app/node_modules/ node_modules/
COPY --from=builder /app/package.json ./
COPY src/web/ web/
# Extension manifest — used by /api/extension-version so agents are nudged
# to reload when the sidepanel manifest version is bumped + redeployed.
COPY src/extension/manifest.json /app/extension/manifest.json
# Bake git SHA at build time → /api/health exposes it → deploy-gate can
# compare served commit == intended commit (deploy-vgate hard proof).
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA
EXPOSE 3002
CMD ["node", "dist/server/index.js"]
