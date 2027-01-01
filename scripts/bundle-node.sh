#!/usr/bin/env bash
# Fetch and verify an official Node.js 20+ LTS build into a Fleet-owned directory.
# Works without a separate Node install: curl, tar, and shasum/sha256sum are enough.
# Usage:
#   ./scripts/bundle-node.sh
#   ./scripts/bundle-node.sh --dest DIR
#   ./scripts/bundle-node.sh --force
#   ./scripts/bundle-node.sh --print-path
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${FLEET_NODE_DIR:-$HOME/.local/share/fleet/node}"
FORCE=false
PRINT_PATH=false
MIN_MAJOR=20
INDEX_URL="https://nodejs.org/dist/index.json"

usage() {
  echo "Usage: $0 [--dest DIR] [--force] [--print-path]" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dest) DEST="${2:-}"; shift 2 ;;
    --force) FORCE=true; shift ;;
    --print-path) PRINT_PATH=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage; exit 2 ;;
  esac
done

if [[ -z "$DEST" ]]; then
  echo "Missing --dest directory." >&2
  exit 2
fi

NODE_BIN="$DEST/bin/node"

if $PRINT_PATH; then
  if [[ -x "$NODE_BIN" ]]; then
    echo "$NODE_BIN"
    exit 0
  fi
  echo "No bundled Node at $NODE_BIN" >&2
  exit 1
fi

node_major() {
  local bin="$1"
  "$bin" -p "process.versions.node.split('.')[0]" 2>/dev/null || true
}

if ! $FORCE && [[ -x "$NODE_BIN" ]]; then
  major="$(node_major "$NODE_BIN")"
  if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= MIN_MAJOR )); then
    echo "Node.js is already bundled at $NODE_BIN"
    exit 0
  fi
fi

# Prefer the Node installer when a suitable Node is already on PATH.
if command -v node >/dev/null 2>&1; then
  major="$(node_major "$(command -v node)")"
  if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= MIN_MAJOR )); then
    args=(--dest "$DEST")
    $FORCE && args+=(--force)
    exec node "$ROOT/scripts/bundle-node.mjs" "${args[@]}"
  fi
fi

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "Need $1 to download Node.js." >&2; exit 1; }
}
need curl
need tar
need awk
if command -v shasum >/dev/null 2>&1; then
  hash_file() { shasum -a 256 "$1" | awk '{print $1}'; }
elif command -v sha256sum >/dev/null 2>&1; then
  hash_file() { sha256sum "$1" | awk '{print $1}'; }
else
  echo "Need shasum or sha256sum to verify Node.js." >&2
  exit 1
fi

os="$(uname -s)"
arch="$(uname -m)"
case "$os" in
  Darwin) platform=darwin ;;
  Linux) platform=linux ;;
  *) echo "This script bundles Node.js on macOS. On Windows use agent-win/bundle-node.ps1." >&2; exit 1 ;;
esac
case "$arch" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) echo "No official Node.js build for $os $arch." >&2; exit 1 ;;
esac

case "$platform-$arch" in
  darwin-arm64) file_key=osx-arm64-tar; archive_os=darwin ;;
  darwin-x64) file_key=osx-x64-tar; archive_os=darwin ;;
  linux-arm64) file_key=linux-arm64; archive_os=linux ;;
  linux-x64) file_key=linux-x64; archive_os=linux ;;
  *) echo "No official Node.js build for $platform $arch." >&2; exit 1 ;;
esac

fetch() {
  local url="$1" out="$2"
  case "$url" in
    https://nodejs.org/dist/*) ;;
    *) echo "Node.js download left nodejs.org." >&2; exit 1 ;;
  esac
  curl -fsSL --proto '=https' --tlsv1.2 -A 'Fleet-Dashboard' -o "$out" "$url"
}

tmp="$(mktemp -d "${TMPDIR:-/tmp}/fleet-node.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

fetch "$INDEX_URL" "$tmp/index.json"

version=""
while IFS= read -r line || [[ -n "$line" ]]; do
  [[ "$line" == *'"lts":"'* ]] || continue
  [[ "$line" =~ \"version\":\"(v[0-9]+\.[0-9]+\.[0-9]+)\" ]] || continue
  candidate="${BASH_REMATCH[1]}"
  major="${candidate#v}"
  major="${major%%.*}"
  (( major >= MIN_MAJOR )) || continue
  [[ "$line" == *"\"$file_key\""* ]] || continue
  version="$candidate"
  break
done < "$tmp/index.json"

if [[ -z "$version" ]]; then
  echo "No official Node.js ${MIN_MAJOR}+ LTS build for $platform $arch." >&2
  exit 1
fi

archive="node-${version}-${archive_os}-${arch}.tar.gz"
sums_url="https://nodejs.org/dist/${version}/SHASUMS256.txt"
archive_url="https://nodejs.org/dist/${version}/${archive}"

fetch "$sums_url" "$tmp/SHASUMS256.txt"
expected="$(awk -v name="$archive" '$2 == name { print tolower($1); exit }' "$tmp/SHASUMS256.txt")"
if [[ ! "$expected" =~ ^[a-f0-9]{64}$ ]]; then
  echo "No SHA-256 for $archive." >&2
  exit 1
fi

fetch "$archive_url" "$tmp/$archive"
got="$(hash_file "$tmp/$archive")"
if [[ "$got" != "$expected" ]]; then
  echo "SHA-256 did not match for the Node.js download." >&2
  exit 1
fi

mkdir -p "$tmp/unpack"
tar -xzf "$tmp/$archive" -C "$tmp/unpack"
extracted="$tmp/unpack/node-${version}-${archive_os}-${arch}"
if [[ ! -x "$extracted/bin/node" ]]; then
  echo "The Node.js archive has no node binary." >&2
  exit 1
fi

staged="${DEST}.installing"
rm -rf "$staged"
mkdir -p "$(dirname "$DEST")" "$staged"
cp -R "$extracted"/. "$staged"/
printf '%s\n' "$version" > "$staged/VERSION"
chmod 755 "$staged/bin/node"
rm -rf "$DEST"
mv "$staged" "$DEST"
echo "Installed Node.js $version at $NODE_BIN"
