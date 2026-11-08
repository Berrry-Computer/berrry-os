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
# STATUS: replay is deterministic. Two things had to be fixed to get there.
#
# 1. .routes.json is dropped between steps. A run that restores a route resolves
#    state through state_path_for_spec() (a spec-derived filename) instead of
#    the path given here, so step 2 loaded a different file than step 1 wrote.
#
# 2. The clock is frozen (BERRRY_KINDLE_FAKE_TIME). Games store elapsed wall
#    time in state -- minesweeper keeps s.time = (now - startTime)/1000 -- so
#    two runs of the same command produced different state whenever they
#    straddled a second boundary. That, not anything about shells or loops, is
#    what made identical invocations look like they disagreed.
#
# Verified after both fixes: repeated invocations produce byte-identical state,
# and a diff is empty unless behaviour actually changed.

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

# Fixed epoch (2026-01-01T00:00:00Z). Any constant works; it only has to be the
# same for every run so time-derived state compares equal.
export BERRRY_KINDLE_FAKE_TIME="${BERRRY_KINDLE_FAKE_TIME:-1767225600000}"

RUNDIR="$(mktemp -d)"
trap 'rm -rf "$RUNDIR"' EXIT
STATE="$RUNDIR/x.json"


step() {
  # No `|| true` here. A swallowed failure is indistinguishable from a step that
  # ran and changed nothing, and the replay then reports the PREVIOUS state as
  # if it were the result -- which is exactly how a bad --tap argument once
  # looked like the tool disagreeing with itself.
  if ! "$RUNNER" --stdlib "$JS_ROOT/lib/_stdlib.js" --module-root "$JS_ROOT" \
    --font "$ROOT/testbed/fonts/default.ttf" --w "$W" --h "$H" \
    --state "$STATE" --no-restore "$@" "$WIDGET" >"$RUNDIR/step.log" 2>&1; then
    echo "step failed: $* (exit $?)" >&2
    tail -n 20 "$RUNDIR/step.log" >&2
    exit 1
  fi
  if grep -q 'JS exception' "$RUNDIR/step.log"; then
    echo "!! JS EXCEPTION during step: $*" >&2
    grep -A 5 'JS exception' "$RUNDIR/step.log" | head -12 >&2
    exit 1
  fi
  # --no-restore above is the real fix (an established route makes the runner
  # resolve state through state_path_for_spec() instead of --state, so a step
  # reads a different file than the last one wrote). Clearing the route file too
  # keeps this working with an older runner.
  rm -f "$RUNDIR"/*.routes.json
}

if [ "$MODE" = from ]; then cp "$SEEDFILE" "$STATE"; fi

# No steps means "just initialise and dump" -- render one input-free frame so a
# seed can be captured from a widget's starting state. Without this the loop
# below never ran and the tool exited with 'no state written'.
[ $# -eq 0 ] && step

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
# Canonical dump: keys sorted at every level, one-space indent, non-ASCII as
# \uXXXX, so two runs diff cleanly. (Hand-rolled because JSON.stringify always
# puts integer-like keys first, whatever order they are given in.)
node -e '
const esc = (s) => JSON.stringify(s).replace(/[\u007f-\uffff]/g,
  (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const num = (n) => {
  if (Number.isInteger(n) || n === 0 || Math.abs(n) >= 1e-4) return String(n);
  return n.toExponential().replace(/e([+-])(\d)$/, "e$10$2");  // 1e-7 -> 1e-07
};
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function dump(v, ind) {
  const pad = " ".repeat(ind + 1), end = " ".repeat(ind);
  if (v === null) return "null";
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return num(v);
  if (typeof v === "string") return esc(v);
  if (Array.isArray(v)) {
    if (!v.length) return "[]";
    return "[\n" + v.map((x) => pad + dump(x, ind + 1)).join(",\n") + "\n" + end + "]";
  }
  const ks = Object.keys(v).sort(cmp);
  if (!ks.length) return "{}";
  return "{\n" + ks.map((k) => pad + esc(k) + ": " + dump(v[k], ind + 1)).join(",\n") + "\n" + end + "}";
}
console.log(dump(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")), 0));' "$OUT"
