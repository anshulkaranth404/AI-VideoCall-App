# syntax=docker/dockerfile:1

FROM node:20-slim AS builder
WORKDIR /app

# Build dependencies required if mediasoup-worker compiles from source
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    make \
    g++ \
    ca-certificates \
    curl \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci; else npm install; fi

COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts

RUN npm run build \
  && npm prune --omit=dev

FROM node:20-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3001
ENV GEMINI_TEXT_MODEL=gemini-4-hydrogen
ENV MCP_MODULES_DIR=./mcp-servers
ENV SESSION_DATA_DIR=./data/sessions

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder --chown=node:node /app/package.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node mcp-servers ./mcp-servers
RUN mkdir -p /app/data/sessions /app/mcp-servers \
  && chown -R node:node /app/data /app/mcp-servers

USER node

EXPOSE 3001/tcp
EXPOSE 40000-40100/udp
EXPOSE 40000-40100/tcp

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
