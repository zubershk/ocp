# Stage 1: Build
FROM node:24.20.0-alpine3.24@sha256:e67514e5d0f6c46656005e1b693b2ec9d52e80b641307de684d4a015ba7a4eaf AS builder
WORKDIR /app
COPY campaign-runner/package.json campaign-runner/package-lock.json ./
RUN npm ci --ignore-scripts
COPY campaign-runner/ .
RUN npm run build

# Stage 2: Runtime
FROM node:20.19.0-alpine3.20@sha256:9a9c00587bcb88209b164b2dba1f59c7389ac3a2cec2cfe490fc43cd947ed531
WORKDIR /app
ENV NODE_ENV=production
COPY campaign-runner/package.json campaign-runner/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY campaign-runner/server/ ./server/
COPY --from=builder /app/dist ./dist/
RUN mkdir -p data uploads && chown -R node:node /app
EXPOSE 3001
USER node
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://localhost:3001/health || exit 1
CMD ["node", "server/index.js"]
