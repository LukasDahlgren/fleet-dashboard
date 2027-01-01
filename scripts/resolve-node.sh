#!/usr/bin/env bash
# Print the Node binary Fleet should use.
# PATH Node 20+ wins, so an existing install keeps the Node it already uses.
# Otherwise the bundled copy in ~/.local/share/fleet/node is used.
set -euo pipefail

MIN_MAJOR=20
BUNDLED="${FLEET_NODE_DIR:-$HOME/.local/share/fleet/node}/bin/node"

node_major() {
  "$1" -p "process.versions.node.split('.')[0]" 2>/dev/null || true
}

suitable() {
  local bin="$1" major
  [[ -n "$bin" && -x "$bin" ]] || return 1
  major="$(node_major "$bin")"
  [[ "$major" =~ ^[0-9]+$ ]] && (( major >= MIN_MAJOR ))
}

if command -v node >/dev/null 2>&1; then
  path_node="$(command -v node)"
  if suitable "$path_node"; then
    echo "$path_node"
    exit 0
  fi
fi

if suitable "$BUNDLED"; then
  echo "$BUNDLED"
  exit 0
fi

echo "Node.js 20+ was not found on PATH or in $BUNDLED." >&2
echo "Run ./scripts/bundle-node.sh, or install Node.js 20 or later." >&2
exit 1
