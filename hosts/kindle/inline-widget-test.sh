#!/bin/sh
# Drives the terminal's INLINE WIDGETS end to end in the host runner: a real
# PTY prints a widget, a real tap lands on it, and the reply has to come back
# as PTY input. Nothing else covered the composed path -- the inline widget is
# the one surface where a converted host, an embedded child, addressed delivery
# and focus all meet, and every bug below was invisible to the per-widget
# audits because each piece worked alone.
#
# The shell is a fixture: $ENV is an rc script that prints the widget and then
# sits at a prompt, so the screen is deterministic. --settle-ms gives the PTY
# time to actually write before any input resolves (the terminal only starts
# the shell during its first render, so frame 1 is always an empty screen).
#
# Regressions this pins, all found by writing it:
#   1. first tap dropped   -- focus was threaded through params, so the tap
#                             that moved focus renamed the child mid-gesture
#                             and addressed delivery looked for an owner that
#                             no longer existed. Only the SECOND tap worked.
#   2. phantom hit zones   -- registerHitZone added params._hitOffsetX/Y on top
#                             of the draw offset the bridge already applies, so
#                             every zone sat one slot below its button, over
#                             live terminal text.
#   3. url form unfocusable-- scanWidgets reported no row count for the
#                             single-line form, so the focus test compared
#                             against NaN and that row could never take keys.
#   4. keyboard cut off    -- a soft-keyboard tap is a tap on a "kbd:x" zone
#                             owned by input.keyboard, so addressing sent typed
#                             characters to the keyboard instead of the focused
#                             child.
set -eu
# The term_write hex lines this test reads are opt-in (engine/terminal.c).
export BERRRY_TERM_LOG=1
cd "$(dirname "$0")/../.."
R=hosts/kindle/artifacts/berrry-js-runner-host
JS=os
T="${BERRRY_INLINE_DIR:-${TMPDIR:-/tmp}/berrry-inline}"
mkdir -p "$T"
rc=0

# Box form and url form must behave identically -- they are two spellings of
# the same reservation, and only the box one was ever exercised by hand.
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
cat > "$T/url.sh" <<'EOF'
PS1='$ '
printf 'vibe://app.ask@full?q=Pick%%20a%%20city&a=Paris&b=Tokyo\n'
printf '\n\n\n\n\n\n\n\n\n\n'
EOF

reset_state() {
  rm -f "$T"/state.json "$T"/state.children.json "$T"/state.routes.json
}

run() {  # run <rc> <args...>
  rcfile="$1"; shift
  reset_state
  ENV="$T/$rcfile" "$R" "$JS/apps/system/terminal@full/index.js" \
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

# The reply arrives as PTY input: the widget writes the answer + CR into the
# shell. Reading it off term_write is what proves the whole loop closed.
reply_of() {
  printf '%s' "$1" | sed -n 's/.*term_write tab=0 len=[0-9]* hex=\([0-9a-f]*\).*/\1/p' | head -1 |
    node -e 'const h=require("fs").readFileSync(0,"utf8").trim();console.log(h?Buffer.from(h,"hex").toString("utf8").trim():"")'
}

for form in box url; do
  out=$(run "$form.sh" --dump-zones)

  # Every zone the child registers must fall inside the rows the caller
  # reserved. A zone below the slot is the double-offset bug, and it is a
  # phantom tap target sitting on top of whatever the terminal is showing.
  slot_top=69     # header height: the terminal's first text row
  slot_bot=300    # 11 reserved rows * 21px cell + slot_top
  stray=$(printf '%s' "$out" | awk -v top=$slot_top -v bot=$slot_bot '
    /owner=app\.ask/ {
      match($0, /rect=[0-9]+,[0-9]+,[0-9]+,[0-9]+/)
      split(substr($0, RSTART+5, RLENGTH-5), r, ",")
      if (r[2] < top || r[2] + r[4] > bot) n++
    } END { print n+0 }' | tail -1)
  check "$form: zones stay inside the reserved rows" 0 "$stray"

  # Cold state, first tap, aimed at where the button is DRAWN.
  check "$form: first tap on a drawn choice replies" "Paris" "$(reply_of "$(run "$form.sh" --tap 156,134)")"
  check "$form: first tap on the second choice"      "Tokyo" "$(reply_of "$(run "$form.sh" --tap 444,134)")"

  # An unfocused inline widget must not swallow the keyboard: keys belong to
  # the shell until the user taps into the widget.
  check "$form: key without focus reaches the shell" "z" "$(reply_of "$(run "$form.sh" --hit-seq 'kbd:z')")"

  # ...and once focused, typing goes to the field and Enter submits it. Both
  # steps in ONE process: focus is set from a live touch, so it cannot be
  # staged across runs.
  check "$form: tap field, type, Enter -> typed reply" "za" \
    "$(reply_of "$(run "$form.sh" --hit-seq '250,250;kbd:z;kbd:a;kbd:enter')")"
done

[ "$rc" = 0 ] && echo "inline widgets: tap, focus and reply all hold"
exit $rc
