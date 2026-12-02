#!/bin/sh
# The input-dispatch gates, run on REAL KINDLE HARDWARE over usbnet.
#
# Everything here has a host-runner equivalent that is faster and does not need
# a device. This exists because the host equivalent cannot see the things that
# only exist on the panel: the on-screen keyboard is a real widget here (so a
# typed character arrives as a tap on a zone another widget owns), the terminal
# runs its shell inside an Alpine chroot, and the screen is 1236x1648 rather
# than 600x800, which changes every coordinate a test aims at.
#
# Assumes install-berrry-os-usbnet.sh has put the tree on the device and that
# tools/kindle/artifacts/berrry-js-runner is the build under test. Push both
# before running:
#   scp .../berrry-js-runner root@KINDLE:/mnt/us/extensions/berrry-os/bin/
#   scp .../berrry-js-runner root@KINDLE:/mnt/us/bt/
set -eu
cd "$(dirname "$0")/../.."
SSH="tools/kindle/ssh-kindle-usbnet.sh"
B=/mnt/us/extensions/berrry-os
BT=/mnt/us/bt
# The terminal's shell here is `chroot ... /usr/bin/env -i`, which scrubs the
# environment, so $ENV cannot deliver a fixture the way it does on the host.
# The chroot runs a LOGIN shell, so /etc/profile.d is the way in.
CHROOT=/var/tmp/berrry-alpine-root
FIXTURE="$CHROOT/etc/profile.d/zz-berrry-inline-test.sh"
rc=0

say() { printf '%s\n' "$*"; }

# The state files are JSON whose KEYS contain JSON (spec|params), so pattern
# matching them from the shell is a losing game. Parse properly instead, and
# tolerate the line being absent so a missing value reads as "?" not as 0.
state_field() {  # state_field <substring of the state key> <field>   <json on stdin>
  node -e '
const raw=require("fs").readFileSync(0,"utf8");
const m=raw.match(/\{[\s\S]*\}/);
let d=null;
if (m) { try { d=JSON.parse(m[0]); } catch {} }
let out="?";
if (d) {
  const e=Object.entries(d).find(([k])=>k.includes(process.argv[1]));
  if (e) { const v=Object.hasOwn(e[1],process.argv[2]) ? e[1][process.argv[2]] : "?";
           out=v===true?"True":v===false?"False":v===null?"None":String(v); }
}
console.log(out)' "$1" "$2"
}

saw_of() {  # saw_of <substring of the state key>   <json on stdin>
  state_field "$1" saw
}

fires_of() {  # fires_of <tag as it appears in the params>   <json on stdin>
  state_field "$1" fires
}
check() {  # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then
    printf 'ok    %-44s %s\n' "$1" "$3"
  else
    printf 'FAIL  %-44s got=%s want=%s\n' "$1" "$3" "$2"
    rc=1
  fi
}

sh "$SSH" "test -x $BT/berrry-js-runner" >/dev/null 2>&1 || {
  echo "no runner at $BT/berrry-js-runner -- push it first"; exit 2; }

# ---------------------------------------------------------------- ownership --
# Two instances of one spec, same zone id in both. Addressed delivery has to
# pick the one under the finger; broadcast fires both, which is the bug step 3
# was for.
say "== addressed delivery (collide) =="
out=$(sh "$SSH" "cd $BT && rm -f collide.json collide.children.json collide.routes.json && \
  ./berrry-js-runner dev/collide_host@full/index.js --stdlib lib/_stdlib.js --module-root . \
  --state collide.json --tap 600,198 >/dev/null 2>&1; cat collide.children.json | tr -d ' \n'" 2>&1)
a=$(printf '%s' "$out" | fires_of '"A"')
b=$(printf '%s' "$out" | fires_of '"B"')
check "tap A -> only A fires (A)" 1 "${a:-?}"
check "tap A -> only A fires (B)" 0 "${b:-?}"

