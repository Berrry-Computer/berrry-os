---
name: berrry-app
description: Build a new Berrry OS app/widget in QuickJS. Use whenever the user asks to create or prototype an app in this repository, either a personal app (os/apps/user/) or one that ships with Berrry OS.
---

# Building a Berrry OS User App

Berrry OS apps are **QuickJS CommonJS modules** rendered onto a native 2D pixel canvas (`ctx`). There is no browser DOM, HTML/CSS, Node.js runtime, or SQLite database API inside widgets.

## 1. Where to put the app

**Personal apps** (for this user's own device, the usual case when working on the phone) go under `os/apps/user/<name>@full/`. Apps that **ship with Berrry OS** go in the matching category instead (`os/apps/<category>/<name>@full/`, e.g. `os/apps/tools/`) and are listed in `home_launcher`'s `s.apps`. If it isn't clear which is meant, ask.

For a personal app:

- `os/apps/user/<name>@full/index.js` — the widget module
- `os/apps/user/<name>@full/app.json` — optional launcher metadata:
  ```json
  { "label": "My App", "section": "More" }
  ```

`home_launcher` automatically discovers directories in `os/apps/user/` (with `@` in the name) and maps `<name>@full` to `app.<name>@full()`. Note that `_` in the directory name is converted to `.` in the spec, so use lowercase letters/digits/hyphens for `<name>` (e.g. `tokenusage@full`).

## 2. Storage & data

- **Small/app state:** `initState(env, { ...defaults })` and `env.state` (persisted automatically as JSON).
- **Files / logs / larger data:** `env.fs.read(path)` / `env.fs.write(path, str)` / `env.fs.readDirStat(dir)` with JSON or JSONL.
- **No SQLite:** QuickJS has no built-in SQLite driver. If you need data from external tools that use SQLite (e.g. Codex `state_5.sqlite` or Antigravity `<uuid>.db`), read JSON/JSONL logs directly when available or summarize them to JSON on the host rather than building a SQLite-backed app.

## 3. Widget contract

Every app exports CommonJS lifecycle methods:

```js
module.exports = {
  name: 'app.myapp',
  params: {},

  init(env) {
    initState(env, { count: 0 });
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      var key = env.input.key;
      var hit = env.input.hit;

      // Return claimed(true) if closing a local modal/overlay on Back/Escape,
      // otherwise handleBack(env) pops the screen.
      if (handleBack(env)) return true;

      if (hit === 'inc' || key === ' ') {
        s.count += 1;
        return true; // true = repaint
      }
      return false;
    });
  },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    var top = drawHeader(ctx, env, 'My App');
    var w = env.w, h = env.h;

    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.body);
    ctx.fillText('Count: ' + env.state.count, PAD, top + GAP);
    drawButton(ctx, env, '+1', PAD, top + GAP * 4, Math.min(200, w - PAD * 2), uiTouchSize(env, 56), 'inc');
  },

  destroy(env) {
    if (env.cancelTimers) env.cancelTimers();
  }
};
```

## 4. Key rules & conventions

- **Input only in `onInput`:** Never read `env.input.hit/key/text/swipe/drag/touch` or call `handleBack(env)` inside `render()`. `render()` must be draw-only.
- **Back/Escape claiming:** `true` means "repaint", not "handled". If your app has an open sub-view/menu/overlay and handles `Back` or `Escape`, return `claimed(true)` from `onInput` so the nav stack doesn't pop the whole app.
- **Responsive layout:** Never hardcode `600` or `800`. Size everything from `env.w`, `env.h`, `PAD`, `GAP`, `FONT.*`, `THEME.*`, `uiSize(...)`, and `uiTouchSize(env, ...)`. Apps run on 600×800 e-ink (Minimal Phone), 1084×2412 LCD, iOS, and 1236×1648 Kindle.
- **Capability gating:** Don't assume Android-only APIs (`env.jni`, `env.http`, PTY). Check `env.capabilities` or guard optional APIs (`if (env.fs && env.fs.read)`).
- **Text input:** Use managed `drawTextField` + `env.system.keyboardInset` so hardware QWERTY, Gboard, and Kindle overlay keyboards all work.

## 5. Verification

- Syntax check (works on phone and desktop):
  `js --check os/apps/user/<name>@full/index.js`
- Lint render-time input reads (desktop/Linux):
  `bash tools/lint-render-input.sh`
- Host render preview (Mac):
  `hosts/kindle/render-app-host.sh app.<name>@full`
- On-device (Minimal Phone / iOS): edits under `os/` hot-reload automatically.
