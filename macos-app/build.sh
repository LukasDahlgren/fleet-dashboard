#!/bin/bash
# Builds build/Fleet.app with swiftc. --install also copies it to /Applications (or ~/Applications).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

install=false
for arg in "$@"; do
  case "$arg" in
    --install) install=true ;;
    *) echo "Usage: $0 [--install]" >&2; exit 2 ;;
  esac
done

mkdir -p Resources
if [ ! -f Resources/AppIcon.icns ] || [ scripts/generate-icon.swift -nt Resources/AppIcon.icns ]; then
  swift scripts/generate-icon.swift Resources/AppIcon.icns
fi

app="build/Fleet.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"

swiftc -swift-version 6 -O -whole-module-optimization -parse-as-library \
  -target arm64-apple-macosx14.0 \
  -module-name Fleet \
  -o "$app/Contents/MacOS/Fleet" \
  Sources/*.swift

cp Info.plist "$app/Contents/Info.plist"
cp fixtures/*.json ../hub/screen-connect.css ../hub/screen-connect.js ../hub/screen-unlock.js "$app/Contents/Resources/"
if [ -d Resources ]; then cp Resources/* "$app/Contents/Resources/"; fi
plutil -lint -s "$app/Contents/Info.plist"
codesign --force --sign - "$app"
codesign --verify --strict "$app"
echo "Built $PWD/$app"

if $install; then
  if [ -w "/Applications" ]; then
    dest="/Applications/Fleet.app"
  else
    mkdir -p "$HOME/Applications"
    dest="$HOME/Applications/Fleet.app"
  fi
  rm -rf "$dest.new"
  ditto "$app" "$dest.new"
  rm -rf "$dest"
  mv "$dest.new" "$dest"
  echo "Installed $dest"
fi
