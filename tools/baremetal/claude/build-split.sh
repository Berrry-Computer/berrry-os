#!/bin/sh
# Hot/cold split of the Claude Code bundle for claude-qjs (opt-in; the plain
# cli.qbc of docs/baremetal-claude.md "Install and run" is unchanged):
#   OUT/cli.qbc        hot: every __esm chunk a traced session ran, + the rest
#                      of the top level (var/function declarations, __export
#                      tables, stubs for the cold inits)
#   OUT/cli.cold.qbc   cold: the init bodies and functions of the other
#                      chunks, run as global scripts on the first call of any
#                      cold init (bootstrap.js __ccLoadCold), never before
#   OUT/cli.bunfs.json the embedded /$bunfs assets, parsed on first access
# Install all three side by side (the bundle finds the side files next to
# cli.qbc). A chunk the trace missed still works: it just loads the cold file.
#
#   sh tools/baremetal/claude/build-split.sh [--hot LIST] [--strip N] [--rom] [--cli cli.js] [OUT]
#   --rom: the hot file with ROM atoms (run with CLAUDE_QBC_MMAP=1, "Bytecode
#         in place"); the cold file stays a plain .qbc, copied into the heap
#         when it loads (a ROM file needs the one atom table the runtime
#         installed at start, and that is the hot file's)
#   LIST: chunk names, one per line, or host profile JSONs (comma-separated);
#         default tools/baremetal/claude/hot-<version>.txt
#   OUT:  default build/claude-qjs/split
# Trace (to make a new LIST): sh tools/baremetal/claude/trace-hot.sh.
# Needs build/claude-qjs/claude-qjs (build-mac.sh). docs/baremetal-claude.md,
# "Hot/cold split".
set -e
ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
MAIN=$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)/..
HOT= STRIP=1 CLI= OUT= ROM=
while [ $# -gt 0 ]; do
  case $1 in
    --hot) HOT=$2; shift 2 ;;
    --strip) STRIP=$2; shift 2 ;;
    --cli) CLI=$2; shift 2 ;;
    --rom) ROM=--rom; shift ;;
    *) OUT=$1; shift ;;
  esac
done
[ -n "$CLI" ] || CLI=$(ls -t "$ROOT"/build/claude-ios/*/cli.js "$MAIN"/build/claude-ios/*/cli.js 2>/dev/null | head -1)
[ -f "$CLI" ] || { echo "no cli.js: sh tools/ios/prepare-claude-ios.sh, or --cli" >&2; exit 1; }
VERSION=$(head -c 200 "$CLI" | sed -n 's/.*version=\([^ ]*\).*/\1/p' | head -1)
[ -n "$HOT" ] || HOT=$ROOT/tools/baremetal/claude/hot-$VERSION.txt
[ -f "${HOT%%,*}" ] || { echo "no hot list $HOT (trace-hot.sh makes one)" >&2; exit 1; }
OUT=${OUT:-$ROOT/build/claude-qjs/split}
QJS=$ROOT/build/claude-qjs/claude-qjs
[ -x "$QJS" ] || sh "$ROOT/tools/baremetal/claude/build-mac.sh" >/dev/null
mkdir -p "$OUT"
NODE="node --max-old-space-size=8192"
$NODE "$ROOT/tools/ios/flatten-claude-bundle.mjs" --post --no-hoist --split "$HOT" "$CLI" "$OUT/cli.js"
$NODE "$ROOT/tools/baremetal/claude/split-bundle.mjs" "$OUT/cli.js" "$OUT/cli.chunks"
$NODE "$ROOT/tools/baremetal/claude/split-bundle.mjs" "$OUT/cli.cold.js" "$OUT/cli.cold.chunks"
"$QJS" --compile "$OUT/cli.chunks" "$OUT/cli.qbc" --strip "$STRIP" $ROM 2>&1 | tail -1
"$QJS" --compile "$OUT/cli.cold.chunks" "$OUT/cli.cold.qbc" --strip "$STRIP" 2>&1 | tail -1
# cli.cold.js stays: the fallback when cli.cold.qbc is missing (bootstrap.js evals it)
rm -f "$OUT/cli.js" "$OUT/cli.chunks" "$OUT/cli.cold.chunks"
ls -l "$OUT/cli.qbc" "$OUT/cli.cold.qbc" "$OUT/cli.bunfs.json"
