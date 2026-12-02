#!/bin/sh
# The kernel's navigation and instance-lifetime policy (lib/_runtime.js (d),
# (e)) as the QuickJS engine applies it. Uses the dev/navtest@full fixture,
# which logs every init and destroy.
#
#   cap        8 screens including the root; a 9th push is refused, not the
#              oldest frame dropped
#   root pop   Back at the root is a no-op (back_empty=1), once per request
#   cover      pushing over a screen does not destroy it; showing it again
#              does not run init again, and its timer comes back
#   pop        popping a parameterized instance destroys it; a singleton
#              survives the pop
set -eu
cd "$(dirname "$0")/../.."
R=hosts/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
W=$JS/dev/navtest@full/index.js
T="${BERRRY_AUDIT_DIR:-${TMPDIR:-/tmp}/berrry-nav-policy}"
mkdir -p "$T"
rc=0

run() {  # run <hit-seq>
  rm -f "$T"/*.json
  "$R" "$W" --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
       --font testbed/fonts/default.ttf --w 600 --h 800 \
       --state "$T/nt.json" --hit-seq "$1" 2>&1 || true
}
count() { printf '%s\n' "$1" | grep -c "$2" || true; }
check() {  # check <label> <got> <want>
  if [ "$2" = "$3" ]; then
    printf 'ok    %-44s %s\n' "$1" "$2"
  else
    printf 'FAIL  %-44s got=%s want=%s\n' "$1" "$2" "$3"
    rc=1
  fi
}

out=$(run push,push,push,push,push,push,push,push,push)
check "cap: inits for 9 pushes (8 screens)" "$(count "$out" 'navtest_init')" 8
check "cap: refused pushes" "$(count "$out" 'navigate_refused=.*why=full')" 2
check "cap: no screen destroyed by a cover" "$(count "$out" 'navtest_destroy')" 0

out=$(run back,back)
check "root pop: back_empty per request" "$(count "$out" 'back_empty=1')" 2
check "root pop: root not destroyed" "$(count "$out" 'navtest_destroy')" 0

out=$(run push,back)
check "cover+return: root inits once" "$(count "$out" 'navtest_init d=0')" 1
check "cover+return: param child destroyed on pop" "$(count "$out" 'navtest_destroy d=1')" 1
check "cover+return: root resumed with its timer" "$(count "$out" 'back_resume=.*timer_ms=60000')" 1

out=$(run push,back,push)
check "re-push after pop: fresh child init" "$(count "$out" 'navtest_init d=1')" 2

out=$(run pushsame,back)
check "singleton push: shares the alive instance" "$(count "$out" 'navigate_resume=')" 1
check "singleton pop: not destroyed" "$(count "$out" 'navtest_destroy')" 0

[ "$rc" = 0 ] && echo "nav policy holds" || echo "nav policy FAILED"
exit "$rc"
