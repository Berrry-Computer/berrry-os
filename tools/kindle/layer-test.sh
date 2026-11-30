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
#   pages      the shared pageList (mode "pages", no layers): a finger drag in
#              steps follows the finger on VSYNC (a refresh per frame, then a
#              settle) and turns the page in exactly one refresh after release
#              on INK; a short drag springs back to the same page
#   nav        env.navigate slides the new screen in on VSYNC (kernel navSlide),
#              lands in one refresh on INK
#   parent     a retained child hung under its host's group (env.render
#              {retained, parent}, dev/layerparent@full): its card rides the
#              group's matrix, is cut by the host's clip, and gets its taps
#
# The C side of the same contract (random-op fuzz, cadence, swipe) is
# scripts/test-layer-model.sh; this checks the QuickJS binding and frame loop.
set -eu
cd "$(dirname "$0")/../.."
R=${BERRRY_RUNNER:-tools/kindle/artifacts/berrry-js-runner-host}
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

field() {  # field <name> <JS expr over s>; booleans print as True/False
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
const v=eval(process.argv[2]);
console.log(v===true?"True":v===false?"False":v===null?"None":typeof v==="object"?JSON.stringify(v):String(v))' "$T/$1.json" "$2"
}

pixel() {  # pixel <name> <x> <y>: gray value from the P5 pgm
  node -e 'const d=require("fs").readFileSync(process.argv[1]);
// "P5\n<w> <h>\n<max>\n<raster>": the raster starts after the third newline
const n1=d.indexOf(10), n2=d.indexOf(10,n1+1), n3=d.indexOf(10,n2+1);
const w=parseInt(d.toString("latin1",n1+1,n2).trim().split(/\s+/)[0],10);
const p=d[n3+1+parseInt(process.argv[3],10)*w+parseInt(process.argv[2],10)];
if (p===undefined) process.exit(1); console.log(p)' "$T/$1.pgm" "$2" "$3"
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
  "$(node -e 'const v=process.argv[1].split(/\s+/).filter(Boolean).map(Number); console.log(v.length>2 && v[0]===100 && v.slice(1).every(x=>0<x && x<50) ? "True" : "False")' "$vr")"
check "VSYNC: settled C frames == full redraw" "same" "$(same vanim fresh3)"
check "VSYNC: final JS frame finds no diff"   "0" \
  "$(sed -n '/^settled_ms=/,$p' "$T/vanim.log" | grep -c '^refresh_regions' || true)"
(export BERRRY_KINDLE_REPORT_DIRTY=1; run ianim '{"step":3,"from":2}' --settle-ms 400)
check "INK: the move lands in the first frame" "100" "$(regions ianim | tr -d ' ')"
check "INK: landed frame == full redraw"      "same" "$(same ianim fresh3)"

# -- pages: live pageList drag (stdlib pageSwipeInput) ---------------------------
# 10 move samples 40ms apart, then the release. refresh_regions lines are the
# panel updates; count them while the finger is down and after it lifts.
P='{"mode":"pages"}'
phase() {  # phase <name> <down|up>: refreshes while dragging / after release
  if [ "$2" = down ]; then sed -n '/^drag_step=2 /,/^drag_release/p' "$T/$1.log"
  else sed -n '/^drag_release/,$p' "$T/$1.log"; fi | grep -c '^refresh_regions' || true
}
(export BERRRY_LAYER_CADENCE=vsync ; run pg0 - --params "$P")
check "pages: env.layers.cadence() (VSYNC)"   "vsync" "$(field pg0 "s['cadence']")"
check "pages: env.screen.eink (Kindle host)"  "True"  "$(field pg0 "s['eink']")"
run pg0i - --params "$P"
check "pages: env.layers.cadence() (INK)"     "ink"   "$(field pg0i "s['cadence']")"
(export BERRRY_KINDLE_REPORT_DIRTY=1 BERRRY_LAYER_CADENCE=vsync
 run pgv - --params "$P" --drag 500,300:150,300 --drag-steps 10 --step-ms 40 --after-ms 600)
check "VSYNC drag: page turned"               "1"     "$(field pgv "s['pg']")"
check "VSYNC drag: frames follow the finger"  "True"  "$([ "$(phase pgv down)" -ge 8 ] && echo True || echo False)"
check "VSYNC drag: release settles in frames" "True"  "$([ "$(phase pgv up)" -ge 3 ] && echo True || echo False)"
(export BERRRY_KINDLE_REPORT_DIRTY=1 BERRRY_INK_FRAME_MS=0
 run pgi - --params "$P" --drag 500,300:150,300 --drag-steps 10 --step-ms 40 --after-ms 600)
check "INK drag: page turned"                 "1"     "$(field pgi "s['pg']")"
check "INK drag: no frame while dragging"     "0"     "$(phase pgi down)"
check "INK drag: one refresh on release"      "1"     "$(phase pgi up)"
run pg1i '{"pg":1}' --params "$P"
(export BERRRY_LAYER_CADENCE=vsync ; run pg1v '{"pg":1}' --params "$P" --settle-ms 400)
check "INK drag: landed == fresh page 1"      "same"  "$(same pgi pg1i)"
check "VSYNC drag: settled == fresh page 1"   "same"  "$(same pgv pg1v)"
(export BERRRY_LAYER_CADENCE=vsync
 run pgc - --params "$P" --drag 500,300:460,300 --drag-steps 4 --step-ms 30 --after-ms 600)
check "VSYNC short drag: springs back"        "0"     "$(field pgc "s['pg']")"
check "VSYNC short drag: back on page 0"      "same"  "$(same pgc pg0)"

# -- nav slide: a push slides the new screen in on VSYNC, cuts on INK ----------
navr() { sed -n '/^navigate=/,$p' "$T/$1.log" | grep -c '^refresh_regions' || true; }
(export BERRRY_KINDLE_REPORT_DIRTY=1 BERRRY_LAYER_CADENCE=vsync
 run navv - --hit lt_push --after-ms 600)
check "VSYNC push: slides over frames"        "True"  "$([ "$(navr navv)" -ge 5 ] && echo True || echo False)"
check "VSYNC push: lands on the new screen"   "same"  "$(same navv pg0)"
(export BERRRY_KINDLE_REPORT_DIRTY=1 BERRRY_LAYER_CADENCE=vsync BERRRY_NAV_SLIDE=0
 run navc - --hit lt_push --after-ms 600)
check "BERRRY_NAV_SLIDE=0: a cut"             "1"     "$(navr navc)"
(export BERRRY_KINDLE_REPORT_DIRTY=1 BERRRY_INK_FRAME_MS=0
 run navi - --hit lt_push --after-ms 600)
check "INK push: one refresh"                 "1"     "$(navr navi)"
check "INK push: lands on the new screen"     "same"  "$(same navi pg0i)"

# -- freeTexture: free, reuse, a card still bound, 20K paint/free cycles -------
(W=../../../../tools/kindle/layer-freetexture.js ; run ft -)
check "freeTexture: advertised"                "True"  "$(field ft "s['r']['api']")"
check "freeTexture: bound, then freed"         "True"  "$(field ft "s['r']['bound'] && s['r']['free']")"
check "freeTexture: twice is refused"          "False" "$(field ft "s['r']['freeTwice']")"
check "freeTexture: dead id binds/uploads nothing" "False" "$(field ft "s['r']['useDead'] || s['r']['uploadDead']")"
check "freeTexture: slot reused, new id"       "True"  "$(field ft "s['r']['reuse']")"
check "freeTexture: 20K cycles, no cap"        "True"  "$(field ft "s['r']['cycles']")"
check "freeTexture: no ids or textures leak"   "0 0"   "$(field ft "s['r']['ids']+' '+s['r']['textures']")"
check "freeTexture: card still bound shows it" "0"     "$(pixel ft 100 100)"

# -- parent: a retained child under its host's moving group ---------------------
dark() { [ "$(pixel "$1" "$2" "$3")" -lt 128 ] && echo dark || echo light; }
(W=dev/layerparent@full/index.js ; run lp0 '{"off":0}' ; run lp60 '{"off":60}'
 run lp340 '{"off":340}' ; run lptap '{"off":60}' --tap 150,280)
check "parent: child card in the group's space"  "dark light" "$(dark lp0 150 200) $(dark lp0 150 280)"
check "parent: group matrix moves the child"     "light dark" "$(dark lp60 150 170) $(dark lp60 150 280)"
check "parent: host clip cuts the child"         "dark light" "$(dark lp340 150 495) $(dark lp340 150 520)"
check "parent: a tap on the moved card reaches it" "lp_kid"   "$(field lptap "s['lastHit']")"

# -- geometry: Kindle panel size -------------------------------------------------
(export LW=1236 LH=1648 ; run big -)
check "1236x1648: three layers"           "3"     "$(field big "s['stats']['count']")"

[ "$rc" -eq 0 ] && echo "layer-test: all passed" || echo "layer-test: FAILED"
exit "$rc"
