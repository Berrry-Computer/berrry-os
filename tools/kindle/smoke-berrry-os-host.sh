#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
RUNNER="$ARTIFACT_DIR/berrry-js-runner-host"
JS_ROOT="$ROOT/vibe/android/eink/minimal_phone"
STDLIB="$JS_ROOT/lib/_stdlib.js"
FONT="$ROOT/testbed/fonts/default.ttf"
SMOKE_DIR="$ARTIFACT_DIR/berrry-os-host-smoke"
STATE_DIR="$SMOKE_DIR/state"
LOG_DIR="$SMOKE_DIR/logs"
SMOKE_ROOT="$SMOKE_DIR/root"

fail() {
  echo "[host-smoke] FAIL: $*" >&2
  exit 1
}

expect_log() {
  log="$1"
  needle="$2"
  if ! grep -F "$needle" "$log" >/dev/null 2>&1; then
    echo "[host-smoke] missing '$needle' in $log" >&2
    tail -n 80 "$log" >&2 || true
    exit 1
  fi
}

expect_file() {
  file="$1"
  needle="$2"
  if ! grep -F "$needle" "$file" >/dev/null 2>&1; then
    echo "[host-smoke] missing '$needle' in $file" >&2
    cat "$file" >&2 || true
    exit 1
  fi
}

run_runner() {
  name="$1"
  state_key="$2"
  widget="$3"
  shift 3
  log="$LOG_DIR/$name.log"
  "$RUNNER" \
    --stdlib "$STDLIB" \
    --module-root "$JS_ROOT" \
    --font "$FONT" \
    --w 600 \
    --h 800 \
    --out-pgm "$LOG_DIR/$name.pgm" \
    --state "$STATE_DIR/$state_key.json" \
    "$@" \
    "$widget" > "$log" 2>&1
  expect_log "$log" "render ok"
  echo "$log"
}

run_smoke_runner() {
  name="$1"
  state_key="$2"
  widget="$3"
  shift 3
  log="$LOG_DIR/$name.log"
  "$RUNNER" \
    --stdlib "$STDLIB" \
    --module-root "$SMOKE_ROOT" \
    --font "$FONT" \
    --w 600 \
    --h 800 \
    --out-pgm "$LOG_DIR/$name.pgm" \
    --state "$STATE_DIR/$state_key.json" \
    "$@" \
    "$widget" > "$log" 2>&1
  expect_log "$log" "render ok"
  echo "$log"
}

"$ROOT/tools/kindle/build-berrry-js-runner.sh" host >/dev/null

case "$SMOKE_DIR" in
  "$ARTIFACT_DIR"/berrry-os-host-smoke)
    rm -rf "$SMOKE_DIR"
    ;;
  *)
    fail "refusing to clean unexpected smoke dir: $SMOKE_DIR"
    ;;
esac

mkdir -p \
  "$STATE_DIR" \
  "$LOG_DIR" \
  "$SMOKE_ROOT/apps/smoke/parent@full" \
  "$SMOKE_ROOT/apps/smoke/keymap@full" \
  "$SMOKE_ROOT/apps/smoke/fontmono@full" \
  "$SMOKE_ROOT/apps/smoke/platformapi@full" \
  "$SMOKE_ROOT/apps/smoke/press@full" \
  "$SMOKE_ROOT/apps/smoke/dragparent@full" \
  "$SMOKE_ROOT/widgets/smoke/dragchild@small" \
  "$SMOKE_ROOT/widgets/smoke/child@small"

cat > "$SMOKE_ROOT/apps/smoke/parent@full/index.js" <<'JS'
module.exports = {
  render: function(ctx, env) {
    env.render('smoke.child@small()', { x: 0, y: 0, w: env.w, h: env.h });
    env.hitZone(0, 0, env.w, env.h, 'inc');
  }
};
JS

cat > "$SMOKE_ROOT/widgets/smoke/child@small/index.js" <<'JS'
module.exports = {
  init: function(env) {
    if (env.state.n == null) env.state.n = 0;
  },
  render: function(ctx, env) {
    if (env.input && env.input.hit === 'inc') env.state.n = (env.state.n || 0) + 1;
    ctx.setColor(0);
    ctx.setFont(24);
    ctx.fillText('child=' + (env.state.n || 0), 20, 40);
  }
};
JS

