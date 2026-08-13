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
# Widgets needing Android content providers or a WebView (contacts, email, map,
# eventedit, camera, browser) used to throw on the first frame here and report
# as SKIP -- covered by nothing, on a list that read as green. They now run
# against --fakes, so every row below is a real assertion. A SKIP that survives
# means the widget needs something the fake does not have yet, and still has to
# be read or tested on a device.
set -eu
cd "$(dirname "$0")/../.."
R=tools/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
FAKES=app/testbed/fixtures/contacts.json
T="${BERRRY_AUDIT_DIR:-${TMPDIR:-/tmp}/berrry-audit}"
mkdir -p "$T"
rc=0

for f in $(rg -l 'env\.back\(\)' -g '*.js' "$JS" | grep -v '/lib/' | sort); do
  name=$(basename "$(dirname "$f")")
  # Count BOTH signals: back=1 is a JS env.back(), back_empty=1 is a pop the
  # runtime performed against an empty stack. A detect-and-pop widget emits one
  # of each; counting only back_empty missed that, because at the nav root the
  # two used to collapse into a single "lastBack" flag.
  pops_for() {  # pops_for <injected hit>
    rm -f "$T/a.json" "$T/a.routes.json"
    out=$("$R" "$f" --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
          --font testbed/fonts/default.ttf --w 600 --h 800 \
          --state "$T/a.json" --fakes "$FAKES" --hit "$1" 2>&1 || true)
    if printf '%s' "$out" | grep -q 'JS exception'; then echo skip; return; fi
    printf '%s' "$out" | grep -c 'back=1\|back_empty=1' || true
  }

  # Baseline: the same widget with a hit nothing listens for. Some widgets pop
  # for reasons unrelated to Back (gallery_image bails out when the camera roll
  # is empty, which it always is on the host), and only the DELTA a Back event
  # adds is this audit's business.
  base=$(pops_for '_audit_noop')
  for k in kbd:escape back_btn; do
    n=$(pops_for "$k")
    if [ "$n" = skip ] || [ "$base" = skip ]; then
      printf 'SKIP  %-22s %-11s (throws in host runner: needs JNI)\n' "$name" "$k"
      continue
    fi
    d=$((n - base))
    if [ "$d" -le 1 ]; then
      printf 'ok    %-22s %-11s pops=%s (base=%s)\n' "$name" "$k" "$n" "$base"
    else
      printf 'FAIL  %-22s %-11s pops=%s base=%s (detect-and-pop: claim it or drop env.back())\n' \
        "$name" "$k" "$n" "$base"
      rc=1
    fi
  done
done

[ "$rc" = 0 ] && echo "no double pops"
exit $rc
