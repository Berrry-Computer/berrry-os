#!/bin/bash
# Run a raised Bun AOT program (or any script) on a host, with the raised-program runtime
# (runtime/bunhost.js) loaded first.
#
#   tools/bun-aot/runprog.sh node|qjs|cq FILE.js [args...]
#   BUNHOST=0 ...            run without bunhost.js
#
# cq = claude-qjs (engine/claude_host) with this checkout's Node layer (hosts/ios/ClaudeHost/js,
# engine/claude_host/js, agents/claude-node): the file is wrapped as a flattened bundle
# ("// berrry-claude-ios-flat"), so it runs as CommonJS with require, process, Buffer, Bun shim.
#   CLAUDE_QJS   the claude-qjs binary (default: <repo>/build/claude-qjs/claude-qjs)
#   HOST_JS      the Node layer dir (default: <repo>/hosts/ios/ClaudeHost/js)
#   NODE_VENDOR  vendor/node_modules dir of a built host (default: <repo>/build/claude-qjs-kindle/host/vendor)
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
COMMON=$(cd "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
mode=$1 file=$2; shift 2 || { echo "usage: runprog.sh node|qjs|cq FILE.js [args...]" >&2; exit 2; }
TMP=${TMPDIR:-/tmp}/bunaot-run.$$
mkdir -p "$TMP"; trap 'rm -rf "$TMP"' EXIT
src=$TMP/$(basename "$file")
{ [ "$mode" = cq ] && echo '// berrry-claude-ios-flat raised'
  [ "${BUNHOST:-1}" = 1 ] && cat "$HERE/runtime/bunhost.js"
  # the program in its own function scope, so its leading "use strict" stays a directive
  echo ";(function () {"; cat "$file"; echo "}).call(this);"; } > "$src"
case $mode in
  node) exec node "$src" "$@" ;;
  qjs) exec qjs --std "$src" "$@" ;;
  cq)
    H=$TMP/host; mkdir -p "$H"
    ln -s "${HOST_JS:-$ROOT/hosts/ios/ClaudeHost/js}" "$H/js"
    ln -s "$ROOT/engine/claude_host/js" "$H/qjs"
    ln -s "$ROOT/agents/claude-node" "$H/bun"
    ln -s "${NODE_VENDOR:-$COMMON/build/claude-qjs-kindle/host/vendor}" "$H/vendor"
    # stay in the caller's cwd: programs read files relative to it
    "${CLAUDE_QJS:-$COMMON/build/claude-qjs/claude-qjs}" --host-dir "$H" --cli "$src" -- "$@" ;;
  *) echo "mode: node|qjs|cq" >&2; exit 2 ;;
esac