cat > "$SMOKE_ROOT/apps/smoke/keymap@full/index.js" <<'JS'
module.exports = {
  init: function(env) {
    if (!env.state.keys) env.state.keys = [];
    if (!env.state.texts) env.state.texts = [];
  },
  render: function(ctx, env) {
    if (env.input && env.input.hit) {
      if (env.input.key) env.state.keys.push(env.input.key);
      if (env.input.text) env.state.texts.push(env.input.text);
      if (env.input.rawText) env.state.rawText = env.input.rawText;
    }
    ctx.setColor(0);
    ctx.setFont(24);
    ctx.fillText('keys=' + env.state.keys.length, 20, 40);
    ctx.fillText('texts=' + env.state.texts.length, 20, 70);
  }
};
JS

cat > "$SMOKE_ROOT/apps/smoke/fontmono@full/index.js" <<'JS'
module.exports = {
  render: function(ctx, env) {
    ctx.setFont(24, 'mono');
    env.state.iWidth = ctx.measureText('i').width;
    env.state.wWidth = ctx.measureText('W').width;
    env.state.monoEqual = env.state.iWidth === env.state.wWidth;
    ctx.setColor(0);
    ctx.fillText('mono=' + env.state.iWidth + '/' + env.state.wWidth, 20, 40);
  }
};
JS

printf '%s' '{"ok": true, "name": "berrry"}' > "$SMOKE_ROOT/smoke-http.json"

# 4x2 8-bit grayscale PNG, left column black -> right column white.
printf '%s' 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACAQAAAABX00DOAAAADElEQVQI12NgYPgAAAD0APHzap6dAAAAAElFTkSuQmCC' \
  | openssl base64 -d -A > "$SMOKE_ROOT/smoke-image.png"

cat > "$SMOKE_ROOT/apps/smoke/platformapi@full/index.js" <<JS
module.exports = {
  init: function(env) {
    var img = '$SMOKE_ROOT/smoke-image.png';
    env.state.spec = env.spec;
    env.state.hasHttp = typeof env.http === 'function';
    env.state.batteryNum = typeof env.system.battery === 'number';
    env.state.clipSet = env.clipboard.set('smoke clip');
    env.state.clipGet = env.clipboard.get();
    env.state.info = env.imageInfo(img);
    var luma = env.imageLuma(img);
    env.state.lumaLen = luma ? luma.data.length : null;
    env.state.lumaFirst = luma ? luma.data[0] : null;
    env.state.lumaLast = luma ? luma.data[luma.data.length - 1] : null;
    var rgba = env.imagePixels(img, { format: 'rgba' });
    env.state.rgbaLen = rgba ? rgba.data.length : null;
    env.state.rgbaFormat = rgba ? rgba.format : null;
    env.state.missing = env.imageInfo('/no/such/file.png');
    // Two-arg form: slot 1 is the callback, not an options object. Uses
    // file:// so the test stays hermetic while still going through curl.
    env.http('file://$SMOKE_ROOT/smoke-http.json', function (res) {
      env.state.httpBodyLen = res.body ? res.body.length : 0;
      env.state.httpJsonOk = !!(res.json && res.json.ok === true);
      env.state.httpJsonName = res.json ? res.json.name : null;
    });
  },
  render: function(ctx, env) {
    env.state.drawn = env.image('$SMOKE_ROOT/smoke-image.png', 20, 20, 200, 100, { dither: 'bayer', levels: 4 });
    ctx.setColor(0);
    ctx.setFont(24);
    ctx.fillText('api', 20, 140);
  }
};
JS

cat > "$SMOKE_ROOT/apps/smoke/press@full/index.js" <<'JS'
module.exports = {
  init: function(env) {
    if (env.state.hitCount == null) env.state.hitCount = 0;
    if (env.state.pressedSeen == null) env.state.pressedSeen = false;
  },
  render: function(ctx, env) {
    if (env.input && env.input.hit === 'press_btn') env.state.hitCount += 1;
    if (env.input && env.input.pressed === 'press_btn') env.state.pressedSeen = true;
    ctx.setColor(0);
    ctx.setFont(24);
    drawButton(ctx, env, 'Press', 100, 100, 200, 96, 'press_btn', {
      pressed: env.input && env.input.pressed === 'press_btn'
    });
    ctx.fillText('hits=' + env.state.hitCount, 100, 240);
  }
};
JS

cat > "$SMOKE_ROOT/apps/smoke/dragparent@full/index.js" <<'JS'
module.exports = {
  render: function(ctx, env) {
    env.render('smoke.dragchild@small()', { x: 50, y: 60, w: 200, h: 200 });
    ctx.setColor(0);
    ctx.setFont(24);
    ctx.fillText('drag parent', 20, 40);
  }
};
JS

