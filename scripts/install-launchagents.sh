#!/usr/bin/env bash
set -euo pipefail

# Installs and starts the decoupled macOS LaunchAgents for Agent Hub on Mac mini:
#   - local.colima.default        -> Colima (docker+k3s) foreground daemon independent of Orca
#   - local.agent-hub.portforwards -> Self-healing k3s port-forwards (:3100, :3200, :3000, :9090, :4466)

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLIST_DIR="${HOME}/Library/LaunchAgents"
UID_NUM="$(id -u)"

mkdir -p "${PLIST_DIR}" "${HOME}/Library/Logs/agent-hub" "${HOME}/Library/Logs/colima"
chmod 755 "${ROOT_DIR}/scripts/run-k3s-portforwards.sh"

install_colima_agent() {
  local label="local.colima.default"
  local wrapper="${HOME}/.colima/launchd-start.sh"
  local plist_path="${PLIST_DIR}/${label}.plist"
  local reload="${1:-false}"

  cat > "${wrapper}" <<EOF
#!/usr/bin/env bash
set -euo pipefail

export HOME="${HOME}"
export USER="${USER}"
export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "\${HOME}/Library/Logs/colima"

# Uses existing profile config at ~/.colima/default/colima.yaml (8C/16G/80G/vz/nested-virt/network-address/k3s)
exec /opt/homebrew/bin/colima start --foreground
EOF
  chmod 755 "${wrapper}"

  cat > "${plist_path}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${wrapper}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${HOME}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>15</integer>
  <key>ExitTimeOut</key>
  <integer>60</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${HOME}/Library/Logs/colima/colima.log</string>
  <key>StandardErrorPath</key>
  <string>${HOME}/Library/Logs/colima/colima.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>USER</key>
    <string>${USER}</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
EOF
  plutil -lint "${plist_path}" >/dev/null

  if [[ "${reload}" == "true" ]] || ! launchctl print "gui/${UID_NUM}/${label}" >/dev/null 2>&1; then
    launchctl bootout "gui/${UID_NUM}/${label}" 2>/dev/null || true
    for _ in $(seq 1 20); do
      if ! launchctl print "gui/${UID_NUM}/${label}" >/dev/null 2>&1; then
        break
      fi
      sleep 0.5
    done
    launchctl bootstrap "gui/${UID_NUM}" "${plist_path}"
    launchctl enable "gui/${UID_NUM}/${label}"
    echo "[launchagent] Installed and started ${label} -> ${plist_path}"
  else
    echo "[launchagent] ${label} already loaded; plist verified at ${plist_path}"
  fi
}

install_portforwards_agent() {
  local label="local.agent-hub.portforwards"
  local plist_path="${PLIST_DIR}/${label}.plist"

  cat > "${plist_path}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${ROOT_DIR}/scripts/run-k3s-portforwards.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${HOME}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${HOME}/Library/Logs/agent-hub/portforwards.log</string>
  <key>StandardErrorPath</key>
  <string>${HOME}/Library/Logs/agent-hub/portforwards.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>USER</key>
    <string>${USER}</string>
    <key>KUBECONFIG</key>
    <string>${HOME}/.kube/config</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
EOF
  plutil -lint "${plist_path}" >/dev/null

  launchctl bootout "gui/${UID_NUM}/${label}" 2>/dev/null || true
  for _ in $(seq 1 20); do
    if ! launchctl print "gui/${UID_NUM}/${label}" >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
  launchctl bootstrap "gui/${UID_NUM}" "${plist_path}"
  launchctl enable "gui/${UID_NUM}/${label}"
  echo "[launchagent] Installed and started ${label} -> ${plist_path}"
}

RELOAD_COLIMA="false"
if [[ "${1:-}" == "--reinstall-colima" ]]; then
  RELOAD_COLIMA="true"
fi

install_colima_agent "${RELOAD_COLIMA}"
install_portforwards_agent
