#!/bin/sh
# Asserts the KEYBOARD FOCUS contract (step 6), which the runtime owns:
#
#   nothing focused   keys go to the nav-top widget, as they always did
#   tap               focus moves to whoever owns the zone under the finger
#   key               goes to the focused widget, NOT to the nav top
#   Escape            blurs user-set focus instead of popping the screen
#   host seed         env.render({focus:true}) gives a child the keyboard with
#                     no tap, and that focus does NOT absorb an Escape
#
# Every one of those used to be per-widget JS: the terminal tracked which screen
# row held a focused widget and gated its own PTY writes on it, modal_host
# published an _embedId through cacheShared, and children asked hasEmbedFocus().
# Each host had to reimplement it, and the version before that threaded focus
# through params -- which renamed the child mid-tap and cost the first tap on
# every inline widget.
#
# The terminal is the fixture because it is the only surface where a converted
# host, an embedded child and a real PTY meet: "the key reached the shell" and
# "the key reached the widget" are both directly observable there.
set -eu
# The term_write hex lines this test reads are opt-in (engine/terminal.c).
export BERRRY_TERM_LOG=1
cd "$(dirname "$0")/../.."
R=hosts/kindle/artifacts/berrry-js-runner-host
JS=os
T="${BERRRY_FOCUS_DIR:-${TMPDIR:-/tmp}/berrry-focus}"
mkdir -p "$T"
rc=0

cat > "$T/box.sh" <<'EOF'
PS1='$ '
printf '+- berrry ------------+\n'
printf '| @ app.ask@full      |\n'
printf '| ? q=Pick a city     |\n'
printf '| ? a=Paris           |\n'
printf '| ? b=Tokyo           |\n'
printf '|                     |\n'
printf '|                     |\n'
printf '|                     |\n'
printf '|                     |\n'
printf '|                     |\n'
printf '+---------------------+\n'
EOF

run() {  # run <args...>
  rm -f "$T"/state.json "$T"/state.children.json "$T"/state.routes.json
  ENV="$T/box.sh" "$R" "$JS/apps/system/terminal@full/index.js" \
    --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
    --font testbed/fonts/default.ttf --w 600 --h 800 \
    --state "$T/state.json" --settle-ms 900 "$@" 2>&1
}

check() {  # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf 'ok    %-46s %s\n' "$1" "$3"
  else
    printf 'FAIL  %-46s got=%s want=%s\n' "$1" "$3" "$2"
    rc=1
  fi
}

# Everything the widget or the terminal pushed into the PTY, decoded and joined.
# "did the shell get this keystroke" is the whole question on half these checks,
# and it is only answerable from the write side.
writes_of() {
  printf '%s' "$1" | sed -n 's/.*term_write tab=0 len=[0-9]* hex=\([0-9a-f]*\).*/\1/p' |
    node -e 'const hs=require("fs").readFileSync(0,"utf8").split("\n").map(h=>h.trim()).filter(Boolean);
console.log(hs.map(h=>Buffer.from(h,"hex").toString("utf8").trim()).join("|"))'
}

# focus= as --dump-zones reports it: "<owner> src=tap|seed", or "(none)".
focus_of() {
  printf '%s' "$1" | sed -n 's/^zones=.* focus=//p' | tail -1
}

# The field of the inline ask widget: row 9 of the reserved block (a shorter
# box drops the field to give the choices room). Same
# coordinates inline-widget-test.sh taps, for the same reason -- the button grid
# reflows with label widths, so these are read off a zone dump when they change.
FIELD='250,250'

# -- nothing focused: the nav top keeps the keyboard ---------------------------
out=$(run --dump-zones)
check "cold: nothing is focused"            "(none)" "$(focus_of "$out")"
check "cold: a key reaches the shell"       "z"      "$(writes_of "$(run --hit-seq 'kbd:z')")"

# -- a tap moves focus to the zone's owner -------------------------------------
# src=tap is the half that matters for Escape below: the user put it there.
out=$(run --dump-zones --tap "$FIELD")   # one step: --hit-seq splits a lone step on ','
check "tap into the widget focuses it"      1 \
  "$(printf '%s' "$(focus_of "$out")" | grep -c '^app\.ask.* src=tap$' || true)"

