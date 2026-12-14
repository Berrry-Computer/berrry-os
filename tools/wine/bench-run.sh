#!/bin/sh
# One fixed-work benchmark run (lib/_wine.js benchRun) of a catalog program,
# on the native host runner (wasm2c) or on V8 (tools/wine/node-host.js).
# Prints the "[wine] bench result {...}" line; the whole log goes to LOG.
#
#   tools/wine/bench-run.sh native RUNNER APP SPEC INPUT ARGS DATA LOG
#   tools/wine/bench-run.sh v8 WASM APP SPEC INPUT ARGS DATA LOG WA_LIB
#
# SPEC = BATCH:TICKMS:FROM:TO[:bc], INPUT = AT:VK:DOWN,... ('' for none).
# Native runs thread 0 inline (WINE_T0_THREAD=0, so benchRun drives it) and
# the C null GPU stream executor (BERRRY_GPS=null); V8 gets wine-assembly's
# JS null executor with the same caps (--gps-null WA_LIB). The program's
# saved files (wine/apps/APP/saved) are cleared first: Quake writes its
# config, and a run must not start from the previous run's.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
KIND="$1"; BIN="$2"; APP="$3"; SPEC="$4"; INPUT="$5"; ARGS="$6"; DATA="$7"; LOG="$8"
# (the native runner writes them under the module root's data/, V8 under DATA)
rm -rf "$DATA/wine/apps/$APP/saved" "$ROOT/os/data/wine/apps/$APP/saved"
if [ "$KIND" = native ]; then
  M="$ROOT/os"
  WINE_T0_THREAD=0 BERRRY_GPS=null BERRRY_JS_MEMORY_MB=256 "$BIN" \
    --stdlib "$M/lib/_stdlib.js" --module-root "$M" \
    --font "$ROOT/testbed/fonts/DroidSans.ttf" --w 640 --h 480 --color \
    --data-root "$DATA" --out-png "$LOG.png" --state "$LOG.state.json" --no-restore \
    --params "{\"app\":\"$APP\",\"bench\":\"$SPEC\",\"benchInput\":\"$INPUT\",\"args\":\"$ARGS\"}" \
    "$M/apps/tools/wine@full/index.js" > "$LOG" 2>&1 || true
  # the last frame's hash, as a second identical-workload check
  [ -f "$LOG.png" ] && { sha256sum "$LOG.png" 2>/dev/null || shasum -a 256 "$LOG.png"; } | cut -d" " -f1 > "$LOG.png.sha256"
  rm -f "$LOG.png" "$LOG.state.json"
else
  node "$ROOT/tools/wine/node-host.js" --wasm "$BIN" --app "$APP" --data "$DATA" \
    --args "$ARGS" --bench "$SPEC" --bench-input "$INPUT" --gps-null "$9" > "$LOG" 2>&1 || true
fi
grep -o '\[wine\] bench result .*' "$LOG" || { tail -n 20 "$LOG" >&2; exit 1; }