cat > "$SMOKE_ROOT/widgets/smoke/dragchild@small/index.js" <<'JS'
module.exports = {
  init: function(env) {
    if (env.state.activeCount == null) env.state.activeCount = 0;
    if (env.state.endedCount == null) env.state.endedCount = 0;
  },
  render: function(ctx, env) {
    var d = env.input && env.input.drag;
    if (d && d.active) {
      env.state.activeCount += 1;
      env.state.activeStartX = d.startX;
      env.state.activeStartY = d.startY;
      env.state.activeX = d.x;
      env.state.activeY = d.y;
    }
    if (d && d.ended) {
      env.state.endedCount += 1;
      env.state.endedStartX = d.startX;
      env.state.endedStartY = d.startY;
      env.state.endedX = d.x;
      env.state.endedY = d.y;
    }
    ctx.setColor(0);
    ctx.setFont(18);
    ctx.fillText('drag=' + env.state.activeCount + '/' + env.state.endedCount, 10, 25);
  }
};
JS

HOME="$JS_ROOT/apps/system/home_launcher@full+scroll__columns~int/index.js"
NOTES="$JS_ROOT/apps/productivity/notes@full/index.js"
TERMINAL="$JS_ROOT/apps/system/terminal@full/index.js"
KEYBOARD="$JS_ROOT/controls/input/keyboard@medium/index.js"
PARENT="$SMOKE_ROOT/apps/smoke/parent@full/index.js"
KEYMAP="$SMOKE_ROOT/apps/smoke/keymap@full/index.js"
FONTMONO="$SMOKE_ROOT/apps/smoke/fontmono@full/index.js"
PRESS="$SMOKE_ROOT/apps/smoke/press@full/index.js"
PLATFORMAPI="$SMOKE_ROOT/apps/smoke/platformapi@full/index.js"
DRAGPARENT="$SMOKE_ROOT/apps/smoke/dragparent@full/index.js"

# Tiles are sorted by label, so Clock's hit id moves whenever an app is added:
# render home once and read Clock's index from the saved list.
run_runner route-home home "$HOME" > /dev/null
clock_tile="$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).apps; const i=a.map(x=>x.spec).indexOf("app.clock@full()"); if (i<0) process.exit(1); console.log(i)' "$STATE_DIR/home.json")" \
  || fail "no Clock tile in $STATE_DIR/home.json"
log="$(run_runner route-open home "$HOME" --hit-seq "app:$clock_tile")"
expect_log "$log" "navigate=app.clock@full()"
expect_file "$STATE_DIR/home.routes.json" "\"active\""
expect_file "$STATE_DIR/home.routes.json" "app.clock@full()"

log="$(run_runner route-restore home "$HOME")"
expect_log "$log" "route_restore=app.clock@full() stack=1"

log="$(run_runner route-back home "$HOME" --hit back_btn)"
expect_log "$log" "back_path="
expect_log "$log" "home_launcher"
expect_file "$STATE_DIR/home.routes.json" "app.home.launcher@full+scroll"

run_smoke_runner child-initial parent "$PARENT" >/dev/null
expect_file "$STATE_DIR/parent.children.json" "\"n\": 0"
cat > "$STATE_DIR/parent.children.json" <<'JSON'
{
  "smoke.child@small()|{}": {
    "n": 7
  }
}
JSON
run_smoke_runner child-restore parent "$PARENT" >/dev/null
expect_file "$STATE_DIR/parent.children.json" "\"n\": 7"

run_smoke_runner keymap keymap "$KEYMAP" \
  --hit-seq kbd:tab,kbd:shift,kbd:delete,kbd:ctrl,kbd:ctrl-c,kbd:symbols,kbd:abc,kbd:A,kbd:!,kbd:space,kbd:backspace,kbd:enter,kbd:escape,kbd:hide,kbd:joy >/dev/null
