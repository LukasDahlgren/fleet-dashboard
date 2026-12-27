#!/bin/bash
# Turns viewing this Mac's own screen in Fleet on a phone on or off. Leave it off when not in use: the firewall rule
# it needs turns on macOS's packet filter, and iCloud Private Relay stops working while that rule is there.
# Usage: ./scripts/mac-screen.sh on [port] | off | status   (default port 7446; asks for your password)
set -euo pipefail

tailremote="${TAILREMOTE:-/Applications/TailRemote.app/Contents/MacOS/TailRemote}"
settings="$HOME/Library/Application Support/TailRemote/settings.json"
firewall="$(cd "$(dirname "$0")" && pwd)/install-screen-firewall.sh"
rule="/Library/LaunchDaemons/com.lukasdahlgren.fleet-screen-firewall.plist"
action="${1:-}"

[ "$(id -u)" != 0 ] || { echo "Run this without sudo. It asks for your password itself." >&2; exit 1; }
setting() { /usr/bin/plutil -extract "directNetwork.$1" raw -o - "$settings" 2>/dev/null || true; }
listening() { /usr/sbin/lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

case "$action" in
  on)
    port="${2:-7446}"
    # The rule goes in first, so the port is never open without it.
    sudo "$firewall" --install "$port"
    "$tailremote" direct on --port "$port"
    echo "On. Private Relay is unavailable until you run: $0 off"
    ;;
  off)
    port="$(setting port)"
    port="${port:-7446}"
    # The port closes first. If it doesn't, the rule stays.
    "$tailremote" direct off
    for _ in 1 2 3 4 5 6 7 8 9 10; do listening "$port" || break; sleep 0.5; done
    if listening "$port"; then
      echo "Port $port is still open, so the firewall rule was left in place. Quit TailRemote and try again." >&2
      exit 1
    fi
    sudo "$firewall" --uninstall
    echo "Off. Private Relay should be back in a few seconds. If not, restart the Mac."
    ;;
  status)
    [ "$(setting enabled)" = true ] && echo "Direct Network: on" || echo "Direct Network: off"
    [ -e "$rule" ] && echo "Firewall rule: installed" || echo "Firewall rule: not installed"
    ;;
  *) echo "Usage: $0 on [port] | off | status" >&2; exit 2 ;;
esac
