# Cloud Sandbox Image for DeepSeek Harness (dsh) — Full Creator Mode (Mode A1)
# Runs real `@deepseek-ai/dsh@0.2.2-rc.5` inside the isolated sandbox Pod.
# Build from repository root:
#   docker build -f sandbox-image/Dockerfile -t agent-platform/dsh-sandbox:v1 .

FROM node:22-slim

# OpenKruise agent-runtime postStart hook requires `bash`; coding agents use git/curl/python3/rg
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    git \
    openssh-client \
    procps \
    python3 \
    ripgrep \
  && rm -rf /var/lib/apt/lists/*

ENV DSH_HOME=/root/.dsh \
    DSH_VERSION=0.2.2-rc.5 \
    WORKSPACE_DIR=/workspace \
    NODE_ENV=production

# Install real DeepSeek Harness CLI globally
RUN npm install -g "@deepseek-ai/dsh@${DSH_VERSION}" \
  && npm cache clean --force \
  && dsh --version \
  && dsh web --dump-default-config >/dev/null

RUN mkdir -p /etc/dsh/user /run/dsh /workspace /root/.dsh \
  /root/.dsh/profiles/web/node_modules/dsh-plugin-agent-gateway

COPY clients/dsh-agent-gateway/package.json \
     clients/dsh-agent-gateway/cordis.patch.yml \
     clients/dsh-agent-gateway/icon.svg \
     /root/.dsh/profiles/web/node_modules/dsh-plugin-agent-gateway/
COPY clients/dsh-agent-gateway/lib \
     /root/.dsh/profiles/web/node_modules/dsh-plugin-agent-gateway/lib
COPY clients/dsh-agent-gateway/locale \
     /root/.dsh/profiles/web/node_modules/dsh-plugin-agent-gateway/locale

COPY sandbox-image/cordis.cloud.patch.yml /etc/dsh/cordis.cloud.patch.yml
COPY sandbox-image/sync-tailer.mjs /usr/local/bin/dsh-sync-tailer.mjs
COPY sandbox-image/entrypoint.sh /usr/local/bin/dsh-entrypoint.sh
RUN chmod +x /usr/local/bin/dsh-entrypoint.sh /usr/local/bin/dsh-sync-tailer.mjs

WORKDIR /workspace
EXPOSE 3080

ENTRYPOINT ["/usr/local/bin/dsh-entrypoint.sh"]
