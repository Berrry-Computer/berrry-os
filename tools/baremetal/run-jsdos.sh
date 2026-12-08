#!/bin/sh
# Boot the bare-metal disk image in js-dos (DOSBox-X compiled to WebAssembly,
# the npm `emulators` package) under Node: the build that would run in a
# browser tab, checked headless.
#
#   tools/baremetal/run-jsdos.sh [--no-build] [--time-limit SEC] [--mem MB] [--out PREFIX]
#
# Frames land in PREFIX-<sec>.png every 30 s and PREFIX.png at the end
# (default build/baremetal/jsdos). Measured on an M-series Mac with
# emulators 8.5.3: 800x600 mode at 9 s, the launcher by 61 s in one run and
# 211 s in another (the normal core; the wasm build has no dynamic core).
# No network card, no port E9 log, guest RAM 256 MB at most, and the guest
# clock is not the host's (it showed Jul 24 on Dec 6).
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT_DIR="$ROOT/build/baremetal"
EMU_VER=8.5.3
BUILD=1
LIMIT=300
MEM=256
OUT="$OUT_DIR/jsdos"
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD=0 ;;
    --time-limit) LIMIT="$2"; shift ;;
    --mem) MEM="$2"; shift ;;
    --out) OUT="$2"; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
[ "$BUILD" = 1 ] && sh "$ROOT/tools/baremetal/mk-image.sh"
EMU="$OUT_DIR/jsdos-emulators-$EMU_VER"
if [ ! -f "$EMU/package/dist/wdosbox-x.wasm" ]; then
  mkdir -p "$EMU"
  ( cd "$EMU" && npm pack "emulators@$EMU_VER" --silent >/dev/null && tar xzf "emulators-$EMU_VER.tgz" )
fi
exec node "$ROOT/tools/baremetal/jsdos-run.cjs" "$EMU/package/dist" "$OUT_DIR/disk.img" "$LIMIT" "$OUT" "$MEM"
