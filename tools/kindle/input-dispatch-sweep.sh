#!/bin/sh
# Run the same taps under addressed and broadcast delivery and diff the
# resulting state. A widget that behaves differently shows up here; silence
# means step 3 changed nothing it relies on.
cd "$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
R=tools/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
T=${BERRRY_SWEEP_DIR:-${TMPDIR:-/tmp}/berrry-sweep}
mkdir -p "$T"
SPECS="apps/system/ask@full apps/system/pick@full apps/system/citypick@full
apps/system/settings@full apps/system/modal_host@full apps/home/home_launcher@full+scroll__columns~int
apps/internet/weather@full apps/media/gallery@full apps/time/alarm@full
apps/games/adventure/paperciv@full apps/productivity/habits@full dev/collide_host@full"
diffs=0
for sp in $SPECS; do
  f="$JS/$sp/index.js"
  [ -f "$f" ] || continue
  name=$(echo "$sp" | tr '/@+~' '____')
  for pt in 300,300 600,700 900,1100; do
    for mode in addressed broadcast; do
      flag=""; [ "$mode" = broadcast ] && flag="--broadcast-input"
      rm -f "$T/$name.json" "$T/$name.routes.json" "$T/$name.children.json"
      "$R" "$f" --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
        --font testbed/fonts/default.ttf --w 1236 --h 1648 \
        --state "$T/$name.json" $flag --tap "$pt" >/dev/null 2>&1
      # routes.json carries the nav stack. Without it a bubbling bug that pops
      # the wrong number of levels is invisible to this diff.
      cat "$T/$name.json" "$T/$name.children.json" "$T/$name.routes.json" 2>/dev/null > "$T/$name.$mode.$pt.out"
    done
    if ! diff -q "$T/$name.addressed.$pt.out" "$T/$name.broadcast.$pt.out" >/dev/null 2>&1; then
      echo "DIFF  $sp  tap=$pt"
      diff "$T/$name.addressed.$pt.out" "$T/$name.broadcast.$pt.out" | head -8
      diffs=$((diffs+1))
    fi
  done
done
echo "widgets swept, differing runs: $diffs"
