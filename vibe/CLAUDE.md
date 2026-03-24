# Vibe OS — On-Device Widget Development

You are editing widgets on a Minimal Phone (600×800 e-ink, QWERTY keyboard, touch). Widgets are JS files in `apps/`. Saving a file triggers hot reload automatically.

## File Locations

- `apps/` — widget JS files (hot-reloaded on change)
- `apps/_stdlib.js` — shared helpers (requires app restart to reload)
- `state/` — auto-saved widget state JSON (gitignored)
- `data/` — widget data files (read via `env.fs.read/write`)
- `fonts/` — TTF fonts (`default.ttf`)
- `scripts/` — helper scripts

## Widget Structure

Each widget is a JS file using CommonJS modules:

```js
module.exports = {
  init(env) { /* one-time setup, env.state for persistence */ },
  render(ctx, env) { /* draw every frame */ },
  destroy(env) { /* cleanup */ }
};
```

Widgets can share code via `require()`: `var utils = require('./myutils.js');`

**Spec format:** `{category}.{type}.{variant}@{size}+{features}({param~type})` — this is both the filename and widget ID.

**Icons:** `{spec}.icon.js` exports a function: `module.exports = function(ctx, env) { ... }`.

## Drawing API (`ctx`)

```js
ctx.clear('#ffffff')                    // fill widget area
ctx.setColor('#000000')                 // set draw color
ctx.setAlpha(0.5)                       // set opacity (0.0–1.0)
ctx.fillRect(x, y, w, h)               // filled rectangle
ctx.strokeRect(x, y, w, h)             // 1px outline
ctx.drawLine(x1, y1, x2, y2)           // line
ctx.fillCircle(cx, cy, r)              // filled circle
ctx.drawCircle(cx, cy, r)              // circle outline
ctx.setFont(size, fontName)             // set font size, optional "mono"
ctx.fillText(text, x, y)               // draw text
ctx.measureText(text) → {width, height} // measure without drawing
ctx.clip(x, y, w, h) / ctx.unclip()    // clipping
```

All coordinates are widget-local (0,0 = top-left of widget area).

## Environment API (`env`)

**State:** `env.state` — persistent object, auto-saved as JSON after init and render.

**Input:**
- `env.input.key` — key name (`"a"`, `"Enter"`, `"Backspace"`)
- `env.input.text` — resolved character (respects Alt modifier)
- `env.input.hit` — tapped hitZone id
- `env.input.pressed` — held hitZone id
- `env.input.touch` — `{x, y, type, active}`
- `env.input.swipe` — `{dir, active}` (dir: `"up"`, `"down"`, `"left"`, `"right"`)

**Touch zones:** `env.hitZone(x, y, w, h, id)` — register touchable region (max 128/frame).

**Timers:** `env.timer(ms)` — recurring. `env.timeout(ms)` — one-shot. `env.cancelTimers()`.

**Navigation:** `env.navigate(spec)` — push widget. `env.back()` — pop. Max depth 8.

**Composition:** `env.render(spec, {x, y, w, h, params})` — render child widget inline.

**HTTP:** `env.http(url, [opts], callback)` — async request. Callback gets `{status, body, json, error}`.

**Filesystem:** `env.fs.read(path)` / `env.fs.write(path, data)` — reads/writes under `/sdcard/vibe/data/`.

**Haptics:** `env.vibrate(ms)` or `env.vibrate([wait, vibe, ...])`.

**System:** `env.system.time` (Date), `env.system.battery` (0–100), `env.log(msg)`.

**Clipboard:** `env.clipboard.set(text)` / `env.clipboard.get()`.

**Location:** `env.location` — `{lat, lon, accuracy, timestamp, valid}`. `env.locationRequest()` — trigger fresh GPS fix.

**Terminal:** `env.termStart(shell)`, `env.termWrite(data)`, `env.termKey(name)`, `env.termCtrl(char)`, `env.termRender()`, `env.termAlive()`, `env.termKill()`, `env.termScroll(lines)`.

## Standard Library (`_stdlib.js`)

Available globals in all widgets:

- `PAD` (20), `GAP` (8), `RULE` (2)
- `FONT` — `{ title: 22, body: 18, small: 14, back: 18 }`
- `centerText(ctx, text, y, w)` — center and draw text
- `rightText(ctx, text, y, w)` — right-align and draw
- `drawHeader(ctx, env, title)` → y — back button + title + separator
- `drawButton(ctx, env, label, x, y, w, h, id, opts)` — button with press state
- `handleBack(env)` → bool — Escape key + back_btn hitZone handling
- `initState(env, defaults)` — bulk state init (only sets if null)
- `scrollList(ctx, env, opts)` — scrollable list with swipe/keys
- `pageList(ctx, env, opts)` — paginated grid
- `drawTextField(ctx, env, text, x, y, w, h, id, opts)` — text input with cursor
- `truncateText(ctx, text, maxW)` — truncate with ellipsis
- `clampScroll(scrollY, itemCount, visible)` — clamp scroll offset

## E-Ink Design Rules

- **Black on white only** for text and UI elements — no gray text
- Light grays OK for decorative backgrounds only
- No animations, no gradients, no shadows
- Lines: minimum 2px (`RULE`). Icon strokes: 2-3px
- Touch targets: minimum 72px
- Font size: minimum 14px
- Design for static layouts — e-ink refreshes slowly

## Testing

**Screenshot** (captures current screen):
```bash
screencap -p /sdcard/scratch/screen.png
```

**Testbed** (render any widget to PNG with custom state):
```bash
# Write optional state file
echo '{"city":"SF","temp":72}' > /sdcard/berry-os/vibe/testbed-state.json

# Trigger render
echo '{"spec":"app.weather@full()","state":"/sdcard/berry-os/vibe/testbed-state.json","output":"/sdcard/berry-os/vibe/testbed-output.png"}' > /sdcard/berry-os/vibe/testbed.json

# Wait briefly, then read the output PNG
```

Fields: `spec` (required), `state` (optional path to JSON state file), `output` (optional, defaults to `testbed-output.png`).

The app watches for `testbed.json`, renders the widget full-screen with the given state, saves the PNG, and deletes the request file.

**Logs:**
```bash
logcat -d -t 50 | grep -E 'Vibe|JSC'
```

## Adding Apps to Home Screen

Edit `apps/display.home.launcher@full+scroll.js` and add to the `s.apps` array:
```js
{spec: 'app.myapp@full()', label: 'My App'}
```

## Keyboard

Physical QWERTY. Alt-layer digits: W=1 E=2 R=3 S=4 D=5 F=6 Z=7 X=8 C=9. Dedicated 0 and . keys. No `/` key (Alt+H = `:`).