# ----------------------------------------------------------------- bubbling --
# Both rows of the documented contract. The host is the nav-stack widget so it
# sees the event either way; what changes is whether the MIDDLE link, which
# owns no zone under the finger, is offered the event after the leaf declines.
say ""
say "== bubbling =="
for mode in handles declines; do
  [ "$mode" = handles ] && h=1 || h=0
  [ "$mode" = handles ] && want_mid=0 || want_mid=1
  out=$(sh "$SSH" "cd $BT && rm -f bub.json bub.children.json bub.routes.json && \
    ./berrry-js-runner dev/bubble_host@full/index.js --stdlib lib/_stdlib.js --module-root . \
    --state bub.json --params '{\"handles\":\"$h\"}' --tap 600,234 >/dev/null 2>&1; \
    cat bub.children.json | tr -d ' \n'" 2>&1)
  mid=$(printf '%s' "$out" | saw_of bubble_mid)
  leaf=$(printf '%s' "$out" | saw_of bubble_leaf)
  check "leaf $mode -> mid" "$want_mid" "${mid:-?}"
  check "leaf $mode -> leaf" 1 "${leaf:-?}"
done

# ----------------------------------------------------------- inline widgets --
# The composed path: a real PTY prints a widget, a real tap lands on it, and
# the reply has to come back as PTY input. The reply is read off term_write,
# which is the only place the loop closing is observable from outside.
say ""
say "== inline widgets (real PTY, real taps) =="

install_fixture() {  # install_fixture box|url
  if [ "$1" = box ]; then
    sh "$SSH" "cat > $FIXTURE <<'EOF'
printf \"+- berrry ------------+\n\"
printf \"| @ app.ask@full      |\n\"
printf \"| ? q=Pick a city     |\n\"
printf \"| ? a=Paris           |\n\"
printf \"| ? b=Tokyo           |\n\"
printf \"|                     |\n\"
printf \"+---------------------+\n\"
EOF" >/dev/null 2>&1
  else
    sh "$SSH" "cat > $FIXTURE <<'EOF'
printf \"vibe://app.ask@full?q=Pick%%20a%%20city&a=Paris&b=Tokyo\n\"
printf \"\n\n\n\n\n\n\"
EOF" >/dev/null 2>&1
  fi
}

# Decode the LAST term_write payload: that is the widget's answer, typed into
# the shell exactly as a user's line of input. (Last, not first: an unfocused
# key writes as it is pressed, a focused one only submits at Enter.)
reply() {  # reply <runner args...>
  # Quote every argument for the REMOTE shell. A --hit-seq like
  # '530,297;kbd:z;kbd:a;kbd:enter' is one argument here, but unquoted on the
  # far side its semicolons split the ssh command line into separate commands
  # -- the runner then sees only '--hit-seq 530,297' and the rest is executed
  # as garbage, which reads as "the widget never replied".
  qargs=""
  for a in "$@"; do qargs="$qargs '$a'"; done
  sh "$SSH" "cd $B && rm -f $BT/ts.json $BT/ts.children.json $BT/ts.routes.json && \
    BERRRY_TERM_LOG=1 ./bin/berrry-js-runner apps/system/terminal@full/index.js --stdlib lib/_stdlib.js \
    --module-root . --state $BT/ts.json --settle-ms 2500 $qargs" 2>/dev/null |
  node -e '
const h=[...require("fs").readFileSync(0,"utf8").matchAll(/term_write[^\n]*hex=([0-9a-f]+)/g)].map(m=>m[1]);
console.log(h.length ? Buffer.from(h[h.length-1],"hex").toString("utf8").trim() : "")'
}

for form in box url; do
  install_fixture "$form"
  # Coordinates are the DRAWN positions on a 1236x1648 panel: the choice row
  # and the free-text field of the first inline instance.
  check "$form: cold first tap on a choice" "Paris" "$(reply --tap 320,224)"
  check "$form: key without focus -> shell" "z"     "$(reply --hit-seq 'kbd:z')"
  check "$form: tap field, type, Enter"     "za"    "$(reply --hit-seq '530,297;kbd:z;kbd:a;kbd:enter')"
  [ "$form" = box ] && check "$form: second choice" "Tokyo" "$(reply --tap 915,224)"
