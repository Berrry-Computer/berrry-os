#!/bin/bash
# Stage the Claude host JS runtime into one folder: the iOS app bundles it as
# the claude-host resource folder (scripts/build-ios.sh stages it into
# build/ios-resources/claude-host); the Mac harness takes it via --host-dir.
# Never stages cli.js: Claude Code is not redistributable; it is supplied at
# runtime (Documents/claude/cli.js on iOS, --cli on the Mac harness).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${1:-$ROOT/build/claude-host-resources}"
rm -rf "$OUT"
mkdir -p "$OUT/bun/vendor"
cp -R "$ROOT/hosts/ios/ClaudeHost/js" "$OUT/js"
cp -R "$ROOT/hosts/ios/ClaudeHost/vendor" "$OUT/vendor"
cp "$ROOT/agents/claude-node/bun-shim.js" "$ROOT/agents/claude-node/bun-ant.js" "$OUT/bun/"
cp -R "$ROOT/agents/claude-node/vendor/ws" "$OUT/bun/vendor/ws"
# just-bash runs bash/sh in-process (see node.js spawnShell); built by
# tools/just-bash/build.sh, optional (without it there is no shell).
if [ -f "$ROOT/tools/just-bash/build/jb.cjs" ]; then
  mkdir -p "$OUT/just-bash"
  cp "$ROOT/tools/just-bash/build/jb.cjs" "$ROOT/tools/just-bash/jb-shell.js" \
    "$ROOT/tools/just-bash/jb-terminal.js" "$OUT/just-bash/"
fi
test ! -e "$OUT/cli.js"
echo "$OUT"
