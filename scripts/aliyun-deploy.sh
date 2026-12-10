#!/usr/bin/env bash
set -euo pipefail

# Production deployment helper for Alibaba Cloud ACK Managed + ACS Agent Sandbox + RDS PostgreSQL + OSS.
# Uses the EXACT same Helm Chart and Rust Hub / React Console images verified locally — only values-aliyun.yaml differs.
#
# Required env vars:
#   ACR_REGISTRY      e.g. registry-vpc.cn-hangzhou.aliyuncs.com/agent-hub
#   IMAGE_TAG         e.g. v0.2.0
#   HUB_DOMAIN        e.g. hub.your-domain.com
#   DATABASE_URL      Alibaba Cloud RDS PostgreSQL URI
#   JWT_SECRET        32+ char HS256 secret
#   E2B_API_KEY       OpenKruise / ack-sandbox-manager user API key
# Optional env vars:
#   OSS_ACCESS_KEY_ID, OSS_ACCESS_KEY_SECRET, AGENT_GATEWAY_SANDBOX_KEY, TARGET_NAMESPACE (default: default), DRY_RUN (1)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ACR_REGISTRY="${ACR_REGISTRY:?ACR_REGISTRY is required (e.g. registry-vpc.cn-hangzhou.aliyuncs.com/agent-hub)}"
IMAGE_TAG="${IMAGE_TAG:-v0.2.0}"
HUB_DOMAIN="${HUB_DOMAIN:?HUB_DOMAIN is required (e.g. hub.your-domain.com)}"
TARGET_NAMESPACE="${TARGET_NAMESPACE:-default}"

if [[ "${DRY_RUN:-0}" == "1" ]]; then
  echo "[dry-run] Rendering Alibaba Cloud Helm manifests..."
  helm template agent-platform "${ROOT_DIR}/deploy/helm/agent-platform" \
    -n "${TARGET_NAMESPACE}" \
    -f "${ROOT_DIR}/deploy/helm/agent-platform/values-aliyun.yaml" \
    --set "hub.image.repository=${ACR_REGISTRY}/hub" \
    --set "hub.image.tag=${IMAGE_TAG}" \
    --set "sandboxSet.image=${ACR_REGISTRY}/dsh-sandbox:${IMAGE_TAG}" \
    --set "hub.env.hubPublicUrl=https://${HUB_DOMAIN}" \
    --set "ingress.host=${HUB_DOMAIN}" \
    --set "ingress.tls[0].hosts[0]=${HUB_DOMAIN}"
  exit 0
fi

: "${DATABASE_URL:?DATABASE_URL is required}"
: "${JWT_SECRET:?JWT_SECRET is required}"
: "${E2B_API_KEY:?E2B_API_KEY is required}"

echo "[1/3] Building & pushing linux/amd64 images (hub-server, hub-console, dsh-sandbox) to ${ACR_REGISTRY}..."
docker buildx build --platform linux/amd64 \
  -t "${ACR_REGISTRY}/hub:${IMAGE_TAG}" \
  --push "${ROOT_DIR}/hub-server"

docker buildx build --platform linux/amd64 \
  -t "${ACR_REGISTRY}/hub-console:${IMAGE_TAG}" \
  --push "${ROOT_DIR}/hub-console"

docker buildx build --platform linux/amd64 \
  -f "${ROOT_DIR}/sandbox-image/Dockerfile" \
  -t "${ACR_REGISTRY}/dsh-sandbox:${IMAGE_TAG}" \
  --push "${ROOT_DIR}"

echo "[2/3] Upserting Kubernetes Secret agent-platform-hub-secrets (hub-server auto-runs SQLx migrations on boot)..."
kubectl -n "${TARGET_NAMESPACE}" create secret generic agent-platform-hub-secrets \
  --from-literal="DATABASE_URL=${DATABASE_URL}" \
  --from-literal="JWT_SECRET=${JWT_SECRET}" \
  --from-literal="E2B_API_KEY=${E2B_API_KEY}" \
  --from-literal="WORKSPACE_S3_ACCESS_KEY=${OSS_ACCESS_KEY_ID:-}" \
  --from-literal="WORKSPACE_S3_SECRET_KEY=${OSS_ACCESS_KEY_SECRET:-}" \
  --from-literal="AGENT_GATEWAY_SANDBOX_KEY=${AGENT_GATEWAY_SANDBOX_KEY:-}" \
  --dry-run=client -o yaml | kubectl apply -f -

echo "[3/3] Rolling out unified Helm Chart with values-aliyun.yaml..."
helm upgrade --install agent-platform "${ROOT_DIR}/deploy/helm/agent-platform" \
  -n "${TARGET_NAMESPACE}" --create-namespace \
  -f "${ROOT_DIR}/deploy/helm/agent-platform/values-aliyun.yaml" \
  --set "hub.image.repository=${ACR_REGISTRY}/hub" \
  --set "hub.image.tag=${IMAGE_TAG}" \
  --set "sandboxSet.image=${ACR_REGISTRY}/dsh-sandbox:${IMAGE_TAG}" \
  --set "hub.env.hubPublicUrl=https://${HUB_DOMAIN}" \
  --set "ingress.host=${HUB_DOMAIN}" \
  --set "ingress.tls[0].hosts[0]=${HUB_DOMAIN}" \
  --wait

kubectl -n "${TARGET_NAMESPACE}" get deploy,svc,ingress,sandboxset
echo "Aliyun rollout complete: https://${HUB_DOMAIN}/healthz"
