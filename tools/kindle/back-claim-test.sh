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
  view=$(node -e '
let v="-";
try { const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if ("view" in d) v=d.view; } catch {}
console.log(v === null ? "None" : String(v))' "$T/cl.json")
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

# The Back CHEVRON, not just the Escape key. It is the only Back most taps ever
# use, and it was invisible to the runtime until drawHeader registered it as a
# real 'back_btn' zone -- backPressed() hit-tested it in JS, so a widget that
# never called handleBack() had a dead button.
chk 1 weather "root + back_btn tap -> pops"  "$JS/apps/internet/weather@full/index.js" --tap 30,25
chk 0 weather "list + back_btn tap -> claims" "$JS/apps/internet/weather@full/index.js" --hit-seq list_btn,back_btn

# UNCONVERTED widgets (no onInput of their own). They cannot pop for themselves
# since handleBack() stopped calling env.back(), so the runtime's default is the
# only thing standing between them and a dead Back.
chk 1 -       "unconverted + Escape -> pops"  "$JS/apps/fun/matchbingo@full/index.js" --hit kbd:escape
chk 1 -       "unconverted + back tap -> pops" "$JS/apps/media/chords@full/index.js" --tap 30,25
# Radio has bespoke receiver-faceplate chrome rather than drawHeader(). Its
# drawn chevron still has to publish the canonical zone or addressed dispatch
# drops the tap without ever waking the legacy render-time handler.
chk 1 -       "custom radio Escape -> pops"   "$JS/controls/input/radio@full/index.js" --hit kbd:escape
chk 1 -       "custom radio Back tap -> pops"  "$JS/controls/input/radio@full/index.js" --tap 60,55

# ONCE, not twice. modal_host detected Back and called env.back() itself, which
# double-pops now that an unclaimed Back also pops -- it was the only widget in
# the tree that did, and the count is the only thing that shows it.
chk 1 -       "modal_host + Escape -> pops once" "$JS/apps/system/modal_host@full/index.js" --hit kbd:escape

# THE BATCH PATH, which is the only one a real finger takes. --hit/--tap/
# --hit-seq all inject through the single-event path, so for a month every gate
# above passed while Back was dead on the device: dispatch_input_batch ran
# onInput and then went straight to handle_pending_navigation without ever
# applying the back-by-default rule. Found by tapping Back on a Kindle and
# watching the stack not move (reader, 7 taps, no back_path in the report).
chk 1 weather "batch: root + back_btn -> pops"    "$JS/apps/internet/weather@full/index.js" --batch-hit back_btn
# Both events in ONE batch: enter the list, then Back. weather's init forces
# view='weather', so the sub-view cannot be seeded -- it has to be entered by an
# event in the same run, which is also the more honest shape (a burst of taps
# from the panel arrives exactly like this).
chk 0 weather "batch: claimed back -> no pop"     "$JS/apps/internet/weather@full/index.js" --batch-hit list_btn,back_btn
chk 1 -       "batch: converted child + back"     "$JS/widgets/view/reader_book@full/index.js" --batch-hit back_btn
echo "back/escape contract holds"
