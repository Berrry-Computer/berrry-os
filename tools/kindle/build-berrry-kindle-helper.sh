#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
APP="$ARTIFACT_DIR/BerrryKindleHelper.app"
MACOS="$APP/Contents/MacOS"

mkdir -p "$MACOS"
cp "$ROOT/tools/kindle/BerrryKindleHelper.Info.plist" "$APP/Contents/Info.plist"

swiftc "$ROOT/tools/kindle/BerrryKindleHelper.swift" \
  -o "$MACOS/BerrryKindleHelper"

chmod +x "$MACOS/BerrryKindleHelper"

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP" >/dev/null
fi

echo "$APP"
