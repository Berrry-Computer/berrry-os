#!/bin/sh
# Audits every widget that calls env.back() for the DOUBLE POP.
#
# Since Back became an opt-out default, a widget that both recognises a Back
# event and calls env.back() itself pops two screens: its own pop, plus the
# runtime's pop of the unclaimed event. Either claim it (return claimed()) or
# leave it alone -- never both.
#
# A pass/fail "did it pop" assertion cannot see this, which is why this audit
# COUNTS pops. At the nav root each pop prints back_empty=1, so the count is
# readable straight off the runner's output.
#
# Widgets needing JNI (camera, browser, ...) throw on the first frame in the
# host runner and are reported as SKIP -- they are NOT covered here, and have to
# be read or tested on a device.
set -eu
cd "$(dirname "$0")/../.."
R=tools/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
T="${BERRRY_AUDIT_DIR:-${TMPDIR:-/tmp}/berrry-audit}"
mkdir -p "$T"
rc=0

for f in $(rg -l 'env\.back\(\)' -g '*.js' "$JS" | grep -v '/lib/' | sort); do
  name=$(basename "$(dirname "$f")")
  for k in kbd:escape back_btn; do
    rm -f "$T/a.json" "$T/a.routes.json"
    out=$("$R" "$f" --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
          --font testbed/fonts/default.ttf --w 600 --h 800 \
          --state "$T/a.json" --hit "$k" 2>&1 || true)
    if printf '%s' "$out" | grep -q 'JS exception'; then
      printf 'SKIP  %-22s %-11s (throws in host runner: needs JNI)\n' "$name" "$k"
      continue
    fi
    n=$(printf '%s' "$out" | grep -c 'back_empty=1' || true)
    if [ "$n" -le 1 ]; then
      printf 'ok    %-22s %-11s pops=%s\n' "$name" "$k" "$n"
    else
      printf 'FAIL  %-22s %-11s pops=%s (detect-and-pop: claim it or drop env.back())\n' \
        "$name" "$k" "$n"
      rc=1
    fi
  done
done

[ "$rc" = 0 ] && echo "no double pops"
exit $rc
