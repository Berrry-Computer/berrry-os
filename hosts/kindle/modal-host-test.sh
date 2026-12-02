#!/bin/sh
# Drives the MODAL path in the host runner: modal_host + an embedded child, the
# fullscreen half of the inline-widget contract.
#
# This path was untestable off-device until --cache-shared existed. modal_host
# reads its child spec from cacheShared('_modalData'), not from params, because
# a nav push carries only a key -- so with no way to seed the shared cache, the
# runner could only ever render the "No modal data" branch. Everything below is
# therefore new coverage, not a port of an existing test:
#
#   - the child is really rendered (its zones exist and are owned by it, which
#     is also what proves addressed delivery can reach it at all)
#   - the runtime hands the child focus because the host asked for it with
#     env.render({focus:true}) -- focus is neither a param (which would rename
#     the child mid-tap, the bug that cost the first tap in the inline case)
#     nor a cacheShared key the host has to maintain
#   - a tap on a choice travels child -> embed result -> modal_host -> the
#     caller's result token, and the host clears the payload behind it
#
# The result leaves through cacheShared, so it is only observable because the
# runner now dumps it to <state>.shared.json.
set -eu
cd "$(dirname "$0")/../.."
R=hosts/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
T="${BERRRY_MODAL_DIR:-${TMPDIR:-/tmp}/berrry-modal}"
mkdir -p "$T"
rc=0

# What the terminal stashes before navigating to the host: the child spec, the
# params for it, and (here) a result token instead of a PTY tab, since there is
# no terminal in this run to write the answer into.
SEED='{"_modalData":{"spec":"app.ask@full","params":{"q":"Pick a city","a":"Paris","b":"Tokyo","_resultToken":"tok"}}}'

run() {  # run <args...>   (seeded)
  rm -f "$T"/state.json "$T"/state.children.json "$T"/state.routes.json "$T"/state.shared.json
  "$R" "$JS/apps/system/modal_host@full/index.js" \
    --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
    --font testbed/fonts/default.ttf --w 600 --h 800 \
    --state "$T/state.json" --params '{"k":"_modalData"}' \
    --cache-shared "$SEED" "$@" 2>&1
}

check() {  # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf 'ok    %-46s %s\n' "$1" "$3"
  else
    printf 'FAIL  %-46s got=%s want=%s\n' "$1" "$3" "$2"
    rc=1
  fi
}

# The dump is JSON whose keys contain ':' and '|', so read it with a parser, not
# a pattern. A missing key reads as "-" rather than empty, so "never written"
# and "written as empty" stay distinguishable.
shared() {  # shared <key>   -- prints the value as compact JSON
  node -e '
let d;
try { d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); } catch { console.log("-"); process.exit(0); }
const v=Object.hasOwn(d,process.argv[2]) ? d[process.argv[2]] : "-";
console.log(typeof v==="string" ? v : JSON.stringify(v).replace(/[\u007f-\uffff]/g,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0")))' "$T/state.shared.json" "$1"
}

# -- the child renders at all -------------------------------------------------
out=$(run --dump-zones)
check "seeded: child zones exist" 1 "$(printf '%s' "$out" | grep -c 'id=opt:0 ' || true)"

# The child's zones must be owned by the CHILD, not by the host that rendered
# it: addressed delivery narrows on the owner, so a zone tagged with the host
# is a zone the child can never be handed a tap on.
check "child zones are owned by the child" 1 \
  "$(printf '%s' "$out" | grep 'id=opt:0 ' | grep -c 'owner=app\.ask' || true)"

# Unseeded, the same command must fall into the empty branch -- this is the
# control that says the zones above came from the seed and not from chrome.
rm -f "$T"/state.json "$T"/state.children.json "$T"/state.routes.json "$T"/state.shared.json
bare=$("$R" "$JS/apps/system/modal_host@full/index.js" \
  --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
  --font testbed/fonts/default.ttf --w 600 --h 800 \
  --state "$T/state.json" --params '{"k":"_modalData"}' --dump-zones 2>&1)
check "unseeded: no child zones" 0 "$(printf '%s' "$bare" | grep -c 'id=opt:1 ' || true)"

# -- the runtime focuses the child, seeded by the host ------------------------
# Reported by --dump-zones: focus lives in the runtime now, so no JS state file
# can show it. src=seed distinguishes a host's default focus from focus the user
# moved with a tap -- only the latter makes Escape blur instead of pop.
focus_line=$(printf '%s' "$out" | sed -n 's/^zones=.* focus=//p' | head -1)
check "child holds runtime focus" 1 \
  "$(printf '%s' "$focus_line" | grep -c '^app\.ask.* src=seed$' || true)"

# -- tap a choice: child -> embed result -> result token ----------------------
# Aimed at where the buttons are DRAWN, below the host's header, and read back
# from the zone dump rather than hardcoded -- the grid reflows with the label
# widths, so a fixed coordinate would silently start hitting a neighbour.
tap_zone() {  # tap_zone <zone id>   -- taps its centre, prints nothing
  z=$(printf '%s' "$out" | sed -n "s/.*id=$1 rect=\([0-9]*\),\([0-9]*\),\([0-9]*\),\([0-9]*\).*/\1 \2 \3 \4/p" | head -1)
  [ -n "$z" ] || { echo "FAIL  no $1 zone in --dump-zones"; rc=1; return 1; }
  # shellcheck disable=SC2086
  set -- $z
  run --tap "$(( $1 + $3 / 2 )),$(( $2 + $4 / 2 ))" >/dev/null
}

if tap_zone 'opt:0'; then
  check "tap a choice -> caller's result token" '{"v":"Paris"}' "$(shared '_result:tok')"
  check "host clears the modal payload"        'null'           "$(shared _modalData)"
fi
# The second choice, because "any tap replies" and "the right tap replies" are
# different claims and only the second one is worth having.
if tap_zone 'opt:1'; then
  check "the other choice replies with itself" '{"v":"Tokyo"}' "$(shared '_result:tok')"
fi

[ "$rc" = 0 ] && echo "modal host: seed, focus and result all hold"
exit $rc
