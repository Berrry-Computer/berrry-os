#!/bin/bash
# Build the macOS harness for app/ios/ClaudeHost (see tools/ios/claude-host-mac.m).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/build/claude-host-mac"
mkdir -p "$OUT"
clang -fobjc-arc -O1 -g -Wall -Wno-unused-function -DBERRRY_CLAUDE_HOST=1 \
  -I "$ROOT/app/ios/ClaudeHost" -I "$ROOT/app/ios" \
  "$ROOT/tools/ios/claude-host-mac.m" "$ROOT/app/ios/ClaudeHost/ClaudeHost.m" \
  "$ROOT/app/ios/VirtualPaths.m" "$ROOT/tools/ios/vfs/berrry_vfs.c" \
  -x c -DBERRRY_VFS_PREFIX "$ROOT/tools/ios/vfs/berrry_vfs_libc.c" \
  -framework Foundation -framework JavaScriptCore -framework Security -lz -lcompression \
  -o "$OUT/claude-host"
echo "$OUT/claude-host"
