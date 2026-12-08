#!/bin/sh
# Stage the Claude host JS runtime for the QuickJS host: the iOS layer
# (tools/ios/stage-claude-host.sh: js/, vendor/, bun/, just-bash/) plus the
# QuickJS prelude (engine/claude_host/js -> qjs/) and the bin/ command
# modules (tools/baremetal/claude/bin). Never stages cli.js.
#   sh tools/baremetal/claude/stage-host.sh [OUT]   (default build/claude-qjs/host)
set -e
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
OUT=${1:-$ROOT/build/claude-qjs/host}
bash "$ROOT/tools/ios/stage-claude-host.sh" "$OUT" >/dev/null
mkdir -p "$OUT/qjs"
cp "$ROOT/engine/claude_host/js/"*.js "$OUT/qjs/"
# just-bash is built per checkout; a worktree takes the main checkout's
if [ ! -d "$OUT/just-bash" ]; then
  MAIN=$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)/..
  if [ -f "$MAIN/tools/just-bash/build/jb.cjs" ]; then
    mkdir -p "$OUT/just-bash"
    cp "$MAIN/tools/just-bash/build/jb.cjs" "$ROOT/tools/just-bash/jb-shell.js" "$ROOT/tools/just-bash/jb-terminal.js" "$OUT/just-bash/"
  fi
fi
# Command modules for the in-process shell (jb-shell.js commandDirs): each
# bin/<name>.js is a just-bash command (node, git, ...). Bare-metal only.
mkdir -p "$OUT/bin"
cp "$ROOT/tools/baremetal/claude/bin/"*.js "$OUT/bin/"
# `sh ARGS` in the line shell (claude_term.zig): just-bash without Claude.
cp "$ROOT/tools/baremetal/claude/sh-main.js" "$OUT/"
test ! -e "$OUT/cli.js"
echo "$OUT"
