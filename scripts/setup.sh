#!/usr/bin/env bash
# Creates config.json from the example if it is missing. Never overwrites an existing config.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
EXAMPLE="$ROOT/config.example.json"
CONFIG="$ROOT/config.json"

if [[ ! -f "$EXAMPLE" ]]; then
  echo "Missing $EXAMPLE" >&2
  exit 1
fi

if [[ -f "$CONFIG" ]]; then
  echo "config.json already exists. Leaving it unchanged."
else
  cp "$EXAMPLE" "$CONFIG"
  echo "Wrote config.json from config.example.json."
fi

echo
echo "Next:"
echo "  1. Edit config.json: set this Mac's Tailscale address and DNS name."
echo "  2. Put the Tailscale addresses that may use the terminal and files in terminal.devices and files.devices."
echo "  3. Start the Hub: node hub/server.mjs"
echo "  4. Optional: keep it running after login with ./scripts/install-mac-launchd.sh --install"
echo
echo "A Windows PC is optional. Add it to machines[] after the agent is installed."
echo "Labs stay off until you set labs.accounts, labs.updates, labs.t3, or labs.cloud to true."
