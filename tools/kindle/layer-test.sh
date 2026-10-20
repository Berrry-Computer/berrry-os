#!/bin/sh
# Asserts env.layers on the QuickJS engine (architecture step 5), through the
# host runner and the dev/layertest@full fixture:
#
#   api        env.layers exists, capabilities.layers is set, stats() reports
#              count, cadence ("ink" on this host) and damage
#   pixels     the retained cards and the painted texture are on screen
#   hits       a tap on a card resolves through the layer hit test, a tap on
#              empty space does not
#   damage     stepping the scene with taps lands on exactly the pixels a
#              fresh render at that step draws, with damage tracking on and
#              off; VSYNC settles where INK lands; frames C composes alone
#              (an animation) refresh only the damage rect and end on the
#              full-redraw frame; INK lands a move in one frame
#
# The C side of the same contract (random-op fuzz, cadence, swipe) is
# scripts/test-layer-model.sh; this checks the QuickJS binding and frame loop.
set -eu
cd "$(dirname "$0")/../.."
R=tools/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
W=dev/layertest@full/index.js
T="${BERRRY_LAYER_TEST_DIR:-${TMPDIR:-/tmp}/berrry-layer-test}"
mkdir -p "$T"
rc=0

# Env overrides go in a subshell: POSIX sh keeps "VAR=x fn" assignments after
# the function returns.
run() {  # run <name> <seed-json|-> <args...>
  name=$1; seed=$2; shift 2
  rm -f "$T/$name.json" "$T/$name.pgm"
  [ "$seed" = "-" ] || printf '%s' "$seed" > "$T/$name.json"
  "$R" --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
    --font testbed/fonts/default.ttf --w "${LW:-600}" --h "${LH:-800}" \
    --state "$T/$name.json" --no-restore --no-hot-reload \
    --out-pgm "$T/$name.pgm" "$@" "$JS/$W" > "$T/$name.log" 2>&1
}

check() {  # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf 'ok    %-50s %s\n' "$1" "$3"
  else
    printf 'FAIL  %-50s got=%s want=%s\n' "$1" "$3" "$2"
    rc=1
  fi
}

field() {  # field <name> <python expr over s>
  python3 -c 'import json,sys
s=json.load(open(sys.argv[1]))
print(eval(sys.argv[2]))' "$T/$1.json" "$2"
}

pixel() {  # pixel <name> <x> <y>: gray value from the P5 pgm
  python3 -c 'import sys
d=open(sys.argv[1],"rb").read()
parts=d.split(b"\n",3)
w,h=map(int,parts[1].split())
print(parts[3][int(sys.argv[3])*w+int(sys.argv[2])])' "$T/$1.pgm" "$2" "$3"
}

same() {  # same <a> <b>
  if cmp -s "$T/$1.pgm" "$T/$2.pgm"; then echo same; else echo differ; fi
}

# -- api ------------------------------------------------------------------------
run cold -
check "caps.layers"                       "True"  "$(field cold "s['stats']['caps']")"
check "stats.count"                       "3"     "$(field cold "s['stats']['count']")"
check "stats.cadence (Kindle host)"       "ink"   "$(field cold "s['stats']['cadence']")"
check "stats.compositor"                  "cpu"   "$(field cold "s['stats']['compositor']")"
run vs -
(export BERRRY_LAYER_CADENCE=vsync ; run vsync -)
check "BERRRY_LAYER_CADENCE=vsync"        "vsync" "$(field vsync "s['stats']['cadence']")"

# -- pixels: card A (red), card B (blue), painted texture (green + yellow) ------
check "card A on screen"                  "dark"  "$([ "$(pixel cold 60 260)" -lt 200 ] && echo dark || echo light)"
check "card B on screen"                  "dark"  "$([ "$(pixel cold 250 260)" -lt 200 ] && echo dark || echo light)"
check "painted texture on screen"         "dark"  "$([ "$(pixel cold 420 230)" -lt 200 ] && echo dark || echo light)"
check "empty space stays white"           "255"   "$(pixel cold 300 650)"

