# Berrry OS

Native canvas-based widget OS for the Minimal Phone (600x800 e-ink, QWERTY keyboard, touch screen).

## Stack

```
NativeActivity (C)
  └── ANativeWindow → direct pixel buffer (600x800)
  └── QuickJS (shared engine/*.c, hosted by hosts/android/jni/host_android.c)
  └── AInputQueue → keyboard + touch events
  └── stb_truetype → font rendering
  └── inotify → hot reload on file changes
```

No JVM. No browser. No DOM/CSS. One pixel buffer, all JS.

## Everything is a Widget

There is no "home screen" or "app" as a special concept. Everything is a widget. Widgets can render other widgets. The home screen is just a widget that renders a stack of other widgets.

### Boot

```
/sdcard/vibe/boot
```

One line text file containing the root widget spec to load on startup:

```
display.home.launcher@full+scroll(columns~int)
```

Change this to boot directly into any widget. Want a dedicated pomodoro device? Set boot to `interactive.timer.pomodoro@full+controls(duration~int)`.

## Widget Spec as Filename

The filename encodes everything needed to generate and instantiate a widget. No separate metadata files.

### Format

```
{category}.{type}.{variant}@{size}+{features}({param_types}).js
```

| Part | Purpose | Example |
|------|---------|---------|
| `category.type.variant` | What to generate | `interactive.timer.pomodoro` |
| `@size` | Layout hint | `@small` `@medium` `@large` `@full` |
| `+feature` | Generation capabilities | `+controls` `+sound` `+markdown` |
| `(name~type,...)` | Runtime parameter interface | `(duration~int,sessions~int)` |

Only `category.type` is required. Everything else is optional.

### Sizes

| Size | Height | Use |
|------|--------|-----|
| `small` | 80px | Status line, clock, battery |
| `medium` | 160px | Todo summary, weather |
| `large` | 320px | Notes, message list |
| `full` | 800px (entire screen) | Editor, reader, calculator |

### Parameter Types

| Type | Meaning |
|------|---------|
| `str` | String |
| `int` | Integer |
| `num` | Decimal |
| `bool` | Boolean |
| `strs` | String array |
| `ints` | Integer array |

### Examples

```
display.clock@small(format~str).js
display.clock.analog@small(format~str,showDate~bool).js
display.weather.forecast@medium+hourly(city~str,unit~str,days~int).js
input.todos.checklist@medium+checkboxes(title~str,filter~str).js
input.notes.editor@full+markdown+autosave(title~str).js
interactive.calculator@full+history+scientific().js
interactive.timer.pomodoro@medium+controls+sound(duration~int,sessions~int).js
content.reader@full+pagination+bookmarks(fontSize~int).js
feedback.progress.bar@small(label~str,value~int,max~int).js
media.player.audio@medium+controls+playlist(shuffle~bool).js
```

### Categories

| Category | Purpose |
|----------|---------|
| `display` | Show information (clock, weather, calendar) |
| `input` | User data entry (lists, notes, forms) |
| `interactive` | User actions (timer, player, calculator) |
| `feedback` | System responses (progress, loading, alerts) |
| `media` | Rich content (images, audio, video) |
| `content` | Educational/informational (articles, reader) |

## Widget .js Format

```js
export default {
  name: "pomodoro",

  // defaults for typed params
  params: {
    duration: { type: "int", default: 25 },
    sessions: { type: "int", default: 4 },
  },

  // called once on mount
  init(env) {
    env.timer(1000)
  },

  // called on every event (key, tap, swipe, timer)
  render(ctx, env) {
    ctx.clear("#fff")
    ctx.setColor("#000")
    ctx.setFont(32)
    ctx.fillText(env.state.remaining + "s", 20, 40)
  },

  // called on unmount
  destroy(env) {},
}
```

## Drawing API (ctx)

Mapped from QuickJS to C functions (engine/canvas.c, engine/raster.c) that write directly to the pixel buffer.

