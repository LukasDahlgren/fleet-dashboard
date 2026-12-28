#!/usr/bin/env bash
# Copies agent-win/ to the PC and restarts the agent there. Run it in WSL on that PC.
#   ./scripts/deploy-agent.sh           copy what changed, restart, and check that it answers
#   ./scripts/deploy-agent.sh --check   only show what differs
# The replaced files are kept in backup-previous/. files.json is the PC's own and is never touched.
set -euo pipefail

check=false
case "${1:-}" in
  '') ;;
  --check) check=true ;;
  *) echo "Usage: $0 [--check]" >&2; exit 2 ;;
esac

src="$(cd "$(dirname "${BASH_SOURCE[0]}")/../agent-win" && pwd)"
dest="${FLEET_AGENT_DIR:-/mnt/c/Users/lukas/Scripts/pc-dashboard}"
[ -d "$dest" ] || { echo "No agent in $dest. Run this in WSL on the PC." >&2; exit 1; }

changed=()
for file in "$src"/*; do
  cmp -s "$file" "$dest/${file##*/}" || changed+=("${file##*/}")
done
if [ ${#changed[@]} -eq 0 ]; then echo "The PC already has this version."; exit 0; fi
printf 'Differs: %s\n' "${changed[@]}"
if $check; then exit 1; fi

# Without it the new agent would refuse the Hub.
[ -f "$dest/files.json" ] || { echo 'Create files.json there first: { "devices": ["<the Hub'"'"'s Tailscale address>"] }' >&2; exit 1; }
for file in "$src"/*.js; do node --check "$file"; done

mkdir -p "$dest/backup-previous"
for name in "${changed[@]}"; do
  if [ -f "$dest/$name" ]; then cp "$dest/$name" "$dest/backup-previous/$name"; fi
  cp "$src/$name" "$dest/$name"
done

want="$(sed -nE 's/^const AGENT_VERSION = ([0-9]+);.*/\1/p' "$src/server.js")"
powershell.exe -NoProfile -Command "Start-ScheduledTask -TaskName PCDashboardRestart" </dev/null
# WSL can't reach its own PC's Tailscale address, so Windows asks.
got="$(powershell.exe -NoProfile -Command '
  $ip = (tailscale ip -4 | Select-Object -First 1).Trim()
  Start-Sleep 3
  foreach ($i in 1..15) {
    try { (Invoke-RestMethod "http://${ip}:8787/api/status" -TimeoutSec 15).agentVersion; exit } catch { Start-Sleep 2 }
  }' </dev/null | tr -d '\r\n ')"
if [ "$got" != "$want" ]; then
  echo "The agent did not come back as v$want (got: ${got:-no answer}). The old files are in $dest/backup-previous." >&2
  exit 1
fi
echo "Agent v$got is running."
