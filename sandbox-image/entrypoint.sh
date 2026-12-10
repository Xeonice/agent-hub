#!/usr/bin/env bash
set -euo pipefail

# WarmPool-aware launcher for real `@deepseek-ai/dsh` inside an isolated cloud sandbox Pod.
# 1. While in WarmPool (unclaimed), sleeps with ~0% CPU until Hub writes `/run/dsh/session.env` via envd.
# 2. On claim, sources `/run/dsh/session.env` (contains short-lived SANDBOX_JWT, NEVER real LLM keys),
#    optionally clones Git workspace, starts JSONL event sync tailer, and launches `dsh web` bound to Pod IP.
# 3. Captures `dsh web`'s printed launch token and writes it atomically to `/tmp/dsh-launch-token`
#    so Hub can transparently exchange it for signed browser/API cookies.

SESSION_ENV="/run/dsh/session.env"
LAUNCH_TOKEN_FILE="/tmp/dsh-launch-token"
WORKSPACE_DIR="${WORKSPACE_DIR:-/workspace}"

mkdir -p "${WORKSPACE_DIR}" /run/dsh /etc/dsh/user
rm -f "${LAUNCH_TOKEN_FILE}"

echo "[dsh-entrypoint] WarmPool pod ready; waiting for ${SESSION_ENV}..."
while [[ ! -s "${SESSION_ENV}" ]]; do
  sleep 0.1
done

echo "[dsh-entrypoint] Detected ${SESSION_ENV}; loading session context..."
# shellcheck disable=SC1090
source "${SESSION_ENV}"

DSH_PORT="${DSH_PORT:-3080}"
POD_IP="$(hostname -i | awk '{print $1}')"
POD_IP="${POD_IP:-127.0.0.1}"

# Route all LLM traffic directly through Central Agent Gateway (agentgateway) when configured,
# using ONLY the sandbox virtual key (ZERO plaintext upstream API keys ever enter the sandbox).
# Falls back to Hub Credential Proxy when AGENT_GATEWAY_URL is unset.
if [[ -n "${AGENT_GATEWAY_URL:-}" ]]; then
  GW_BASE="${AGENT_GATEWAY_URL%/}"
  GW_KEY="${AGENT_GATEWAY_API_KEY:-${SANDBOX_JWT}}"
  export DEEPSEEK_BASE_URL="${GW_BASE}"
  export DEEPSEEK_API_KEY="${GW_KEY}"
  export ANTHROPIC_BASE_URL="${GW_BASE}"
  export ANTHROPIC_API_KEY="${GW_KEY}"
  export OPENAI_BASE_URL="${GW_BASE}/v1"
  export OPENAI_API_KEY="${GW_KEY}"
else
  export DEEPSEEK_BASE_URL="${HUB_INTERNAL_URL}/llm/deepseek/anthropic"
  export DEEPSEEK_API_KEY="${SANDBOX_JWT}"
  export ANTHROPIC_BASE_URL="${HUB_INTERNAL_URL}/llm/anthropic"
  export ANTHROPIC_API_KEY="${SANDBOX_JWT}"
fi

# Restore persisted workspace snapshot from MinIO/OSS via Hub if available (existing_volume / self-heal)
if [[ -n "${HUB_INTERNAL_URL:-}" && -n "${SANDBOX_JWT:-}" ]]; then
  if curl -fsSL --max-time 20 \
      -H "Authorization: Bearer ${SANDBOX_JWT}" \
      "${HUB_INTERNAL_URL%/}/internal/workspace/snapshot" \
      -o /tmp/workspace-restore.tar.gz 2>/dev/null; then
    if [[ -s /tmp/workspace-restore.tar.gz ]]; then
      tar -xzf /tmp/workspace-restore.tar.gz -C "${WORKSPACE_DIR}" && \
        echo "[dsh-entrypoint] Restored persisted workspace snapshot into ${WORKSPACE_DIR}"
    fi
    rm -f /tmp/workspace-restore.tar.gz
  fi
fi

if [[ -n "${WORKSPACE_GIT_URL:-}" && ! -d "${WORKSPACE_DIR}/.git" ]]; then
  echo "[dsh-entrypoint] Cloning ${WORKSPACE_GIT_URL} into ${WORKSPACE_DIR}..."
  if [[ -n "${WORKSPACE_GIT_BRANCH:-}" ]]; then
    git clone --depth 1 --branch "${WORKSPACE_GIT_BRANCH}" "${WORKSPACE_GIT_URL}" "${WORKSPACE_DIR}" || true
  else
    git clone --depth 1 "${WORKSPACE_GIT_URL}" "${WORKSPACE_DIR}" || true
  fi
fi

# Start non-blocking JSONL -> Hub PostgreSQL event mirror
node /usr/local/bin/dsh-sync-tailer.mjs &

TRUSTED_ARGS=(
  --trusted-host "127.0.0.1"
  --trusted-host "localhost"
  --trusted-host "sandbox-gateway.sandbox-system.svc.cluster.local"
)
if [[ -n "${DSH_TRUSTED_HOSTS:-}" ]]; then
  IFS=',' read -ra EXTRA_HOSTS <<< "${DSH_TRUSTED_HOSTS}"
  for h in "${EXTRA_HOSTS[@]}"; do
    h_trimmed="$(echo "${h}" | xargs)"
    if [[ -n "${h_trimmed}" ]]; then
      TRUSTED_ARGS+=(--trusted-host "${h_trimmed}")
    fi
  done
fi

PUBLIC_URL_ARGS=()
if [[ -n "${HUB_PUBLIC_URL:-}" && -n "${DSH_SESSION_ID:-}" ]]; then
  PUBLIC_URL_ARGS=(--public-url "${HUB_PUBLIC_URL%/}/sessions/${DSH_SESSION_ID}/")
fi

PATCH_ARGS=(--patch /etc/dsh/cordis.cloud.patch.yml)

cd "${WORKSPACE_DIR}"
echo "[dsh-entrypoint] Booting real dsh web on ${POD_IP}:${DSH_PORT} (session=${DSH_SESSION_ID:-unknown})..."

# Stream dsh web stdout, capture `/?token=<launchToken>`, and write it atomically for Hub
dsh --profile web "${PATCH_ARGS[@]}" -- \
  --no-open \
  --host "${POD_IP}" \
  --port "${DSH_PORT}" \
  "${PUBLIC_URL_ARGS[@]}" \
  "${TRUSTED_ARGS[@]}" 2>&1 | while IFS= read -r line; do
    echo "${line}"
    if [[ "${line}" =~ token=([A-Za-z0-9_-]+) ]]; then
      tok="${BASH_REMATCH[1]}"
      printf '%s\n' "${tok}" > "${LAUNCH_TOKEN_FILE}.tmp"
      mv -f "${LAUNCH_TOKEN_FILE}.tmp" "${LAUNCH_TOKEN_FILE}"
      echo "[dsh-entrypoint] Captured dsh launch token into ${LAUNCH_TOKEN_FILE}"
    fi
  done
