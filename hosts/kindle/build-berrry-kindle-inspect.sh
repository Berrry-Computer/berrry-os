#!/bin/sh
# Builds hosts/kindle/artifacts/BerrryKindleInspect.app -- a read-only reader
# for the mounted Kindle volume. Same bundle trick as the helper app: the
# removable-volumes TCC grant belongs to an app, not to a shell, so Terminal
# gets "Operation not permitted" on /Volumes/Kindle no matter what.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
APP="$ARTIFACT_DIR/BerrryKindleInspect.app"
MACOS="$APP/Contents/MacOS"

mkdir -p "$MACOS"
cp "$ROOT/hosts/kindle/BerrryKindleInspect.Info.plist" "$APP/Contents/Info.plist"

swiftc "$ROOT/hosts/kindle/BerrryKindleInspect.swift" \
  -o "$MACOS/BerrryKindleInspect"

chmod +x "$MACOS/BerrryKindleInspect"

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP" >/dev/null
fi

echo "$APP"