expect_file "$STATE_DIR/keymap.json" "\"Tab\""
expect_file "$STATE_DIR/keymap.json" "\"Delete\""
expect_file "$STATE_DIR/keymap.json" "\"Control\""
expect_file "$STATE_DIR/keymap.json" "\"Backspace\""
expect_file "$STATE_DIR/keymap.json" "\"Enter\""
expect_file "$STATE_DIR/keymap.json" "\"Escape\""
expect_file "$STATE_DIR/keymap.json" "\"A\""
expect_file "$STATE_DIR/keymap.json" "\"!\""
if grep -F '"shift"' "$STATE_DIR/keymap.json" >/dev/null 2>&1 ||
   grep -F '"symbols"' "$STATE_DIR/keymap.json" >/dev/null 2>&1 ||
   grep -F '"abc"' "$STATE_DIR/keymap.json" >/dev/null 2>&1 ||
   grep -F '"ctrl"' "$STATE_DIR/keymap.json" >/dev/null 2>&1 ||
   grep -F '"hide"' "$STATE_DIR/keymap.json" >/dev/null 2>&1 ||
   grep -F '"joy"' "$STATE_DIR/keymap.json" >/dev/null 2>&1; then
  cat "$STATE_DIR/keymap.json" >&2 || true
  fail "keyboard control hits leaked as text"
fi

log="$(run_runner keyboard-symbols keyboard "$KEYBOARD" --hit kbd:symbols)"
expect_log "$log" "hit_zones=41"
log="$(run_runner keyboard-abc keyboard "$KEYBOARD" --hit kbd:abc)"
# ABC and 123 layers use the same key count per row, so zone counts must match.
expect_log "$log" "hit_zones=41"

run_smoke_runner font-mono fontmono "$FONTMONO" >/dev/null
expect_file "$STATE_DIR/fontmono.json" "\"monoEqual\": true"

# Platform API parity with Android: spec, clipboard, images, http binding.
run_smoke_runner platform-api platformapi "$PLATFORMAPI" >/dev/null
expect_file "$STATE_DIR/platformapi.json" "\"hasHttp\": true"
expect_file "$STATE_DIR/platformapi.json" "\"batteryNum\": true"
expect_file "$STATE_DIR/platformapi.json" "\"clipSet\": true"
expect_file "$STATE_DIR/platformapi.json" "\"clipGet\": \"smoke clip\""
expect_file "$STATE_DIR/platformapi.json" "\"width\": 4"
expect_file "$STATE_DIR/platformapi.json" "\"height\": 2"
expect_file "$STATE_DIR/platformapi.json" "\"lumaLen\": 8"
expect_file "$STATE_DIR/platformapi.json" "\"lumaFirst\": 0"
expect_file "$STATE_DIR/platformapi.json" "\"lumaLast\": 255"
expect_file "$STATE_DIR/platformapi.json" "\"rgbaLen\": 32"
expect_file "$STATE_DIR/platformapi.json" "\"rgbaFormat\": \"rgba\""
expect_file "$STATE_DIR/platformapi.json" "\"missing\": null"
expect_file "$STATE_DIR/platformapi.json" "\"drawn\": true"
expect_file "$STATE_DIR/platformapi.json" "\"httpJsonOk\": true"
expect_file "$STATE_DIR/platformapi.json" "\"httpJsonName\": \"berrry\""

# Kindle size on purpose: at 600x800 the stdlib treats the screen as the
# Minimal Phone, whose reported cutout is phantom, and uiScreenCutout() is
# null by design there (see uiIsPhantomCutoutDevice). Later --w/--h win.
BERRRY_SCREEN_CORNER_RADIUS=132 BERRRY_SCREEN_SAFE_INSETS=7,126,11,19 \
  BERRRY_SCREEN_CUTOUT=454,0,570,126 \
  run_smoke_runner screen-geometry screen-geometry app/testbed/fixtures/screen_geometry.js \
    --w 1236 --h 1648 >/dev/null
expect_file "$STATE_DIR/screen-geometry.json" "\"corner\": 132"
expect_file "$STATE_DIR/screen-geometry.json" "\"headerTop\": 132"
expect_file "$STATE_DIR/screen-geometry.json" "\"footerX\": 132"
expect_file "$STATE_DIR/screen-geometry.json" "\"footerBottom\": 43"
expect_file "$STATE_DIR/screen-geometry.json" "\"safeTop\": 126"
expect_file "$STATE_DIR/screen-geometry.json" "\"safeBottom\": 19"
expect_file "$STATE_DIR/screen-geometry.json" "\"cutoutLeft\": 454"
expect_file "$STATE_DIR/screen-geometry.json" "\"cutoutRight\": 570"
expect_file "$STATE_DIR/screen-geometry.json" "\"topLeftAt24\": 57"

