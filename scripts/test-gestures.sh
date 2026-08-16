#!/bin/bash
# Gesture regression test: "one finger, one navigation".
#
# The end of a drag is reported twice -- the drag event with ended, then a
# separate swipe pulse for the same finger. A widget that pages on the drag has
# to mark that finger spent (spendGesture) or the shared pager helper counts the
# fling as a second step and the widget skips a page. That bug shipped twice,
# both times found by hand, so this plays the exact sequence through
# dev/testbed_runner@full and checks the pages the fixture publishes.
#
# Runs on-device or from a desktop with adb. Needs the app running (the runner
# executes inside it).
#
#   bash scripts/test-gestures.sh
set -e

if [ -d /sdcard/berry-os/vibe/android ] && [ -w /sdcard/berry-os/vibe ]; then
  ON_DEVICE=1
  sh_run() { sh -c "$1"; }
  put() { cat > "$2"; }
  get() { cat "$1"; }
else
  ON_DEVICE=0
  sh_run() { adb shell "$1"; }
  put() { local tmp; tmp=$(mktemp); cat > "$tmp"; adb push "$tmp" "$2" >/dev/null; rm -f "$tmp"; }
  get() { adb shell "cat $1" 2>/dev/null; }
fi

VIBE=/sdcard/berry-os/vibe
RESULT=$VIBE/data/testbed-run-result.json

# One gesture per line below. `gesture` is the finger id (touch.gestureId),
# which is what tells a repeated fling apart from the fling that belongs to a
# drag we already handled.
put - "$VIBE/testbed-run.json" <<'EOF'
{
  "spec": "app.gesturetest@full()",
  "clock": { "start": 1780000000000, "dt": 50 },
  "events": [
    { "t": 0,   "gesture": 1, "drag": [900, 1200, 700, 1200] },
    { "t": 50,  "gesture": 1, "drag": [900, 1200, 200, 1200], "dragEnd": true },
    { "t": 60,  "gesture": 1, "swipe": "left" },
    { "t": 200, "gesture": 2, "swipe": "left" },
    { "t": 300, "gesture": 3, "swipe": "left" },
    { "t": 400, "gesture": 4, "tap": "_page_next" }
  ],
  "resultKeys": ["_gesturetest"],
  "output": "/sdcard/berry-os/vibe/testbed-gesture-{n}.png"
}
EOF

sh_run "rm -f $RESULT" || true
put - "$VIBE/testbed.json" <<'EOF'
{"spec":"app.testbed_runner@full()"}
EOF

for _ in $(seq 1 40); do
  OUT=$(get "$RESULT" || true)
  [ -n "$OUT" ] && break
  sleep 0.5
done

if [ -z "$OUT" ]; then
  echo "FAIL: no testbed-run-result.json (is the app running?)"
  exit 1
fi

STEPS=$(printf '%s' "$OUT" | tr -d ' \n' | sed -n 's/.*"steps":\[\([^]]*\)\].*/\1/p' | tr -d '"')
# drag: the widget's own transition takes page 0 -> 1 and spends the finger.
# The fling that follows on the SAME finger must be reported handled with no
# page change (published as helper:1, not helper:2).
# Two more flings on NEW fingers each advance one page, and the pager arrow
# wraps 3 -> 0 (a wrapping pager keeps both arrows live).
WANT="start:0,drag:1,helper:1,helper:2,helper:3,helper:0"

echo "steps: $STEPS"
if [ "$STEPS" = "$WANT" ]; then
  echo "PASS: one finger, one navigation"
  exit 0
fi
echo "want:  $WANT"
echo "FAIL"
exit 1
