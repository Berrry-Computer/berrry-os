#!/bin/sh
# Render app.wine@full running one .exe on the Mac host runner built with the
# guest (BERRRY_WINE=1 tools/kindle/build-berrry-js-runner.sh host).
#
#   tools/wine/render-wine.sh SKI32.EXE [bootMs] [WxH] [runner flags...]
#   tools/wine/render-wine.sh WINMINE.EXE 2000 600x800 --tap 132,410 --after-ms 600
#
# Data root: build/wine/data (vibe/data stand-in): wine/<exe> + wine/fonts/*.fon.
# WINE_PARAMS='"importStats":"1"' adds app params (JSON members).
# Writes build/wine/review/<exe>-<WxH>.png (+ .log).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
EXE="$1"
BOOT="${2:-2500}"
GEOM="${3:-600x800}"
[ $# -ge 3 ] && shift 3 || shift $#
TAG="${WINE_TAG:-}"
W="${GEOM%x*}"
H="${GEOM#*x}"
OUT="$ROOT/build/wine/review"
mkdir -p "$OUT/state"
NAME="$EXE-$GEOM$TAG"
rm -f "$OUT/state/$NAME.routes.json" "$OUT/state/$NAME.json"
# Android's and iOS's JS heap (the runner's own default is 16 MB, which a
# program decoding sound outgrows: Half-Life ran out at its first waveOut).
BERRRY_JS_MEMORY_MB="${BERRRY_JS_MEMORY_MB:-256}" \
"${WINE_RUNNER:-$ROOT/tools/kindle/artifacts/berrry-js-runner-host-wine}" \
  --stdlib "$ROOT/vibe/android/eink/minimal_phone/lib/_stdlib.js" \
  --module-root "$ROOT/vibe/android/eink/minimal_phone" \
  --font "$ROOT/testbed/fonts/Inter-Regular.ttf" \
  --w "$W" --h "$H" --color \
  --data-root "${WINE_DATA:-$ROOT/build/wine/data}" \
  --out-png "$OUT/$NAME.png" \
  --state "$OUT/state/$NAME.json" --no-restore \
  --params "{\"exe\":\"$EXE\",\"bootMs\":\"$BOOT\",\"stats\":\"1\"${WINE_PARAMS:+,$WINE_PARAMS}}" "$@" \
  "$ROOT/vibe/android/eink/minimal_phone/apps/tools/wine@full/index.js" > "$OUT/$NAME.log" 2>&1 || {
    tail -n 30 "$OUT/$NAME.log" >&2; exit 1; }
grep -E '^\[wine\]|render ok|JS exception|frame_timing' "$OUT/$NAME.log" | head -40
echo "png=$OUT/$NAME.png"