log="$(run_smoke_runner drag-child drag "$DRAGPARENT" --drag 70,90:140,160)"
expect_log "$log" "input_drag=70,90:140,160"
expect_log "$log" "interactive_drag_end"
expect_file "$STATE_DIR/drag.children.json" "\"activeCount\": 1"
expect_file "$STATE_DIR/drag.children.json" "\"endedCount\": 1"
expect_file "$STATE_DIR/drag.children.json" "\"activeStartX\": 20"
expect_file "$STATE_DIR/drag.children.json" "\"activeStartY\": 30"
expect_file "$STATE_DIR/drag.children.json" "\"activeX\": 90"
expect_file "$STATE_DIR/drag.children.json" "\"activeY\": 100"
expect_file "$STATE_DIR/drag.children.json" "\"endedStartX\": 20"
expect_file "$STATE_DIR/drag.children.json" "\"endedStartY\": 30"
expect_file "$STATE_DIR/drag.children.json" "\"endedX\": 90"
expect_file "$STATE_DIR/drag.children.json" "\"endedY\": 100"

log="$(run_smoke_runner press-feedback press "$PRESS" --press 120,120)"
expect_log "$log" "input_press=120,120 hit=press_btn"
expect_file "$STATE_DIR/press.json" "\"hitCount\": 0"
expect_file "$STATE_DIR/press.json" "\"pressedSeen\": true"

log="$(run_runner notes-escape notes "$NOTES" --hit-seq kbd:h,kbd:i,kbd:escape)"
expect_log "$log" "back_empty=1"
expect_file "$STATE_DIR/notes.json" "\"activeId\": null"

# (The home "Add note" quick action went away with the Digest page in
# 8818d3f0; notes' own half of the hand-off is still checked below.)
log="$(run_runner notes-quick-add notes-quick-add "$NOTES" \
  --cache-shared '{"notes.addRequest":{"title":"New note","body":""}}')"
expect_file "$STATE_DIR/notes-quick-add.json" "\"title\": \"New note\""
# id 1 is the starter note Notes seeds on first run.
expect_file "$STATE_DIR/notes-quick-add.json" "\"activeId\": 2"
expect_file "$STATE_DIR/notes-quick-add.json" "\"keyboardOpen\": true"
expect_log "$log" "hit_zones=45"

log="$(run_runner notes-quick-add-hide notes-quick-add-hide "$NOTES" \
  --cache-shared '{"notes.addRequest":{"title":"New note","body":""}}' --hit kbd:hide)"
expect_file "$STATE_DIR/notes-quick-add-hide.json" "\"keyboardOpen\": false"
expect_log "$log" "hit_zones=4"

log="$(run_runner terminal-start terminal "$TERMINAL")"
expect_log "$log" "term_start id=0 ok=1"
expect_file "$STATE_DIR/terminal.json" "\"tabCount\""

log="$(run_runner terminal-keyboard terminal "$TERMINAL" --hit keyboard_btn)"
expect_log "$log" "input_hit=keyboard_btn"
# 41 keyboard keys + Back, New Tab, Keyboard, and Info header zones.
expect_log "$log" "hit_zones=45"

log="$(run_runner terminal-keyboard-symbols terminal "$TERMINAL" --hit kbd:symbols)"
expect_log "$log" "input_hit=kbd:symbols"
expect_log "$log" "hit_zones=45"

log="$(run_runner terminal-keyboard-abc terminal "$TERMINAL" --hit kbd:abc)"
expect_log "$log" "input_hit=kbd:abc"
expect_log "$log" "hit_zones=45"

printf '{"page":0}\n' > "$STATE_DIR/home.json"
log="$(run_runner home-swipe home "$HOME" --swipe left)"
expect_log "$log" "interactive_swipe=left"
expect_file "$STATE_DIR/home.json" "\"page\": 1"

printf '{"page":0}\n' > "$STATE_DIR/home.json"
log="$(run_runner home-drag-page home "$HOME" --drag 450,400:150,410)"
expect_log "$log" "input_drag=450,400:150,410"
expect_file "$STATE_DIR/home.json" "\"page\": 1"

if ls "$STATE_DIR"/*.tmp.* >/dev/null 2>&1; then
  ls -l "$STATE_DIR"/*.tmp.* >&2
  fail "atomic temp files left behind"
fi

"$ROOT/tools/kindle/audit-renderer-api.sh" >/dev/null

echo "[host-smoke] PASS route restore/back, child state, keymap, drag, notes quick-add/keyboard, terminal PTY, terminal keyboard modes, swipe, home drag, platform api, renderer audit"
