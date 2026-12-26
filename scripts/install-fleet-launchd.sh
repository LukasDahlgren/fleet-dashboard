#!/usr/bin/env bash
set -euo pipefail

# Install or uninstall Fleet.app as a macOS login LaunchAgent (starts in menu bar on login).
# Usage:
#   ./scripts/install-fleet-launchd.sh --install
#   ./scripts/install-fleet-launchd.sh --uninstall

ACTION="${1:-}"
PLIST_LABEL="com.lukasdahlgren.fleet"
LEGACY_LABEL="com.lukasdahlgren.fleetbar"
PLIST_PATH="$HOME/Library/LaunchAgents/${PLIST_LABEL}.plist"
LEGACY_PLIST_PATH="$HOME/Library/LaunchAgents/${LEGACY_LABEL}.plist"

if [[ -d "/Applications/Fleet.app" ]]; then
  APP_PATH="/Applications/Fleet.app"
else
  APP_PATH="$HOME/Applications/Fleet.app"
fi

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

if [[ ! -d "$APP_PATH" ]]; then
  echo "Error: Fleet.app not found in /Applications or ~/Applications. Run ./macos-app/build.sh --install first." >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents"

# Clean up legacy FleetBar login item if present.
if [[ -f "$LEGACY_PLIST_PATH" ]]; then
  launchctl bootout "gui/$(id -u)" "$LEGACY_PLIST_PATH" 2>/dev/null || true
  rm -f "$LEGACY_PLIST_PATH"
  echo "Removed legacy LaunchAgent: $LEGACY_LABEL"
fi

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/open</string>
    <string>-a</string>
    <string>${APP_PATH}</string>
    <string>--args</string>
    <string>--background</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "$PLIST_PATH" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
echo "Installed LaunchAgent: $PLIST_LABEL (starts $APP_PATH in menu bar at login)"
