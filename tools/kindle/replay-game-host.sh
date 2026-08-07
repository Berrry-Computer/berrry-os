#!/bin/sh
set -eu

# Replay a scripted tap sequence against a widget and print the resulting state.
#
# Games resolve taps from touch coordinates against geometry only render knows,
# so converting them to onInput is the riskiest kind of change in this review --
# and "does it still play the same" is not something a screenshot answers. This
# gives a before/after behavioural diff instead:
#
#   tools/kindle/replay-game-host.sh <widget> --seed out.json <taps...>   # capture
#   tools/kindle/replay-game-host.sh <widget> --from seed.json <taps...>  # replay
#
# Seed from a point AFTER any randomness has been resolved (e.g. minesweeper
# places mines on the first click), so both runs start from an identical board
# and the states are directly comparable.
#
#   before:  ... --from seed.json 142,252 278,252 > /tmp/a.json
#   <convert the widget>
#   after:   ... --from seed.json 142,252 278,252 > /tmp/b.json
#   diff /tmp/a.json /tmp/b.json   # empty == behaviour preserved
#
# STATUS: the mechanism is proven -- driving minesweeper with --tap at real cell
# centres reveals cells and mutates state as expected. But replaying the same
# taps as separate one-shot processes is NOT yet reliable: the second step
# reports hit=(none) with fewer hit zones than the frame that registered them,
# so the grid zone is missing on the frame the tap resolves against. Until that
# is understood, do not trust a before/after diff from this script -- an empty
# diff may mean "no input landed in either run" rather than "behaviour is
# unchanged", which is exactly the false pass that would make a game conversion
# look safe when it is not.

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
RUNNER="$ROOT/tools/kindle/artifacts/berrry-js-runner-host"
JS_ROOT="$ROOT/vibe/android/eink/minimal_phone"
W="${BERRRY_RENDER_W:-1236}"
H="${BERRRY_RENDER_H:-1648}"

[ $# -ge 1 ] || { echo "usage: $0 <widget.js> [--seed f|--from f] [hit:id|x,y ...]" >&2; exit 2; }
WIDGET="$1"; shift
[ -f "$WIDGET" ] || { echo "no such widget: $WIDGET" >&2; exit 2; }

MODE=""; SEEDFILE=""
case "${1:-}" in
  --seed) MODE=seed; SEEDFILE="$2"; shift 2 ;;
  --from) MODE=from; SEEDFILE="$2"; shift 2 ;;
esac

RUNDIR="$(mktemp -d)"
trap 'rm -rf "$RUNDIR"' EXIT
STATE="$RUNDIR/x.json"


step() {
  "$RUNNER" --stdlib "$JS_ROOT/lib/_stdlib.js" --module-root "$JS_ROOT" \
    --font "$ROOT/testbed/fonts/default.ttf" --w "$W" --h "$H" \
    --state "$STATE" "$@" "$WIDGET" >/dev/null 2>&1 || true
}

if [ "$MODE" = from ]; then cp "$SEEDFILE" "$STATE"; fi

for t in "$@"; do
  case "$t" in
    hit:*) step --hit "${t#hit:}" ;;
    *,*)   step --tap "$t" ;;
    *)     echo "bad step: $t (want hit:id or x,y)" >&2; exit 2 ;;
  esac
done

OUT="$STATE"
[ -f "$OUT" ] || { echo "no state written" >&2; exit 1; }
if [ "$MODE" = seed ]; then
  cp "$OUT" "$SEEDFILE"
  echo "seeded $SEEDFILE" >&2
fi
python3 -c "import json,sys; print(json.dumps(json.load(open(sys.argv[1])), sort_keys=True, indent=1))" "$OUT"
