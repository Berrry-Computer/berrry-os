#!/bin/sh
# GPU stream v2 executor (engine/wine/gps/) against upstream captures:
#
#   tools/wine/test-gps.sh [DUMP.gpsd ...]     default: build/gps-dumps/*.gpsd
#
# 1. null executor: tools/wine/gps-replay.c's stats must equal upstream's
#    NullExecutor (`node tools/gpu-stream.js stats FILE --json` in a
#    wine-assembly checkout, WA_SRC, default build/wa-src): records, per-op
#    counts, draws, vertices, presents and the FNV-1a hash.
# 2. GL executor (macOS: an offscreen CGL 3.3 core context,
#    hosts/kindle/gl_worker_cgl.c): the same dump replays with no error, and
#    when DUMP-ref.png exists (upstream's --png of the same run) the last
#    PRESENT (or, for a D3DIM program, the last READBACK, cropped from the
#    ref at its rect) is within RMSE_MAX (default 0.02) of it.
# 3. software executor (engine/wine/gps/gps_soft.c): the dump replays with
#    no error, and its last picture is within SOFT_RMSE_MAX (default 0.08)
#    of the GL replay's (bilinear and mip choice differ; a wrong combiner,
#    blend or depth test is far above that). Skipped ops are logged.
#
# A dump of a local run: BERRRY_GPS_DUMP=FILE.gpsd on any host with the
# executor (gps_service.c), e.g. the Mac runner under tools/wine/test-events.sh.
#
# Dumps come from upstream's CLI (read-only checkout, never modified):
#   node test/run.js --app=nfs3_glide_demo --no-build --glide-renderer=webgl \
#     --headless-gl --gpu-stream-dump=nfs3.gpsd --png=nfs3-ref.png ...
# (docs/berrry-wine.md "GL / D3D path" has the recipe).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
WA="${WA_SRC:-$ROOT/build/wa-src}"
OUT="$ROOT/build/gps-test"
RMSE_MAX="${RMSE_MAX:-0.02}"
SOFT_RMSE_MAX="${SOFT_RMSE_MAX:-0.08}"
mkdir -p "$OUT/png"
GPS="$ROOT/engine/wine/gps"
cc -std=c11 -O2 -Wall -I"$GPS" "$ROOT/tools/wine/gps-replay.c" "$GPS/gps_exec.c" -o "$OUT/gps-replay"
cc -std=c11 -O2 -Wall -DGPS_REPLAY_SOFT -I"$GPS" "$ROOT/tools/wine/gps-replay.c" "$GPS/gps_exec.c" "$GPS/gps_soft.c" \
  "$GPS/gps_ir_glsl.c" -lm -o "$OUT/gps-replay-soft"
mkdir -p "$OUT/soft"
HAVE_GL=0
if [ "$(uname -s)" = Darwin ]; then
  cc -std=c11 -O2 -Wall -Wno-deprecated-declarations -DGPS_REPLAY_GL -I"$GPS" "$ROOT/tools/wine/gps-replay.c" \
    "$GPS/gps_exec.c" "$GPS/gps_gles.c" "$GPS/gps_ir_glsl.c" "$GPS/gps_soft.c" "$ROOT/hosts/kindle/gl_worker_cgl.c" \
    -framework OpenGL -o "$OUT/gps-replay-gl" 2>"$OUT/cc-gl.log" && HAVE_GL=1