# -- hits: the layer hit test routes a tap ----------------------------------------
run tapa - --tap 114,260
check "tap card A -> its hit id"          "lt_card_0" "$(field tapa "s['lastHit']")"
run tapp - --tap 486,260
check "tap painted layer -> its hit id"   "lt_card_2" "$(field tapp "s['lastHit']")"
run tapnone - --tap 300,650
check "tap empty space -> no layer hit"   "0"     "$(field tapnone "s['taps']")"

# -- damage-limited composites == full redraw -----------------------------------
run fresh3 '{"step":3}'
run step3 - --hit-seq lt_step,lt_step,lt_step
check "3 taps stepped"                    "3"     "$(field step3 "s['step']")"
check "stepped frame == fresh frame (INK)" "same" "$(same step3 fresh3)"
(export BERRRY_LAYER_DAMAGE=0 ; run step3nd - --hit-seq lt_step,lt_step,lt_step)
check "damage off == damage on"           "same"  "$(same step3nd step3)"
run fresh5 '{"step":5}'
run step5 - --hit-seq lt_step,lt_step,lt_step,lt_step,lt_step
check "5 taps == fresh step 5"            "same"  "$(same step5 fresh5)"
(export BERRRY_LAYER_CADENCE=vsync ; run vfresh3 '{"step":3}' --settle-ms 700)
(export BERRRY_LAYER_CADENCE=vsync ; run vstep3 '{"step":2}' --hit lt_step)
# VSYNC animates the step: the frame right after the tap is still in flight.
check "VSYNC: a step animates"            "True"  "$(field vstep3 "s['stats']['animating']")"
check "VSYNC: in-flight frame != settled" "differ" "$(same vstep3 vfresh3)"
check "VSYNC fresh == INK fresh"          "same"  "$(same vfresh3 fresh3)"

# -- frames C composes alone: partial refresh regions, == full redraw ----------
# state.from=2 creates the cards at step 2 and animates them to step 3 with no
# further JS. refresh_regions lines are the panel updates (the dirty diff the
# damage rect narrows); the last JS render after the settle must find nothing
# left to refresh, i.e. the damage-limited C frames drew the full-redraw frame.
regions() {  # regions <name>: the pct= of each refresh_regions line
  sed -n 's/^refresh_regions n=[0-9]* pct=\([0-9]*\).*/\1/p' "$T/$1.log" | tr '\n' ' '
}
(export BERRRY_KINDLE_REPORT_DIRTY=1 BERRRY_LAYER_CADENCE=vsync
 run vanim '{"step":3,"from":2}' --settle-ms 800)
vr=$(regions vanim)
check "VSYNC: C frames refresh only the damage" "True" \
  "$(python3 -c 'import sys; v=[int(x) for x in sys.argv[1].split()]; print(len(v)>2 and v[0]==100 and all(0<x<50 for x in v[1:]))' "$vr")"
check "VSYNC: settled C frames == full redraw" "same" "$(same vanim fresh3)"
check "VSYNC: final JS frame finds no diff"   "0" \
  "$(sed -n '/^settled_ms=/,$p' "$T/vanim.log" | grep -c '^refresh_regions' || true)"
(export BERRRY_KINDLE_REPORT_DIRTY=1; run ianim '{"step":3,"from":2}' --settle-ms 400)
check "INK: the move lands in the first frame" "100" "$(regions ianim | tr -d ' ')"
check "INK: landed frame == full redraw"      "same" "$(same ianim fresh3)"

# -- geometry: Kindle panel size -------------------------------------------------
(export LW=1236 LH=1648 ; run big -)
check "1236x1648: three layers"           "3"     "$(field big "s['stats']['count']")"

[ "$rc" -eq 0 ] && echo "layer-test: all passed" || echo "layer-test: FAILED"
exit "$rc"
