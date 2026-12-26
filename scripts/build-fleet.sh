#!/bin/bash
# Build Fleet.app, install it, and restart it in the menu bar.
# --hub also restarts the Hub, needed after changes to hub/*.mjs.
# Available everywhere as `build-fleet` through a symlink in ~/.local/bin.
set -euo pipefail

restart_hub=false
for arg in "$@"; do
  case "$arg" in
    --hub) restart_hub=true ;;
    *) echo "Usage: build-fleet [--hub]" >&2; exit 2 ;;
  esac
done

repo="$(dirname "$(dirname "$(realpath "${BASH_SOURCE[0]}")")")"

# A failed build stops here and leaves the running app and Hub alone.
"$repo/macos-app/build.sh" --install

if $restart_hub; then
  launchctl kickstart -k "gui/$(id -u)/com.lukasdahlgren.fleet-dashboard"
  echo "Hub restarted."
fi

app="/Applications/Fleet.app"
[ -w /Applications ] || app="$HOME/Applications/Fleet.app"

if pkill -x Fleet; then
  for _ in {1..50}; do
    pgrep -x Fleet >/dev/null || break
    sleep 0.1
  done
  if pgrep -x Fleet >/dev/null; then
    echo "Installed, but the old Fleet did not quit. Quit it and open $app." >&2
    exit 1
  fi
fi

open "$app" --args --background
echo "Fleet restarted in the menu bar."
