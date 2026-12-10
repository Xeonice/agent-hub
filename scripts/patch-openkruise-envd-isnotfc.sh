#!/usr/bin/env bash
# Patch OpenKruise Agents `sandbox-injection-config` so upstream E2B `envd` runs in
# non-Firecracker mode (`-isnotfc`) and logs to `/tmp/envd.log` instead of spamming
# `error getting mmds token: Put "http://169.254.169.254/latest/api/token"` into
# main container stdout (`/proc/1/fd/1`) every second.
set -euo pipefail

NS="${OPENKRUISE_NAMESPACE:-sandbox-system}"

echo "[patch-envd] Patching ConfigMap/${NS}/sandbox-injection-config..."
kubectl get cm -n "${NS}" sandbox-injection-config -o json | python3 -c '
import sys, json
cm = json.load(sys.stdin)
ar = json.loads(cm["data"]["agent-runtime"])
ar["mainContainer"]["lifecycle"]["postStart"]["exec"]["command"] = [
    "bash",
    "-c",
    "sed \x27s|nohup \\$ENVD_DIR/envd > /proc/1/fd/1 2>&1 &|nohup \\$ENVD_DIR/envd -isnotfc > /tmp/envd.log 2>\\&1 \\&|\x27 /mnt/envd/envd-run.sh | bash"
]
cm["data"]["agent-runtime"] = json.dumps(ar, indent=2) + "\n"
for k in ("resourceVersion", "uid", "creationTimestamp", "managedFields"):
    cm["metadata"].pop(k, None)
json.dump(cm, sys.stdout)
' | kubectl apply -f -

echo "[patch-envd] Restarting agents-sandbox-controller..."
kubectl rollout restart deployment/agents-sandbox-controller -n "${NS}"
kubectl rollout status deployment/agents-sandbox-controller -n "${NS}" --timeout=60s
echo "[patch-envd] Done. Newly created Sandbox pods will run envd with -isnotfc."
