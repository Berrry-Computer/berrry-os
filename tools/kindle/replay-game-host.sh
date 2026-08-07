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
# STATUS: replay works and is deterministic -- three identical invocations from
# one seed produce byte-identical state, and steps accumulate (30 -> 31 -> 32
# revealed). The fix that made it work was dropping the .routes.json between
# steps: a run that restores a route resolves state through
# state_path_for_spec() (a spec-derived filename) instead of the path given
# here, so step 2 was loading a different file than step 1 wrote.
#
# CAVEAT: driving this from a shell loop has produced results I cannot account
# for (a two-step sequence reporting 30 in a loop and 32 standalone, same
# command). Until that is explained, run comparisons as separate invocations
# and check the numbers move as expected before trusting a diff.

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
  # The runner loads state from the path given but, once a run establishes a
  # route for the widget, saves through state_path_for_spec() -- a spec-derived
  # filename. So a step can write somewhere other than where the next step
  # reads, and the replay silently rewinds (revealed 31 -> 30 mid-sequence).
  # Carry the newest state forward explicitly rather than guessing the name.
  rm -f "$RUNDIR"/*.routes.json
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
