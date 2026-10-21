#!/bin/sh
# Step 3': the gesture owner is chosen from the DOWN frame and remains the
# owner through UP/CANCEL, even when a sibling with the same hit id moves under
# the coordinate during a repaint.
set -eu
cd "$(dirname "$0")/../.."

R=tools/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
T="${BERRRY_OWNER_LOCK_DIR:-${TMPDIR:-/tmp}/berrry-owner-lock}"
mkdir -p "$T"
rc=0

run() {
  rm -f "$T"/state.json "$T"/state.children.json "$T"/state.routes.json "$T"/state.shared.json
  "$R" "$JS/dev/owner_lock@full/index.js" \
    --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
    --font testbed/fonts/default.ttf --w 600 --h 800 \
    --state "$T/state.json" --tap 300,150 "$@" 2>&1
}

value() {
  python3 -c 'import json,sys
d=json.load(open(sys.argv[1]))
tag=sys.argv[2]
field=sys.argv[3]
for key,state in d.items():
    if ("\"tag\":\""+tag+"\"") in key:
        print(state.get(field,0)); break
else: print(0)' "$T/state.children.json" "$1" "$2"
}

check() {
  if [ "$2" = "$3" ]; then
    printf 'ok    %-48s %s\n' "$1" "$3"
  else
    printf 'FAIL  %-48s got=%s want=%s\n' "$1" "$3" "$2"
    rc=1
  fi
}

out=$(run)
check 'stable frame: DOWN owner fires once' 1 "$(value A fires)"
check 'stable frame: sibling does not fire' 0 "$(value B fires)"
check 'stable frame: no cancel' 0 "$(value A cancels)"

out=$(run --tap-repaint --trace-input)
check 'repaint: changed target is cancelled' 1 \
  "$(printf '%s\n' "$out" | grep -c '^tap_cancel=' || true)"
check 'repaint: DOWN owner receives cancel once' 1 "$(value A cancels)"
check 'repaint: replacement receives no cancel' 0 "$(value B cancels)"
check 'repaint: DOWN owner never activates' 0 "$(value A fires)"
check 'repaint: replacement never activates' 0 "$(value B fires)"

exit "$rc"