done

sh "$SSH" "rm -f $FIXTURE $BT/ts.json $BT/ts.children.json $BT/ts.routes.json" >/dev/null 2>&1

# --------------------------------------------------------------- modal host --
# The fullscreen half of the same contract, and the half whose coordinates the
# host cannot predict: the child fills whatever is left under the header, which
# on a 1236x1648 panel is nowhere near where it sits at 600x800. Zones are read
# out of the dump rather than hardcoded for exactly that reason.
say ""
say "== modal host (seeded shared cache) =="
SEED='{"_modalData":{"spec":"app.ask@full","params":{"q":"Pick a city","a":"Paris","b":"Tokyo","_resultToken":"tok"}}}'

mrun() {  # mrun <extra runner args...>
  qargs=""
  for a in "$@"; do qargs="$qargs '$a'"; done
  sh "$SSH" "cd $B && rm -f $BT/tm.json $BT/tm.children.json $BT/tm.routes.json $BT/tm.shared.json && \
    ./bin/berrry-js-runner apps/system/modal_host@full/index.js --stdlib lib/_stdlib.js \
    --module-root . --state $BT/tm.json --params '{\"k\":\"_modalData\"}' \
    --cache-shared '$SEED' $qargs" 2>&1
}

mshared() {  # mshared <key>  -- reads the dump off the device
  sh "$SSH" "cat $BT/tm.shared.json" 2>/dev/null | node -e '
let d;
try { d=JSON.parse(require("fs").readFileSync(0,"utf8")); } catch { console.log("-"); process.exit(0); }
const v=Object.hasOwn(d,process.argv[1]) ? d[process.argv[1]] : "-";
console.log(typeof v==="string" ? v : JSON.stringify(v).replace(/[\u007f-\uffff]/g,c=>"\\u"+c.charCodeAt(0).toString(16).padStart(4,"0")))' "$1"
}

mzones=$(mrun --dump-zones)
check "modal: child zones exist" 1 "$(printf '%s' "$mzones" | grep -c 'id=opt:0 ' || true)"
check "modal: zones owned by the child" 1 \
  "$(printf '%s' "$mzones" | grep 'id=opt:0 ' | grep -c 'owner=app\.ask' || true)"
# Focus lives in the runtime now (step 6), so it is reported by --dump-zones
# rather than by any JS state the host maintains. src=seed says the host asked
# for it with env.render({focus:true}); only focus the USER set with a tap makes
# an unclaimed Escape blur instead of pop.
check "modal: child holds runtime focus" 1 \
  "$(printf '%s' "$mzones" | sed -n 's/^zones=.* focus=//p' | tail -1 | grep -c '^app\.ask.* src=seed$' || true)"

z=$(printf '%s' "$mzones" | sed -n 's/.*id=opt:0 rect=\([0-9]*\),\([0-9]*\),\([0-9]*\),\([0-9]*\).*/\1 \2 \3 \4/p' | head -1)
if [ -n "$z" ]; then
  # shellcheck disable=SC2086
  set -- $z
  mrun --tap "$(( $1 + $3 / 2 )),$(( $2 + $4 / 2 ))" >/dev/null
  check "modal: tap a choice -> result token" '{"v":"Paris"}' "$(mshared '_result:tok')"
  check "modal: host clears the payload"      'null'          "$(mshared _modalData)"
else
  echo "FAIL  modal: no opt:0 zone in --dump-zones"; rc=1
fi

sh "$SSH" "rm -f $BT/tm.json $BT/tm.children.json $BT/tm.routes.json $BT/tm.shared.json" >/dev/null 2>&1

say ""
[ "$rc" = 0 ] && say "kindle dispatch gates hold"
exit $rc
