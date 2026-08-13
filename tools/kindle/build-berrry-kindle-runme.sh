#!/bin/sh
# Builds tools/kindle/artifacts/BerrryKindleRunme.app -- a read-only reader
# for the mounted Kindle volume. Same bundle trick as the helper app: the
# removable-volumes TCC grant belongs to an app, not to a shell, so Terminal
# gets "Operation not permitted" on /Volumes/Kindle no matter what.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
APP="$ARTIFACT_DIR/BerrryKindleRunme.app"
MACOS="$APP/Contents/MacOS"

mkdir -p "$MACOS"
cp "$ROOT/tools/kindle/BerrryKindleRunme.Info.plist" "$APP/Contents/Info.plist"

swiftc "$ROOT/tools/kindle/BerrryKindleRunme.swift" \
  -o "$MACOS/BerrryKindleRunme"

chmod +x "$MACOS/BerrryKindleRunme"

if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP" >/dev/null
fi

echo "$APP"
