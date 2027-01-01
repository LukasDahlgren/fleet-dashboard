#!/usr/bin/env bash
set -euo pipefail

# Install or uninstall the Fleet Dashboard Hub as a macOS LaunchAgent (auto-starts at login)
# Usage:
#   ./scripts/install-mac-launchd.sh --install
#   ./scripts/install-mac-launchd.sh --uninstall

ACTION="${1:-}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLIST_LABEL="com.lukasdahlgren.fleet-dashboard"
PLIST_PATH="$HOME/Library/LaunchAgents/${PLIST_LABEL}.plist"
LOG_DIR="$HOME/Library/Logs/fleet-dashboard"
NODE_BIN="$("$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/resolve-node.sh" || true)"

if [[ "$ACTION" == "--uninstall" ]]; then
  launchctl bootout "gui/$(id -u)" "$PLIST_PATH" 2>/dev/null || true
  rm -f "$PLIST_PATH"
  echo "Removed LaunchAgent: $PLIST_LABEL"
  exit 0
fi

if [[ "$ACTION" != "--install" ]]; then
  echo "Usage: $0 --install | --uninstall" >&2
  exit 1
fi

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js 20+ not found on PATH or in the Fleet Node directory." >&2
  echo "Run ./scripts/bundle-node.sh, or install Node.js 20 or later." >&2
  exit 1
fi

if [[ ! -f "$REPO_DIR/config.json" ]]; then
  echo "Error: $REPO_DIR/config.json not found. Copy config.example.json and fill in your machines first." >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${REPO_DIR}/hub/server.mjs</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${REPO_DIR}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${LOG_DIR}/hub.log</string>
  <key>StandardErrorPath</key>
  <string>${LOG_DIR}/hub.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "$PLIST_PATH" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
echo "Installed and started LaunchAgent: $PLIST_LABEL"
echo "Logs: $LOG_DIR/hub.log"
