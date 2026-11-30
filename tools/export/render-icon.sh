#!/bin/sh
set -eu
# render-icon.sh <spec> <size...> [--out DIR]   icon.js -> square PNGs
# render-icon.sh <spec> --icns <out.icns> [--iconset DIR]   macOS .icns
# render-icon.sh <spec> --web <outdir> [--name N]   favicons + PWA manifest icons
#
# The icon is drawn by the real engine (the Mac host runner) through
# env.renderIcon(spec, ...). The spec needs its "()" ("app.orrery@full()");
# a bare one is completed here. See tools/export/README.md.
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
[ $# -ge 2 ] || { echo "usage: $0 <spec> <size...> [--out DIR] | <spec> --icns out.icns | <spec> --web outdir" >&2; exit 2; }
SPEC="$1"; shift
case "$1" in
  --icns) shift; exec node "$HERE/icon.mjs" icns "$SPEC" "$@" ;;
  --web)  shift; exec node "$HERE/icon.mjs" web "$SPEC" "$@" ;;
  *)      exec node "$HERE/icon.mjs" png "$SPEC" "$@" ;;
esac
