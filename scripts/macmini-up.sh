#!/usr/bin/env bash
set -euo pipefail

# Idempotent local macOS (Colima k3s) bootstrap for OpenKruise Agents + Agent Hub (Rust + Nginx SPA).
# Automatically applies:
#   1. Colima SSH ControlMaster forward for k3s dual-stack API port on localhost.
#   2. Helm v4 `--server-side=false` compatibility flag for OpenKruise Agents.
#   3. Integer `gateway.envoy.concurrency=1` and `envd -isnotfc` patch (zero MMDS log spam).
#   4. Optional local untracked overrides via `deploy/helm/agent-platform/values-local.yaml`.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ADMIN_API_KEY="${E2B_ADMIN_API_KEY:-e2b_dev_admin_00112233445566778899aabbccddeeff}"
KRUISE_VERSION="${KRUISE_AGENTS_VERSION:-0.6.0}"

echo "[1/6] Checking Colima k3s cluster..."
if ! colima status >/dev/null 2>&1; then
  colima start \
    --cpu 8 \
    --memory 16 \
    --disk 80 \
    --vm-type vz \
    --nested-virtualization \
    --network-address \
    --kubernetes
else
  echo "  -> Colima is already running."
fi

echo "[2/6] Ensuring localhost k3s API tunnel via Colima SSH ControlMaster..."
KUBE_SERVER="$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2>/dev/null || true)"
KUBE_PORT="$(echo "${KUBE_SERVER}" | sed -E 's|https://[^:]+:([0-9]+).*|\1|')"
KUBE_PORT="${KUBE_PORT:-6443}"
SSH_SOCK="${HOME}/.colima/_lima/colima/ssh.sock"

if ! kubectl get nodes >/dev/null 2>&1; then
  if [[ -S "${SSH_SOCK}" ]]; then
    /usr/bin/ssh -F /dev/null -o "ControlPath=${SSH_SOCK}" -O forward \
      -L "127.0.0.1:${KUBE_PORT}:127.0.0.1:${KUBE_PORT}" colima >/dev/null 2>&1 || true
    kubectl config set-cluster colima --server="https://127.0.0.1:${KUBE_PORT}" >/dev/null
  fi
fi
kubectl get nodes

echo "[3/6] Installing/upgrading OpenKruise Agents v${KRUISE_VERSION} in sandbox-system..."
helm repo add openkruise https://openkruise.github.io/charts/ >/dev/null 2>&1 || true
helm repo update openkruise >/dev/null

helm upgrade --install agents-sandbox-controller openkruise/agents-sandbox-controller \
  --version "${KRUISE_VERSION}" \
  --namespace sandbox-system --create-namespace \
  --server-side=false \
  --set controllerManager.replicas=1 \
  --set controllerManager.manager.resources.requests.cpu=200m \
  --set controllerManager.manager.resources.memory=256Mi \
  --wait

helm upgrade --install agents-sandbox-manager openkruise/agents-sandbox-manager \
  --version "${KRUISE_VERSION}" \
  --namespace sandbox-system \
  --server-side=false \
  --set replicaCount=1 \
  --set resources.requests.cpu=200m \
  --set resources.requests.memory=256Mi \
  --set gateway.replicaCount=1 \
  --set gateway.envoy.concurrency=1 \
  --set gateway.resources.requests.cpu=250m \
  --set gateway.resources.memory=512Mi \
  --set e2b.domain=sandbox.local \
  --set "e2b.adminApiKey=${ADMIN_API_KEY}" \
  --wait

echo "[4/6] Patching OpenKruise envd to run with -isnotfc (eliminates MMDS error spam)..."
bash "${ROOT_DIR}/scripts/patch-openkruise-envd-isnotfc.sh"

echo "[5/6] Building local images (if missing)..."
if ! docker image inspect agent-platform/dsh-sandbox:v1 >/dev/null 2>&1; then
  DOCKER_BUILDKIT=0 docker build -f "${ROOT_DIR}/sandbox-image/Dockerfile" -t agent-platform/dsh-sandbox:v1 "${ROOT_DIR}"
fi
if ! docker image inspect agent-platform/hub:rust >/dev/null 2>&1; then
  DOCKER_BUILDKIT=0 docker build -t agent-platform/hub:rust "${ROOT_DIR}/hub-server"
fi
if ! docker image inspect agent-platform/hub-console:latest >/dev/null 2>&1; then
  DOCKER_BUILDKIT=0 docker build -t agent-platform/hub-console:latest "${ROOT_DIR}/hub-console"
fi

echo "[6/6] Installing/upgrading unified agent-platform Helm release..."
E2B_USER_KEY="${E2B_API_KEY:-}"
if [[ -z "${E2B_USER_KEY}" ]]; then
  kubectl -n sandbox-system port-forward svc/sandbox-manager 18089:8080 >/dev/null 2>&1 &
  PF_PID=$!
  trap 'kill ${PF_PID} >/dev/null 2>&1 || true' EXIT
  sleep 2
  E2B_USER_KEY="$(curl -fsS -X POST http://127.0.0.1:18089/api-keys \
    -H "X-API-KEY: ${ADMIN_API_KEY}" \
    -H "Content-Type: application/json" \
    -d '{"name":"local-hub"}' | node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(d.token||d.apiKey||d.key||"")')"
  kill "${PF_PID}" >/dev/null 2>&1 || true
fi

EXTRA_VALUES=()
if [[ -f "${ROOT_DIR}/deploy/helm/agent-platform/values-local.yaml" ]]; then
  EXTRA_VALUES=(-f "${ROOT_DIR}/deploy/helm/agent-platform/values-local.yaml")
fi

helm upgrade --install agent-platform "${ROOT_DIR}/deploy/helm/agent-platform" \
  -f "${ROOT_DIR}/deploy/helm/agent-platform/values-macmini.yaml" \
  "${EXTRA_VALUES[@]}" \
  --set "hub.secretValues.e2bApiKey=${E2B_USER_KEY}" \
  --wait

kubectl get pods -n sandbox-system
kubectl get pods,svc,sandboxset
echo "Done! Port-forward Hub (:3100) and Console (:3200) to open Hub Console."
