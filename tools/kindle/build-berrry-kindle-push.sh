#!/bin/sh
# Builds tools/kindle/artifacts/BerrryKindlePush.app -- the generic write half
# of the Kindle tooling. Same bundle trick as the helper/inspect/runme apps:
# the removable-volumes TCC grant belongs to an app, not to a shell, so
# Terminal gets "Operation not permitted" on /Volumes/Kindle regardless.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
APP="$ARTIFACT_DIR/BerrryKindlePush.app"
MACOS="$APP/Contents/MacOS"

mkdir -p "$MACOS"
cp "$ROOT/tools/kindle/BerrryKindlePush.Info.plist" "$APP/Contents/Info.plist"

swiftc "$ROOT/tools/kindle/BerrryKindlePush.swift" \
  -o "$MACOS/BerrryKindlePush"

chmod +x "$MACOS/BerrryKindlePush"

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP" >/dev/null
fi

echo "$APP"
