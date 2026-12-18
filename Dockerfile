# ---- Builder stage ----
FROM node:22-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ && rm -rf /var/lib/apt/lists/*
RUN corepack enable npm && corepack prepare npm@11.13.0 --activate

WORKDIR /app

COPY package.json package-lock.json ./
# npm does not retry a download that stalls after it started: it fails with EIDLETIMEOUT once --fetch-timeout has
# passed. So retry npm ci itself. The timeout stays at npm's default of 5 minutes, because npm ci can take 18 minutes
# in the emulated arm64 build and a shorter one could fail it without a stall. Issue #300.
RUN for attempt in 1 2 3; do \
        npm ci --ignore-scripts && break; \
        [ "$attempt" = 3 ] && exit 1; \
        echo "npm ci failed (attempt $attempt of 3), retrying"; sleep 10; \
    done && \
    npm pkg delete scripts.postinstall && npm rebuild && npm cache clean --force

COPY src/ src/
COPY bin/ bin/
COPY ci-bin/ ci-bin/
COPY config/ config/

RUN npm run build && npx oclif manifest

RUN --mount=type=secret,id=github_token \
    GITHUB_TOKEN=$(cat /run/secrets/github_token 2>/dev/null || true) npm run ci:download-web-uis

# ---- Production dependencies ----
FROM node:22-slim AS deps

RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates python3 make g++ && rm -rf /var/lib/apt/lists/*
RUN corepack enable npm && corepack prepare npm@11.13.0 --activate

WORKDIR /app

COPY package.json package-lock.json ./
# Same retry as in the builder stage.
RUN npm pkg delete scripts.prepare scripts.postinstall && \
    for attempt in 1 2 3; do \
        npm ci --omit=dev --ignore-scripts && break; \
        [ "$attempt" = 3 ] && exit 1; \
        echo "npm ci failed (attempt $attempt of 3), retrying"; sleep 10; \
    done && \
    npm rebuild && npm cache clean --force

# ---- Runtime stage ----
FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends tini git ca-certificates && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 1001 bitsocial && \
    useradd --uid 1001 --gid bitsocial --shell /bin/bash --create-home bitsocial

WORKDIR /app

COPY --from=deps /app/node_modules/ node_modules/
COPY package.json package-lock.json ./

COPY --from=builder /app/dist/ dist/
COPY --from=builder /app/oclif.manifest.json ./
COPY bin/ bin/
RUN chmod +x bin/run
RUN ln -s /app/bin/run /usr/local/bin/bitsocial

RUN mkdir -p /data /logs && chown -R bitsocial:bitsocial /data /logs /app

USER bitsocial

ENV XDG_DATA_HOME=/data
ENV XDG_STATE_HOME=/logs
ENV KUBO_RPC_URL="http://0.0.0.0:50019/api/v0"
ENV IPFS_GATEWAY_URL="http://0.0.0.0:6473"

EXPOSE 9138 50019 6473 4001

VOLUME ["/data", "/logs"]

HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 \
    CMD node -e "const net=require('net');const s=net.connect(9138,'localhost',()=>{s.end();process.exit(0)});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),5000)"

ENTRYPOINT ["tini", "--"]
# A published port reaches the container over its network interface, not over loopback
CMD ["bitsocial", "daemon", "--pkcRpcUrl", "ws://0.0.0.0:9138"]
