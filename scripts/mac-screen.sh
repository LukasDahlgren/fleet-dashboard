#!/bin/bash
# Turns viewing this Mac's own screen in Fleet on a phone on or off. Leave it off when not in use: the firewall rule
# it needs turns on macOS's packet filter, and iCloud Private Relay stops working while that rule is there.
# Usage:
#   ./scripts/mac-screen.sh on | off | status
#   ./scripts/mac-screen.sh setup [--remove]   once, so the View on phone switch in Fleet works without a password
set -euo pipefail

port=7446
label="com.lukasdahlgren.fleet-screen-firewall"
tailremote="${TAILREMOTE:-/Applications/TailRemote.app/Contents/MacOS/TailRemote}"
settings="$HOME/Library/Application Support/TailRemote/settings.json"
source="$(cd "$(dirname "$0")" && pwd)/install-screen-firewall.sh"
helper="/Library/PrivilegedHelperTools/$label"
rule="/Library/LaunchDaemons/$label.plist"

[ "$(id -u)" != 0 ] || { echo "Run this without sudo. It asks for your password itself." >&2; exit 1; }
setting() { /usr/bin/plutil -extract "directNetwork.$1" raw -o - "$settings" 2>/dev/null || true; }
listening() { /usr/sbin/lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
firewall() {
  local script="$source"
  [ ! -x "$helper" ] || script="$helper"
  # The Hub has no terminal to type a password in.
  if [ -t 0 ]; then sudo "$script" "$@"; else sudo -n "$script" "$@"; fi
}
# TailRemote's output can hold its passcode, so it isn't shown.
direct() { "$tailremote" direct "$@" >/dev/null; }
close_port() {
  local open
  open="$(setting port)"
  open="${open:-$port}"
  direct off || return 1
  for _ in {1..10}; do listening "$open" || return 0; sleep 0.5; done
  return 1
}

case "${1:-}" in
  on)
    # The rule goes in first, so the port is never open without it.
    firewall --install "$port"
    if direct on --port "$port"; then
      for _ in {1..10}; do
        if listening "$port"; then echo "On. Private Relay is unavailable until you turn it off."; exit 0; fi
        sleep 0.5
      done
    fi
    if close_port; then firewall --uninstall; fi
    echo "TailRemote didn't open port $port. Check that it is running." >&2
    exit 1
    ;;
  off)
    # The port closes first. If it doesn't, the rule stays.
    close_port || { echo "TailRemote's port is still open, so the firewall rule was left in place. Quit TailRemote and try again." >&2; exit 1; }
    firewall --uninstall
    echo "Off. Private Relay should be back in a few seconds. If not, restart the Mac."
    ;;
  status)
    [ "$(setting enabled)" = true ] && echo "Direct Network: on" || echo "Direct Network: off"
    [ -e "$rule" ] && echo "Firewall rule: installed" || echo "Firewall rule: not installed"
    [ -x "$helper" ] && echo "Switch in Fleet: set up" || echo "Switch in Fleet: not set up"
    ;;
  setup)
    if [ "${2:-}" = --remove ]; then sudo "$source" --disallow; else sudo "$source" --allow "$(id -un)"; fi
    ;;
  *) echo "Usage: $0 on | off | status | setup [--remove]" >&2; exit 2 ;;
esac