```js
ctx.clear(color)
ctx.setColor(hex)               // "#000" or "#ff0000"
ctx.setAlpha(0..1)

// shapes
ctx.fillRect(x, y, w, h)
ctx.strokeRect(x, y, w, h)
ctx.drawLine(x1, y1, x2, y2)
ctx.drawCircle(cx, cy, r)
ctx.fillCircle(cx, cy, r)

// text
ctx.setFont(size)
ctx.fillText(str, x, y)
ctx.measureText(str)            // → { w, h }

// images
ctx.loadImage(path)             // → id
ctx.drawImage(id, x, y, w, h)

// clipping
ctx.clip(x, y, w, h)
ctx.unclip()
```

## Environment API (env)

```js
env.x, env.y, env.w, env.h     // assigned rect

// input (current event, null if not relevant)
env.input.key                   // "a", "Enter", "Backspace", null
env.input.touch                 // { x, y, type: "tap"|"hold" } | null
env.input.swipe                 // { dir: "up"|"down"|"left"|"right" } | null
env.input.text                  // current text input buffer
env.input.hit                   // hit zone id (see below)

// state (auto-persisted per widget instance)
env.state                       // {}

// runtime param values
env.params                      // { duration: 25, sessions: 4 }

// system
env.system.time                 // Date
env.system.battery              // 0-100
env.system.wifi                 // "NetworkName" | null
env.system.notify(msg)
env.system.vibrate(ms)

// navigation
env.navigate(spec)              // go full screen into a widget
env.back()                      // return to parent

// scheduling
env.timer(ms)                   // re-render every ms
env.timeout(ms)                 // re-render once after ms
env.cancelTimers()

// inter-widget communication
env.emit(event, data)
env.on(event, callback)

// composition — render child widgets
env.render(widgetSpec, {
  x, y, w, h,                  // rect to render into
  values: {},                   // runtime param values
  id: "unique-id",              // for state isolation
})

// touch hit zones
env.hitZone(x, y, w, h, id)    // register a tap target
                                // matched via env.input.hit

// persistence
env.fs.read(path)               // read from /sdcard/vibe/data/
env.fs.write(path, data)        // write to /sdcard/vibe/data/

// network
env.fetch(url)                  // HTTP request

// WASM
env.wasm(path)                  // load from /sdcard/vibe/wasm/

// generation
env.generate(description)       // AI generates a new widget, returns spec
```

## Composition

Any widget can embed other widgets via `env.render()`. The runtime handles:

- Loading child .js from `apps/` by spec name
- Clipping ctx to the assigned rect
- Routing input events to the correct child (touch hit testing, focus)
- State isolation (each instance gets its own `state/` file keyed by id)
- Lifecycle management (init/destroy on mount/unmount)

### Home is a Widget

```js
// display.home.launcher@full+scroll(columns~int).js

export default {
  name: "home",
  params: { columns: { type: "int", default: 1 } },

  init(env) {
    env.state.widgets ??= [
      { app: "display.clock@small(format~str)", values: {} },
      { app: "display.weather.forecast@medium+hourly(city~str)", values: { city: "NYC" } },
      { app: "input.todos.checklist@medium+checkboxes(title~str)", values: { title: "Today" } },
    ]
  },

  render(ctx, env) {
    let y = 0
    for (const w of env.state.widgets) {
      const h = sizeToHeight(w.app)
      env.render(w.app, { x: 0, y, w: 600, h, values: w.values, id: w.app })
      y += h
    }

    // [+] input at bottom
    ctx.setColor("#000")
    ctx.fillText("[+ " + (env.state.draft || "") + "]", 10, y + 30)

    if (env.input.key === "Enter" && env.state.draft) {
      env.generate(env.state.draft)
      env.state.draft = ""
    }
  },
}
```

### Nesting Example

