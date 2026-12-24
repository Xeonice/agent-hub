#!/usr/bin/env bash
set -euo pipefail

# Independent foreground supervisor for Mac mini k3s host port-forwards.
# Invoked by LaunchAgent `local.agent-hub.portforwards` (decoupled from Orca / terminal sessions).
# Auto-waits for Colima + k3s, self-heals the localhost k3s API SSH ControlMaster forward if needed,
# and keeps per-service port-forwards running independently across pod restarts.

export HOME="${HOME:-$(eval echo ~)}"
export USER="${USER:-$(id -un)}"
export KUBECONFIG="${KUBECONFIG:-${HOME}/.kube/config}"
export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "${HOME}/Library/Logs/agent-hub"

SSH_SOCK="${HOME}/.colima/_lima/colima/ssh.sock"
KUBE_LOCK_DIR="/tmp/agent-hub-kube-ready.lock"
CHILD_SUBSHELL_PIDS=()

cleanup() {
  trap - SIGTERM SIGINT SIGHUP EXIT
  echo "[portforwards] $(date '+%Y-%m-%d %H:%M:%S') shutting down all port-forwards..."
  for pid in "${CHILD_SUBSHELL_PIDS[@]:-}"; do
    pkill -TERM -P "$pid" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
  done
  sleep 0.5
  for pid in "${CHILD_SUBSHELL_PIDS[@]:-}"; do
    pkill -KILL -P "$pid" 2>/dev/null || true
    kill -KILL "$pid" 2>/dev/null || true
  done
  rmdir "${KUBE_LOCK_DIR}" 2>/dev/null || true
  wait 2>/dev/null || true
  exit 0
}
trap cleanup SIGTERM SIGINT SIGHUP EXIT

ensure_kube_ready() {
  while true; do
    if kubectl get nodes >/dev/null 2>&1; then
      return 0
    fi

    if ! colima status >/dev/null 2>&1; then
      sleep 3
      continue
    fi

    # Serialize SSH forward / kubeconfig update across subshells
    if mkdir "${KUBE_LOCK_DIR}" 2>/dev/null; then
      if ! kubectl get nodes >/dev/null 2>&1 && [[ -S "${SSH_SOCK}" ]]; then
        local kube_server kube_port
        kube_server="$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null || true)"
        kube_port="$(echo "${kube_server}" | sed -E 's|https://[^:]+:([0-9]+).*|\1|')"
        kube_port="${kube_port:-6443}"
        /usr/bin/ssh -F /dev/null -o "ControlPath=${SSH_SOCK}" -O forward \
          -L "127.0.0.1:${kube_port}:127.0.0.1:${kube_port}" colima >/dev/null 2>&1 || true
        kubectl config set-cluster colima --server="https://127.0.0.1:${kube_port}" >/dev/null 2>&1 || true
      fi
      rmdir "${KUBE_LOCK_DIR}" 2>/dev/null || true
    else
      # Remove stale lock directory if left behind by an unclean kill (>30s old)
      if [[ -d "${KUBE_LOCK_DIR}" ]] && [[ -n "$(find "${KUBE_LOCK_DIR}" -maxdepth 0 -mmin +1 2>/dev/null || true)" ]]; then
        rmdir "${KUBE_LOCK_DIR}" 2>/dev/null || true
      fi
      sleep 1
    fi

    if kubectl get nodes >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
}

forward_loop() {
  local ns="$1"
  local svc="$2"
  local ports="$3"
  local pf_pid=""
  local sub_stop=0
  local rc=0

  trap 'sub_stop=1; [[ -n "${pf_pid}" ]] && kill -TERM "${pf_pid}" 2>/dev/null || true; exit 0' SIGTERM SIGINT SIGHUP

  while [[ "${sub_stop}" -eq 0 ]]; do
    ensure_kube_ready
    echo "[portforwards] $(date '+%Y-%m-%d %H:%M:%S') starting ${ns}/${svc} (${ports})"
    set +e
    kubectl -n "${ns}" port-forward --address 0.0.0.0 "${svc}" "${ports}" &
    pf_pid=$!
    wait "${pf_pid}"
    rc=$?
    set -e
    pf_pid=""
    if [[ "${sub_stop}" -ne 0 ]]; then
      break
    fi
    echo "[portforwards] $(date '+%Y-%m-%d %H:%M:%S') ${ns}/${svc} (${ports}) exited (rc=${rc}); retrying in 2s"
    sleep 2 &
    wait $! 2>/dev/null || true
  done
}

echo "[portforwards] $(date '+%Y-%m-%d %H:%M:%S') supervisor started (pid=$$, kubeconfig=${KUBECONFIG})"
ensure_kube_ready
echo "[portforwards] $(date '+%Y-%m-%d %H:%M:%S') k3s API ready"

FORWARDS=(
  "default|svc/agent-platform-hub|3100:3100"
  "default|svc/hub-console|3200:80"
  "default|svc/agent-platform-grafana|3000:3000"
  "default|svc/agent-platform-prometheus|9090:9090"
  "default|svc/agent-platform-headlamp|4466:4466"
)

for spec in "${FORWARDS[@]}"; do
  IFS='|' read -r ns svc ports <<< "${spec}"
  forward_loop "${ns}" "${svc}" "${ports}" &
  CHILD_SUBSHELL_PIDS+=($!)
done

wait "${CHILD_SUBSHELL_PIDS[@]}"
