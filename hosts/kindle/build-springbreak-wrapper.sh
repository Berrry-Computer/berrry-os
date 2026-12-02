#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
APP="$ARTIFACT_DIR/SpringBreakWrapper.app"
MACOS="$APP/Contents/MacOS"

mkdir -p "$MACOS"
cp "$ROOT/hosts/kindle/SpringBreakWrapper.Info.plist" "$APP/Contents/Info.plist"

swiftc "$ROOT/hosts/kindle/SpringBreakWrapper.swift" \
  -o "$MACOS/SpringBreakWrapper"

chmod +x "$MACOS/SpringBreakWrapper"

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP" >/dev/null
fi

echo "$APP"
