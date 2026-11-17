#!/bin/bash
# test-gps-ir.sh -- check engine/wine/gps/gps_ir_glsl.c against upstream
# wine-assembly's shader translator (compileNativeIR + the GPU stream v2 WebGL
# executor's program wrapper).
#
#   bash tools/wine/test-gps-ir.sh [--capture] [--fuzz N] [--mutate N]
#
# 1. (--capture, slow) run upstream's unit tests and GPS demo apps under
#    tools/wine/gps-ir-capture.cjs, collecting every linked program
#    (build/gps-ir-cap/{unit,glide,d3dim,gl}.jsonl) and every raw IR blob
#    (raw-tests.jsonl, raw-d3d9.jsonl). Without it, the existing captures
#    are reused.
# 2. tools/wine/gps-ir-cases.cjs turns captures + fuzzed/mutated IR into
#    cases, with upstream's own GLSL for each (ported to 330 core).
# 3. gps-ir-test (tools/wine/gps-ir-test.c, offscreen CGL) generates ours,
#    checks reject parity, compiles both, compares pixels + depth and
#    transform-feedback vertex outputs.
# 4. tools/wine/gps-ir-es.cjs compiles our GLSL ES 3.00 output with WebGL2
#    (headless Chrome via upstream's puppeteer).
#
# Upstream is read only: it is cloned to build/wa-src-ir, and the clone gets
# symlinks to the checkout's untracked node_modules/binaries/build.
# Output: build/gps-ir-test/{cases,es,run.txt,es.txt}.
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WA=${WA:-$ROOT/../wine-assembly}
SRC=$ROOT/build/wa-src-ir
CAP=$ROOT/build/gps-ir-cap
OUT=$ROOT/build/gps-ir-test
PRE=$ROOT/tools/wine/gps-ir-capture.cjs
CAPTURE=0 FUZZ=150 MUTATE=150
while [ $# -gt 0 ]; do
  case $1 in
    --capture) CAPTURE=1 ;;
    --fuzz) FUZZ=$2; shift ;;
    --mutate) MUTATE=$2; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done

# symlink every entry of $1 missing in $2, recursing into dirs present in both
merge_links() {
  local s="$1" d="$2" e b
  for e in "$s"/* "$s"/.[!.]*; do
    [ -e "$e" ] || continue
    b=$(basename "$e")
    [ "$b" = .git ] && continue
    if [ -e "$d/$b" ] || [ -L "$d/$b" ]; then
      if [ -d "$e" ] && [ -d "$d/$b" ] && [ ! -L "$d/$b" ]; then merge_links "$e" "$d/$b"; fi
    else
      ln -s "$e" "$d/$b"
    fi
  done
}

if [ ! -d "$SRC/.git" ]; then
  git clone -q "$WA" "$SRC" || exit 1
  merge_links "$WA" "$SRC"
fi
mkdir -p "$CAP" "$OUT"

if [ $CAPTURE = 1 ]; then
  rm -f "${CAP:?}"/*.jsonl
  prog() { # tag app maxbatches flags...
    local tag=$1 app=$2 mb=$3; shift 3
    (cd "$SRC" && GPS_IR_CAPTURE=$CAP/$tag.jsonl GPS_IR_TAG=$tag:$app NODE_OPTIONS="--require $PRE" \
      timeout 300 node test/run.js --app=$app --no-build --quiet-api --headless-gl --max-seconds=250 --max-batches=$mb --no-close "$@" \
      > "$CAP/$tag-$app.log" 2>&1)
    echo "capture $tag $app exit=$?"
  }
  for t in test-gpu-stream-webgl test-gpu-stream-vs test-gpu-stream-webgl-border-linear test-gpu-stream-webgl-subpixel test-glide-gps-webgl-chroma; do
    (cd "$SRC" && GPS_IR_CAPTURE=$CAP/unit.jsonl GPS_IR_TAG=$t NODE_OPTIONS="--require $PRE" timeout 300 node test/$t.js > "$CAP/$t.log" 2>&1)
    echo "capture $t exit=$?"
  done
  prog glide nfs2se_glide_demo 1200 --glide-renderer=webgl
  prog glide hitman_glide_demo 1200 --glide-renderer=webgl
  for a in dx_tunnel dx_flip3dtl dx_boids dx_twist forsaken_demo tomb_raider_2_demo; do prog d3dim $a 8000 --d3dim-gpu; done
  prog d3dim giants_demo 8000 --d3dim-gpu --input=700:click:320:240,720:click:320:240
  for a in quake2_demo quake3_demo hexen2_demo heretic2_demo; do prog gl $a 650 --gl-renderer=software --batch-size=20000; done
  # D3D8/D3D9 shader IR: the shader tests' canonical/native IR (the D3D9 GPS
  # demo apps draw nothing headless)
  for t in test-d3d9-shader-canon test-d3d-shader-ir test-d3d-shader-ir-view test-d3d9-ps14-stage-linkage \
      test-d3d9-shared-positiont-ir test-d3d-vs20-glsl test-d3d-vs20-ir test-d3d-vs20-arithmetic-ir test-d3d-vs20-vector-ir \
      test-d3d-vs20-matrix-ir test-d3d-vs20-address-ir test-d3d-vs20-parity test-d3d-vs20-pow-ir test-d3d-vs20-sgn-ir \
      test-d3d-vs20-sincos-ir test-d3d-vs11-split-position test-d3d-legacy-vertex-matrix test-d3d9-software-backend \
      test-d3d9-typed-gpu test-gpu-stream-vs test-gpu-stream-webgl test-glide-gps-webgl-chroma test-d3d9-gps-vs \
      test-d3d9-gps-frame test-d3d8-pixel-shader test-d3d8-vertex-shader test-d3d8-cube-texture test-d3d-shader-vm; do
    (cd "$SRC" && GPS_IR_RAW=$CAP/raw-tests.jsonl GPS_IR_TAG=rawtest:$t NODE_OPTIONS="--require $PRE" timeout 300 node test/$t.js \
      > "$CAP/raw-$t.log" 2>&1)
    echo "raw $t exit=$?"
  done
fi

CAPS=()
for f in unit glide d3dim gl raw-tests raw-d3d9; do [ -s "$CAP/$f.jsonl" ] && CAPS+=("$CAP/$f.jsonl"); done
rm -rf "${OUT:?}/cases" "${OUT:?}/es"
mkdir -p "$OUT/cases" "$OUT/es"
node "$ROOT/tools/wine/gps-ir-cases.cjs" --upstream "$SRC" --out "$OUT/cases" --fuzz "$FUZZ" --mutate "$MUTATE" "${CAPS[@]}" \
  > "$OUT/cases.txt" 2>&1 || { cat "$OUT/cases.txt"; exit 1; }
clang -std=c99 -O1 -Wall -Wextra -o "$OUT/gps-ir-test" "$ROOT/tools/wine/gps-ir-test.c" "$ROOT/engine/wine/gps/gps_ir_glsl.c" \
  -framework OpenGL || exit 1
"$OUT/gps-ir-test" "$OUT/cases" --es-out "$OUT/es" > "$OUT/run.txt" 2>&1
RC=$?
sed -n '/^group/,$p' "$OUT/run.txt"
node "$ROOT/tools/wine/gps-ir-es.cjs" --upstream "$WA" "$OUT/es" > "$OUT/es.txt" 2>&1
RC_ES=$?
tail -1 "$OUT/es.txt"
[ $RC = 0 ] && [ $RC_ES = 0 ]
