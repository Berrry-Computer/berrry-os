#!/bin/sh
# Scripted event test for app.wine@full on the Mac host runner built with the
# guest (BERRRY_WINE=1 tools/kindle/build-berrry-js-runner.sh host). Runs
# dev/winetest@full, which plays taps, drags, holds and keys through the app
# against Notepad, Minesweeper, Solitaire, SkiFree, then launches and closes
# every staged program, then opens every catalog program
# (tools/wine/fetch-apps.js caches them into the data root first).
#
#   tools/wine/test-events.sh [WxH] [scenarios]
#   tools/wine/test-events.sh 1640x2360 notepad,close
#
# Data root: build/wine/data (as render-wine.sh). Exit 1 on any FAIL.
# WINE_PARAMS='"shotDir":"dir"' adds winetest params (JSON members);
# WINE_TAG=-x names this run's log/png apart (two runs at once).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
GEOM="${1:-1640x2360}"
RUN="${2:-all}"
W="${GEOM%x*}"
H="${GEOM#*x}"
OUT="$ROOT/build/wine/review"
mkdir -p "$OUT/state"
NAME="winetest-$GEOM${WINE_TAG:-}"
LOG="$OUT/$NAME.log"
rm -f "$OUT/state/$NAME.json" "$OUT/state/$NAME.routes.json"
# MIDI: env.midi.load takes a host path, so the SoundFont in the data root
# is handed over as one (when tools/wine/fetch-apps.js or the app fetched it).
DATA="${WINE_DATA:-$ROOT/build/wine/data}"
SF=""
[ -f "$DATA/wine/midi/GeneralUser-GS.sf2" ] && SF=",\"soundfont\":\"$DATA/wine/midi/GeneralUser-GS.sf2\""
# The JS heap of the iOS and Android hosts (the runner's default is 16 MB,
# less than one catalog program's data files).
BERRRY_JS_MEMORY_MB="${BERRRY_JS_MEMORY_MB:-256}" \
"${WINE_RUNNER:-$ROOT/tools/kindle/artifacts/berrry-js-runner-host-wine}" \
  --stdlib "$ROOT/vibe/android/eink/minimal_phone/lib/_stdlib.js" \
  --module-root "$ROOT/vibe/android/eink/minimal_phone" \
  --font "$ROOT/testbed/fonts/Inter-Regular.ttf" \
  --w "$W" --h "$H" --color \
  --data-root "$DATA" \
  --out-png "$OUT/$NAME.png" \
  --state "$OUT/state/$NAME.json" --no-restore \
  --params "{\"run\":\"$RUN\",\"sync\":\"1\"$SF${WINE_PARAMS:+,$WINE_PARAMS}}" \
  "$ROOT/vibe/android/eink/minimal_phone/dev/winetest@full/index.js" > "$LOG" 2>&1 || {
    tail -n 30 "$LOG" >&2; exit 1; }
grep -E '^\[winetest\]|JS exception' "$LOG" || true
echo "log=$LOG png=$OUT/$NAME.png"
# Catalog drift (lib/_wine_catalog.js vs the pinned site and the web repo's
# lib/apps.js): a warning, never a failure. Resync: docs/berrry-wine.md.
if command -v node >/dev/null 2>&1 && ! CHK="$(node "$ROOT/tools/wine/gen-catalog.js" --check 2>&1)"; then
  echo "WARNING: wine catalog drift (node tools/wine/gen-catalog.js --check):"
  printf '%s\n' "$CHK" | sed 's/^/  /'
fi
! grep -qE '^\[winetest\] FAIL|JS exception' "$LOG"
