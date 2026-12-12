#!/bin/bash
# Run a raised Bun AOT program (or any script) on a host, with the raised-program runtime
# (runtime/bunhost.js) loaded first.
#
#   tools/bun-aot/runprog.sh node|qjs|cq FILE.js [args...]
#   BUNHOST=0 ...            run without bunhost.js
#
# cq = claude-qjs (engine/claude_host) with this checkout's Node layer (hosts/ios/ClaudeHost/js,
# engine/claude_host/js, agents/claude-node), with require, process, Buffer, Bun shim. bunhost.js and
# the file run as two global scripts of a qjs-chunks bundle ("// berrry-claude-ios-flat ...
# format=qjs-chunks", the CommonJS names as globals); its bytecode (claude-qjs --compile, strip 1:
# line numbers kept, chunk 1's are the file's) is cached by the file's, bunhost.js's and claude-qjs's
# path, size and mtime, so a rerun of the same program does not parse it again (a 32 MB raised
# program: 1.4 s to compile, 0.1 s to load).
#   BUNAOT_CACHE  the bytecode cache dir (default: $TMPDIR/bunaot-cache; one .qbc kept per file name)
#   BUNAOT_QBC=0  run the chunks as source (no cache)
#   BUNAOT_CQ=wrap  the old way: the file in a function, wrapped as a CommonJS flattened bundle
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
CQ=${CLAUDE_QJS:-$COMMON/build/claude-qjs/claude-qjs}
if [ "$mode" = cq ] && [ "${BUNAOT_CQ:-}" != wrap ]; then
  # a qjs-chunks bundle: header, "#chunk OFFSET LENGTH" (absolute, fixed width), the chunks
  chunks=("$file"); [ "${BUNHOST:-1}" = 1 ] && chunks=("$HERE/runtime/bunhost.js" "$file")
  size() { wc -c < "$1" | tr -d ' '; }
  mkchunks() {
    local head="// berrry-claude-ios-flat raised format=qjs-chunks chunks=${#chunks[@]}" f off
    off=$(( ${#head} + 1 + ${#chunks[@]} * 33 ))
    echo "$head"
    for f in "${chunks[@]}"; do printf '#chunk %012d %012d\n' "$off" "$(size "$f")"; off=$(( off + $(size "$f") )); done
    cat "${chunks[@]}"
  }
  name=$(basename "$file" .js)
  if [ "${BUNAOT_QBC:-1}" = 0 ]; then
    src=$TMP/$name.chunks; mkchunks > "$src"
  else
    C=${BUNAOT_CACHE:-${TMPDIR:-/tmp}/bunaot-cache}; mkdir -p "$C"
    key=$({ stat -f '%N %z %m' "${chunks[@]}" "$CQ" 2>/dev/null || stat -c '%n %s %Y' "${chunks[@]}" "$CQ"; } | cksum | cut -d' ' -f1)
    src=$C/$name.$key.qbc
    if [ ! -f "$src" ]; then
      mkchunks > "$TMP/$name.chunks"
      "$CQ" --compile "$TMP/$name.chunks" "$TMP/$name.qbc" --strip 1 > "$TMP/compile.log" 2>&1 \
        || { grep -v '^chunk [0-9]*: [0-9]* B source ->' "$TMP/compile.log" >&2; exit 1; }
      rm -f "$C/$name".*.qbc; mv "$TMP/$name.qbc" "$src"
    fi
  fi
else
{ [ "$mode" = cq ] && echo '// berrry-claude-ios-flat raised'
  [ "${BUNHOST:-1}" = 1 ] && cat "$HERE/runtime/bunhost.js"
  # the program in its own function scope, so its leading "use strict" stays a directive
  echo ";(function () {"; cat "$file"; echo "}).call(this);"; } > "$src"
fi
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
    "$CQ" --host-dir "$H" --cli "$src" -- "$@" ;;
  *) echo "mode: node|qjs|cq" >&2; exit 2 ;;
esac
