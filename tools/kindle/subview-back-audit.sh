#!/bin/sh
# A Back that closes a SUB-VIEW must claim, or it closes the sub-view AND pops
# the screen out from under it: one press, two effects, and the user lands two
# levels from where they aimed.
#
# back-double-pop-audit.sh catches the opposite error (a widget that pops AND
# lets the runtime pop). This one catches the silent half: `return true` where
# `return claimed()` was meant. A bare boolean means "repaint", never "handled",
# so the event stays unclaimed and the nav stack takes it. Every row below was a
# real defect, found by writing this:
#
#   terminal    the whole app could not claim ANYTHING: its onInput ran a
#               hand-rolled event loop that collapsed every result to a boolean
#               (`if (handleTerminalInput(...)) needsRender = true`), so the
#               info overlay, the menu, the soft keyboard and the setup step all
#               closed and popped the terminal with them
#   alarm       cancelling the add-alarm form left the app
#   paperciv    leaving the city/tech/help screen quit the game
#   chess       Escape to clear a half-typed move quit the game -- and worse,
#   battleship  handleBack() ran FIRST and returned true, so the buffer never
#               even saw the Escape it was supposed to consume
#
# Each row drives the widget the way a user would -- open the sub-view with a
# real tap or keystroke, then press Escape -- rather than seeding state. Seeding
# does not work here: init() runs first and fills in whatever a partial seed
# left out, so the sub-view comes back already closed and the test passes for
# the wrong reason.
set -eu
cd "$(dirname "$0")/../.."
R=tools/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
T="${BERRRY_SUBVIEW_DIR:-${TMPDIR:-/tmp}/berrry-subview}"
mkdir -p "$T"
rc=0

# check <label> <widget path> <hit-seq: open...;then Escape> <state expr on d>
check() {
  label=$1; wpath=$2; seq=$3; expr=$4
  rm -f "$T"/s.json "$T"/s.routes.json "$T"/s.children.json
  out=$("$R" "$JS/$wpath" --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
        --font testbed/fonts/default.ttf --w 600 --h 800 --settle-ms 600 \
        --state "$T/s.json" --hit-seq "$seq" --trace-input 2>&1 || true)
  if printf '%s' "$out" | grep -q 'JS exception'; then
    printf 'SKIP  %-30s (throws in host runner: needs JNI)\n' "$label"
    return
  fi
  pops=$(printf '%s' "$out" | grep -c 'back=1\|back_empty=1' || true)
  # The claim as the runtime saw it, from the LAST dispatch (the Escape).
  claim=$(printf '%s' "$out" | sed -n 's/.*input_trace target=nav_top .*handled=//p' | tail -1)
  closed=$(python3 -c '
import json,sys
try: d=json.load(open(sys.argv[1]))
except Exception: print("?"); raise SystemExit
try: print("1" if eval(sys.argv[2]) else "0")
except Exception: print("?")' "$T/s.json" "$expr")
  if [ "$pops" = 0 ] && [ "$closed" = 1 ] && [ "$claim" = 1 ]; then
    printf 'ok    %-30s closed=1 claimed=1 pops=0\n' "$label"
  else
    printf 'FAIL  %-30s closed=%s claimed=%s pops=%s (want 1/1/0)\n' \
      "$label" "$closed" "$claim" "$pops"
    rc=1
  fi
}

check "terminal: info overlay"  apps/system/terminal@full/index.js \
  'info_btn;kbd:escape'              'd.get("showInfo") == False'
check "alarm: add form"         apps/time/alarm@full/index.js \
  'add_alarm;kbd:escape'             'd.get("adding") == False'
check "paperciv: help screen"   apps/games/adventure/paperciv@full/index.js \
  'kbd:i;kbd:escape'                 'd.get("screen") == "map"'
check "chess: typed move"       apps/games/board/chess@full/index.js \
  'kbd:e;kbd:escape'                 'd.get("inputBuf") == ""'
check "battleship: coordinate"  apps/games/board/battleship@full/index.js \
  'auto_place;kbd:a;kbd:escape'      'd.get("coordInput") == ""'

# The control: with NO sub-view open, the same Escape must pop. Without this the
# rows above would also pass if a widget started claiming every Back.
rm -f "$T"/s.json "$T"/s.routes.json
plain=$("$R" "$JS/apps/games/board/chess@full/index.js" --stdlib "$JS/lib/_stdlib.js" \
        --module-root "$JS" --font testbed/fonts/default.ttf --w 600 --h 800 \
        --state "$T/s.json" --hit kbd:escape 2>&1 || true)
n=$(printf '%s' "$plain" | grep -c 'back=1\|back_empty=1' || true)
if [ "$n" = 1 ]; then
  printf 'ok    %-30s pops=1\n' "chess: plain Escape still pops"
else
  printf 'FAIL  %-30s pops=%s (want 1)\n' "chess: plain Escape still pops" "$n"
  rc=1
fi

[ "$rc" = 0 ] && echo "sub-view backs claim"
exit $rc
