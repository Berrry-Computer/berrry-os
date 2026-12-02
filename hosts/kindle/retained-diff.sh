#!/bin/sh
set -eu

# Pixel A/B for a widget port: render the widget as committed (HEAD) and as it
# is in the working tree, both against the working tree's lib/, at the three
# review geometries on both layer clocks, and print the differing pixel count
# of each pair. A port to layout() should come out 0 everywhere.
#
#   hosts/kindle/retained-diff.sh apps/system/appdrawer@full
#   STATE=s.json hosts/kindle/retained-diff.sh apps/time/alarm@full --hit-seq 'x,_page_next'
#   REF=HEAD~1 SIZES=600x800 CLOCKS=ink hosts/kindle/retained-diff.sh apps/media/music@full
#
# Each run gets its own directory (the runner writes route/state files next
# to --state) and --after-ms ${AFTER_MS:-600} so transitions have landed.
#
# The widget dir is relative to vibe/android/eink/minimal_phone. STATE seeds
# each run with a fresh copy of that state file; other args go to the runner
# (--hit-seq, --fakes, --data-root, --params, ...); PATCHJS appends a test
# override to both stdlibs (hosts/kindle/fixtures/fake-web.js fakes env.web
# for the browser); LIBFIX="_camera.js=hosts/kindle/fixtures/fake-camera.js"
# replaces lib modules on both sides (space-separated pairs). PNGs and the diff images
# land in OUT (default build/retained-diff/<name>).

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
JS="$ROOT/vibe/android/eink/minimal_phone"
RUNNER="${BERRRY_RUNNER:-$ROOT/hosts/kindle/artifacts/berrry-js-runner-host}"
[ $# -ge 1 ] || { echo "usage: $0 <widget dir> [runner flags...]" >&2; exit 2; }
DIR="${1%/}"; shift
[ -f "$JS/$DIR/index.js" ] || { echo "no $JS/$DIR/index.js" >&2; exit 2; }
NAME="$(printf '%s' "$DIR" | tr -c 'A-Za-z0-9._@+-' '_')"
OUT="${OUT:-$ROOT/build/retained-diff/$NAME}"
REF="${REF:-HEAD}"
export BERRRY_KINDLE_FONTS_DIR="${BERRRY_KINDLE_FONTS_DIR:-$ROOT/testbed/fonts}"
[ -x "$RUNNER" ] || "$ROOT/hosts/kindle/build-berrry-js-runner.sh" host >/dev/null

mkdir -p "$OUT"
# Both sides are the committed tree with today's lib/ (a port changes the
# app, not the stdlib it is compared on); the new side also gets the working
# tree's widget dir. PATCHJS (a JS file) is appended to both stdlibs for
# test-only overrides, e.g. hostSupports for capabilities --fakes leaves off.
for side in old new; do
  rm -rf "${OUT:?}/$side"
  mkdir -p "$OUT/$side"
  (cd "$ROOT" && git archive "$REF" vibe/android/eink/minimal_phone) | tar -x -C "$OUT/$side"
  T="$OUT/$side/vibe/android/eink/minimal_phone"
  rm -rf "${T:?}/lib"
  cp -R "$JS/lib" "$T/lib"
  if [ "$side" = new ]; then rm -rf "${T:?}/$DIR"; cp -R "$JS/$DIR" "$T/$DIR"; fi
  [ -z "${PATCHJS:-}" ] || cat "$PATCHJS" >> "$T/lib/_stdlib.js"
  for fix in ${LIBFIX:-}; do cp "$ROOT/${fix#*=}" "$T/lib/${fix%%=*}"; done
done
[ -f "$OUT/old/vibe/android/eink/minimal_phone/$DIR/index.js" ] || { echo "$DIR is not in $REF" >&2; exit 2; }

fail=0
for clock in ${CLOCKS:-ink vsync}; do
  for g in ${SIZES:-600x800 1084x2412 1236x1648}; do
    w="${g%x*}"; h="${g#*x}"
    for side in old new; do
      root="$OUT/$side/vibe/android/eink/minimal_phone"
      # A fresh directory per run: the runner keeps spec-named route/state
      # files next to --state, which would otherwise leak between runs.
      run="$OUT/run-$side-$clock-$g"
      rm -rf "${run:?}"
      mkdir -p "$run"
      st="$run/state.json"
      if [ -n "${STATE:-}" ]; then cp "$STATE" "$st"; else echo '{}' > "$st"; fi
      # --after-ms: keep composing after the input so transitions (the pager
      # arrows' fade on VSYNC) have landed when the frame is captured.
      BERRRY_LAYER_CADENCE="$clock" "$RUNNER" --stdlib "$root/lib/_stdlib.js" --module-root "$root" \
        --w "$w" --h "$h" --state "$st" --no-restore --after-ms "${AFTER_MS:-600}" \
        --out-png "$OUT/$side-$clock-$g.png" "$@" "$root/$DIR/index.js" \
        > "$OUT/$side-$clock-$g.log" 2>&1 || true
    done
    ex="$(grep -ciE 'exception|referenceerror|typeerror' "$OUT/new-$clock-$g.log" || true)"
    ae="$(magick compare -metric AE "$OUT/old-$clock-$g.png" "$OUT/new-$clock-$g.png" \
          "$OUT/diff-$clock-$g.png" 2>&1 | awk '{v=$1} /\(/ {v=$2; gsub(/[()]/,"",v)} END{print v}' || true)"
    # newer magick prints "<scaled> (<pixels>)"; keep the pixel count
    printf '%-6s %-10s diff_px=%-8s new_exceptions=%s\n' "$clock" "$g" "$ae" "$ex"
    [ "$ae" = 0 ] && [ "$ex" = 0 ] || fail=1
  done
done
echo "out: $OUT"
exit $fail