# The key that follows must NOT also land in the shell. Before step 6 the
# terminal was in the delivery path ahead of its own children and had to be told
# to keep its hands off; now the runtime simply does not offer it the event.
check "focused: the key misses the shell"   "" "$(writes_of "$(run --hit-seq "$FIELD;kbd:z")")"

# ...and it really did reach the widget: Enter submits what was typed, and the
# reply comes back as PTY input.
check "focused: typing lands in the widget" "za" \
  "$(writes_of "$(run --hit-seq "$FIELD;kbd:z;kbd:a;kbd:enter")")"

# -- Escape blurs before it pops -----------------------------------------------
# One press leaves the field, not the screen. Popping here would drop the user
# out of the terminal entirely for the crime of finishing with a text field.
out=$(run --dump-zones --hit-seq "$FIELD;kbd:escape")
check "Escape blurs user-set focus"         "(none)" "$(focus_of "$out")"
check "Escape does not pop the screen"      0 "$(printf '%s' "$out" | grep -c '^back=1' || true)"
check "after blur, keys reach the shell"    "z" \
  "$(writes_of "$(run --hit-seq "$FIELD;kbd:escape;kbd:z")")"

# -- tapping elsewhere blurs too -----------------------------------------------
# A tap on the terminal body lands on no zone at all, so focus goes back to the
# nav top. Nothing has to remember to clear it. (It has to be the body and not
# the soft keyboard: a "kbd:x" tap is a keystroke in intent and never moves
# focus, which is what makes typing into a focused child possible.)
check "tap outside the widget blurs"        "(none)" \
  "$(focus_of "$(run --dump-zones --hit-seq "$FIELD;300,300")")"

# -- seeded focus is not user focus --------------------------------------------
# modal_host asks for {focus:true} so its child has the keyboard from the moment
# the modal opens. Escape there must CLOSE the modal, not blur a focus the user
# never set -- covered by back-claim-test.sh's "modal_host + Escape -> pops
# once"; here we only pin that the seed is tagged differently from a tap.
SEED='{"_modalData":{"spec":"app.ask@full","params":{"q":"Pick a city","a":"Paris","_resultToken":"tok"}}}'
rm -f "$T"/m.json "$T"/m.children.json "$T"/m.routes.json "$T"/m.shared.json
mout=$("$R" "$JS/apps/system/modal_host@full/index.js" \
  --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
  --font testbed/fonts/default.ttf --w 600 --h 800 \
  --state "$T/m.json" --params '{"k":"_modalData"}' \
  --cache-shared "$SEED" --dump-zones 2>&1)
check "host-seeded focus is tagged src=seed" 1 \
  "$(printf '%s' "$(focus_of "$mout")" | grep -c '^app\.ask.* src=seed$' || true)"

# -- a key the focused child declines climbs to the nav top --------------------
# The nav top steps aside for a focused child, so it would never see a key the
# child does not want -- unless the kernel offers it back after the render
# (lib/_runtime.js topBubble()). dev/bubble_* is a three-level chain whose leaf
# declines (handles=0) or claims (handles=1) everything, keys included.
bubble_keys() {  # bubble_keys <handles> -> "host,mid,leaf" key counts
  rm -f "$T"/b.json "$T"/b.children.json "$T"/b.routes.json
  "$R" "$JS/dev/bubble_host@full/index.js" \
    --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
    --font testbed/fonts/default.ttf --w 600 --h 800 \
    --state "$T/b.json" --params "{\"handles\":\"$1\"}" \
    --hit-seq '300,180;kbd:z' >/dev/null 2>&1
  node - "$T/b.json" "$T/b.children.json" <<'JS'
const fs = require("fs");
const host = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const kids = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
const get = (o, f) => (f in o ? o[f] : 0);
function k(name) {
  const e = Object.entries(kids).find(([key]) => key.startsWith(name));
  return e ? get(e[1], "keys") : "?";
}
console.log(`${get(host, "keys")},${k("app.bubble_mid")},${k("app.bubble_leaf")}`);
JS
}
check "declined key climbs to the nav top"  "1,1,1" "$(bubble_keys 0)"
check "claimed key stops at the leaf"       "0,0,1" "$(bubble_keys 1)"

[ "$rc" = 0 ] && echo "focus contract holds"
exit $rc
