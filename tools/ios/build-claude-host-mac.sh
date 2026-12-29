#!/bin/bash
# Build the macOS harness for hosts/ios/ClaudeHost (see tools/ios/claude-host-mac.m).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="$ROOT/build/claude-host-mac"
mkdir -p "$OUT"
clang -fobjc-arc -O1 -g -Wall -Wno-unused-function -DBERRRY_CLAUDE_HOST=1 \
  -I "$ROOT/hosts/ios/ClaudeHost" -I "$ROOT/hosts/ios" \
  "$ROOT/tools/ios/claude-host-mac.m" "$ROOT/hosts/ios/ClaudeHost/ClaudeHost.m" \
  "$ROOT/hosts/ios/VirtualPaths.m" "$ROOT/hosts/ios/ChangeJournal.m" "$ROOT/tools/ios/vfs/berrry_vfs.c" \
  -x c -DBERRRY_VFS_PREFIX "$ROOT/tools/ios/vfs/berrry_vfs_libc.c" \
  -framework Foundation -framework JavaScriptCore -framework Security -lz -lcompression \
  -o "$OUT/claude-host"
echo "$OUT/claude-host"