fi
[ $# -gt 0 ] || set -- "$ROOT"/build/gps-dumps/*.gpsd
fail=0
for d in "$@"; do
  case "$d" in /*) ;; *) d="$PWD/$d" ;; esac   # step 1 runs node from $WA
  base="$(basename "$d" .gpsd)"
  # 1. null
  "$OUT/gps-replay" "$d" > "$OUT/$base.c.json" || true
  if [ -d "$WA" ] && command -v node >/dev/null 2>&1; then
    (cd "$WA" && node tools/gpu-stream.js stats "$d" --json) > "$OUT/$base.js.json" 2>/dev/null || true
    if node -e '
      const fs = require("fs"), [c, j] = process.argv.slice(1).map(f => JSON.parse(fs.readFileSync(f, "utf8")));
      const js = j.stats || j;
      const keys = ["records", "draws", "vertices", "presents"];
      const bad = keys.filter(k => js[k] !== undefined && js[k] !== c[k]);
      const jh = typeof js.hash === "string" ? js.hash : (js.hash >>> 0).toString(16).padStart(8, "0");
      if (js.hash !== undefined && jh !== c.hash) bad.push("hash " + c.hash + " vs " + jh);
      for (const [op, n] of Object.entries(js.counts || {})) if ((c.counts[op] || 0) !== n) bad.push(op + " " + (c.counts[op] || 0) + " vs " + n);
      if (!c.ok) bad.push("C replay failed: " + c.error);
      if (bad.length) { console.log(bad.join(", ")); process.exit(1); }
      console.log(c.records + " records, " + c.draws + " draws, hash " + c.hash);
    ' "$OUT/$base.c.json" "$OUT/$base.js.json" > "$OUT/$base.cmp" 2>&1; then
      echo "PASS null.$base $(cat "$OUT/$base.cmp")"
    else
      echo "FAIL null.$base $(cat "$OUT/$base.cmp")"; fail=1
    fi
  else
    echo "SKIP null.$base (no wine-assembly checkout at $WA)"
  fi
  # 3. software (before GL: its picture is compared with GL's below)
  if "$OUT/gps-replay-soft" --soft --png-dir "$OUT/soft" "$d" > "$OUT/$base.soft.json" 2> "$OUT/$base.soft.log" &&
     grep -q '"ok":true' "$OUT/$base.soft.json"; then
    echo "PASS soft.$base replayed, $(grep '^soft:' "$OUT/$base.soft.log" | tail -1)"
  else
    echo "FAIL soft.$base $(grep -o '"error":"[^"]*"' "$OUT/$base.soft.json" || tail -1 "$OUT/$base.soft.log")"; fail=1
  fi
  # 2. GL
  [ $HAVE_GL = 1 ] || { echo "SKIP gl.$base (no GL replay build: $OUT/cc-gl.log)"; continue; }
  if ! "$OUT/gps-replay-gl" --gl --png-dir "$OUT/png" "$d" > "$OUT/$base.gl.json" 2> "$OUT/$base.gl.log" ||
     ! grep -q '"ok":true' "$OUT/$base.gl.json"; then
    echo "FAIL gl.$base $(grep -o '"error":"[^"]*"' "$OUT/$base.gl.json" || tail -1 "$OUT/$base.gl.log")"; fail=1; continue
  fi
  if [ -f "$OUT/soft/$base.png" ] && [ -f "$OUT/png/$base.png" ] && command -v magick >/dev/null 2>&1; then
    r="$(magick compare -metric RMSE "$OUT/soft/$base.png" "$OUT/png/$base.png" null: 2>&1 | sed -n 's/.*(\([0-9.e-]*\)).*/\1/p')"
    if awk -v r="$r" -v m="$SOFT_RMSE_MAX" 'BEGIN { exit !(r + 0 <= m + 0) }'; then
      echo "PASS soft-vs-gl.$base RMSE $r ($OUT/soft/$base.png)"
    else
      echo "FAIL soft-vs-gl.$base RMSE $r > $SOFT_RMSE_MAX ($OUT/soft/$base.png vs $OUT/png/$base.png)"; fail=1
    fi
  fi
  ref="$(dirname "$d")/$base-ref.png"
  if [ ! -f "$ref" ] || [ ! -f "$OUT/png/$base.png" ] || ! command -v magick >/dev/null 2>&1; then
    echo "PASS gl.$base replayed (no picture check)"; continue
  fi
  # "wrote ... (WxH at X,Y, ...)": a READBACK rect is cropped from the ref.
  geo="$(sed -n 's/.*(\([0-9]*\)x\([0-9]*\) at \([0-9-]*\),\([0-9-]*\),.*/\1x\2+\3+\4/p' "$OUT/$base.gl.log" | tail -1)"
  cmpref="$ref"
  if [ -n "$geo" ] && [ "$(magick identify -format '%wx%h' "$OUT/png/$base.png")" != "$(magick identify -format '%wx%h' "$ref")" ]; then
    magick "$ref" -crop "$geo" +repage "$OUT/png/$base-ref-crop.png"; cmpref="$OUT/png/$base-ref-crop.png"
  fi
  r="$(magick compare -metric RMSE "$OUT/png/$base.png" "$cmpref" null: 2>&1 | sed -n 's/.*(\([0-9.e-]*\)).*/\1/p')"
  if awk -v r="$r" -v m="$RMSE_MAX" 'BEGIN { exit !(r + 0 <= m + 0) }'; then
    echo "PASS gl.$base RMSE $r vs upstream WebGL ($OUT/png/$base.png)"
  else
    echo "FAIL gl.$base RMSE $r > $RMSE_MAX vs $cmpref ($OUT/png/$base.png)"; fail=1
  fi
done
exit $fail