```
display.home.launcher@full
  ├── display.clock@small
  ├── display.dashboard.split@large
  │   ├── display.weather@medium
  │   └── input.todos@medium
  └── interactive.timer.pomodoro@medium
```

A "dashboard" widget is just a widget that renders two widgets side by side.

## Filesystem

```
/sdcard/vibe/
├── boot                              root widget spec (one line)
├── apps/                             all widget code
│   ├── display.home.launcher@full+scroll(columns~int).js
│   ├── display.clock@small(format~str).js
│   ├── display.weather.forecast@medium+hourly(city~str).js
│   ├── input.todos.checklist@medium+checkboxes(title~str).js
│   ├── input.notes.editor@full+markdown+autosave(title~str).js
│   └── interactive.timer.pomodoro@medium+controls(duration~int,sessions~int).js
├── state/                            per-instance auto-saved state
│   ├── home.json
│   ├── my-clock.json
│   └── today-todos.json
├── data/                             user data (env.fs.read/write)
│   └── ...
├── wasm/                             WASM modules
│   └── ...
├── images/                           bitmaps for ctx.loadImage
│   └── ...
└── fonts/                            custom fonts
    └── ...
```

### State Isolation

Widget instances are keyed by the `id` passed to `env.render()`. Each instance gets its own state file in `state/{id}.json`. Multiple instances of the same widget .js can run with different state and different param values.

## Input Handling

Redraws happen only on events (perfect for e-ink):

| Event | Source | Notes |
|-------|--------|-------|
| Key press | Physical QWERTY keyboard | `env.input.key` |
| Tap | Touch screen | `env.input.touch` + hit zone matching |
| Hold | Touch screen (long press) | `env.input.touch.type === "hold"` |
| Swipe | Touch screen | `env.input.swipe.dir` |
| Timer | `env.timer()` / `env.timeout()` | Scheduled re-renders |

### Global Gestures

| Gesture | Action |
|---------|--------|
| Swipe down | `env.back()` — return to parent widget |
| Swipe left/right | Reserved for widget use |

### Hit Zones

Widgets register tap targets during render. The runtime handles point-in-rect testing.

```js
render(ctx, env) {
  ctx.fillRect(10, 10, 100, 40)
  env.hitZone(10, 10, 100, 40, "start-btn")

  if (env.input.hit === "start-btn") {
    // tapped
  }
}
```

## Generation

### From Claude Code (Termux)

```
$ claude "add a habit tracker"

claude:
  1. determines spec: interactive.tracker.habits@medium+streaks(habits~strs)
  2. writes apps/interactive.tracker.habits@medium+streaks(habits~strs).js
  3. inotify detects change → hot reload → widget available
  4. user adds it to home via [+] or claude edits home state
```

### From Home Screen [+] Input

```
user types: "pomodoro timer with controls"
  → env.generate("pomodoro timer with controls")
  → AI determines spec filename
  → AI generates .js code
  → saves to apps/
  → home widget adds to its state.widgets
  → renders immediately
```

### Prompt Auto-Generation

The filename IS the generation spec. Parsing `interactive.timer.pomodoro@medium+controls+sound(duration~int,sessions~int)` produces:

> Generate an interactive timer widget, pomodoro variant. Renders at medium size (600x160). Features: controls (play/pause/reset), sound (audio feedback). Accepts params: duration (integer), sessions (integer). Widget receives param values via env.params.

## Build

- Pure C + NDK (`NativeActivity`)
- QuickJS, compiled into `libvibe.so` with the shared `engine/*.c`
- `stb_truetype.h` for font rendering
- ~10MB APK total
- Set as default launcher via manifest intent filter
- Cross-compile on Mac, deploy via `adb install`

## Edit Mode

Termux + Claude Code runs alongside. Claude Code edits `.js` files in `/sdcard/vibe/android/eink/minimal_phone/` directly. The native app watches for file changes via inotify and hot reloads. The phone edits itself.
