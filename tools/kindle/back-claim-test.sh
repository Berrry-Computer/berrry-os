#!/bin/sh
# Asserts the Back/Escape contract: an UNCLAIMED Back pops the nav stack, a
# CLAIMED one changes the widget's own view and leaves the stack alone. This is
# what catches a mis-marked interceptor -- a widget that forgot claimed() pops
# the screen out from under its own sub-view dismissal.
set -eu
cd "$(dirname "$0")/../.."
R=tools/kindle/artifacts/berrry-js-runner-host
JS=vibe/android/eink/minimal_phone
T="${BERRRY_BACK_DIR:-${TMPDIR:-/tmp}/berrry-back}"
mkdir -p "$T"

chk() {
  want_pop="$1"; want_view="$2"; name="$3"; f="$4"; shift 4
  rm -f "$T/cl.json" "$T/cl.routes.json"
  out=$("$R" "$f" --stdlib "$JS/lib/_stdlib.js" --module-root "$JS" \
        --font testbed/fonts/default.ttf --w 1236 --h 1648 --state "$T/cl.json" "$@" 2>&1)
  pop=$(printf '%s' "$out" | grep -c 'back_empty=1\|back=1' || true)
  view=$(python3 -c "
import json
try: print(json.load(open('$T/cl.json')).get('view','-'))
except Exception: print('-')")
  if [ "$pop" = "$want_pop" ] && [ "$view" = "$want_view" ]; then
    printf 'ok    %-44s pop=%s view=%s\n' "$name" "$pop" "$view"
  else
    printf 'FAIL  %-44s pop=%s view=%s (want pop=%s view=%s)\n' \
      "$name" "$pop" "$view" "$want_pop" "$want_view"; exit 1
  fi
}

chk 1 weather "root + Escape -> pops"        "$JS/apps/internet/weather@full/index.js" --hit kbd:escape
chk 0 list    "enter list view"              "$JS/apps/internet/weather@full/index.js" --hit list_btn
chk 0 weather "list + Escape -> claims"      "$JS/apps/internet/weather@full/index.js" --hit-seq list_btn,kbd:escape
echo "back/escape contract holds"
