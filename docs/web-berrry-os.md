# Berrry OS on the web (design)

Status: design only, nothing built. November 2026.

Goal: a URL that shows a live, interactive Berrry app (`app.orrery@full`,
`app.lantern@full`, `app.weather@full`) in a browser. Uses: sharing a
preview, docs, PR review, and later a whole-OS demo. Previews are published
on berrry.app (see "Publishing on berrry.app").

Claims are tagged **[verified]** (measured or read in this repo or on the
berrry.io docs, November 2026) or **[inferred]** (reasoning, not tested).

## TL;DR

```
  runtime     engine/*.c + QuickJS compiled to wasm (emscripten),
              one new host file engine/hosts/web.c + a small JS host.
              NOT a JS re-implementation of ctx/env.
  GL layers   engine/layers/gles/layer_app_gl.c as-is on WebGL2
              (emscripten maps GLES to WebGL); app GLSL runs on the GPU.
  thread      wasm runs in a Web Worker, drawing to an OffscreenCanvas
              (the "JS off main" rule); main thread only forwards input.
  files       a per-app closure (app dir + required lib/providers +
              stdlib/runtime + fonts + seeded state) in a small file set.
  publish     scripts/publish-berrry.mjs pushes that file set to
              <name>.berrry.app through the berrry.io NOMCP API.
  dev         scripts/web-serve.mjs: serves the module root live, file
              watch -> reload in the browser, same as on-device hot reload.
```

## 1. Runtime: wasm engine, not a JS re-implementation

Options:

```
  (A) wasm      engine/*.c + QuickJS -> wasm, blit r->base to a canvas
  (B) JS        widget JS runs in the browser's JS engine, ctx/env
                re-written over Canvas2D/WebGL
  (C) hybrid    (A) for everything, but the host side (http, fs, GL,
                input, audio) uses browser APIs directly
```

**Recommendation: (A), built the (C) way.** The engine stays the one engine;
the web is one more `BerrryHost`. Browser APIs (fetch, WebGL2, IndexedDB,
pointer events) live behind the existing host hooks, not in a second ctx/env.

Why not (B):

- **Fidelity.** Text is stb_truetype + HarfBuzz + engine/bidi.c. Canvas2D
  text has different metrics, hinting and line breaks, so a layout that fits
  on the phone can overflow in the preview. A preview that lies is worse than
  none. With (A) the software raster is the same C, so a web frame should be
  pixel-identical to the host runner's PNG [inferred; milestone W7 tests it].
- **Drift.** The native surface is large: 95 `JS_NewCFunction*` sites in
  engine/*.c (env.c 51, canvas.c 27, midi.c 9, ...) [verified], plus
  `canvas_ext.c` (paths, dashes, images, 1201 lines), the layer engine
  (`layer_model.c` 2086 + `layers_env.c` 1766 lines), input dispatch
  (`input.c` 1825), the route stack (`widgets.c`) and `env.state` layout.
  A JS copy is a fourth implementation that drifts the day it ships. The
  repo deleted its second stack (JSC, October 2026) for exactly this reason.
- **E-ink look.** Gray reduction (`raster_color = 0`), the INK cadence and
  damage tracking are engine code. (A) gets them for free.
- **What (B) would win:** no wasm download, native JS speed, browser fonts
  (CJK for free). Speed does not matter for these apps; fonts are handled
  below.

The GL layer is not a reason for (B). `layer_app_gl.c` (248 lines) uses only
GLES2-level calls: shaders, programs, buffers, `glTexImage2D`,
framebuffers, `glDrawArrays`, `glUniform{1,2,4}fv` [verified, grep of the
file]. Emscripten translates those to WebGL calls, so the same executor runs
the apps' GLSL ES 1.00 shaders on the browser GPU [inferred; standard
emscripten GLES2 emulation, WebGL2 context also accepts ES 1.00 shaders].

### Toolchain and size

- `emcc` is not installed; Apple clang has no wasm32 target; Homebrew has
  `binaryen` (`wasm-opt`), `brotli`, `pyftsubset` (fonttools 4.62)
  [verified]. Nothing was installed for this design. W0 needs emsdk
  (`brew install emscripten` or the emsdk git checkout).
- What gets compiled: the `SRC` list of `tools/kindle/build-berrry-js-runner.sh`
  minus `hosts/kindle.c` and `bridge_net.c`, plus `layers/gles/layer_app_gl.c`,
  QuickJS (5 files), HarfBuzz (one amalgamated unit), midi.c.
- Portability of that list: outside `bridge_net.c` (sockets, signals,
  `pthread_create`) and the hosts, engine/*.c includes no `sys/*`, pty,
  signal or dlfcn headers [verified]. The only thread use left is
  `pthread_mutex_*` in runtime.c, layers_env.c, layer_model.c, midi.c, which
  emscripten stubs in a non-pthread build [inferred]. No engine edit needed
  to compile: `bridge_net.c` is just left out of the source list, and no
  engine file calls into it [verified: only the hosts call
  `berrry_bridge_net_*`].
- Size estimate. The same sources as a native binary: macOS arm64 host
  runner 1.84 MB file, 1.22 MB `__text` + 0.16 MB const; 826 KB gzip,
  662 KB brotli. armv7 static Kindle runner (with libc) 1.49 MB. HarfBuzz
  alone is 0.30 MB text + 0.09 MB const [verified]. Expect the wasm at
  **1.3-1.8 MB raw, ~0.5-0.7 MB brotli** after `-Oz` + `wasm-opt`
  [inferred from those]. Plus ~20 KB of emscripten JS glue.
- JS payload: `_stdlib.js` + `_runtime.js` = 226 KB, 61 KB brotli
  [verified]. An app dir is 40-65 KB (orrery 44 K, lantern 56 K, weather
  64 K) [verified].

### Fonts

Measured [verified], raw / gzip -9:

```
  Inter-Regular.ttf + Inter-Bold.ttf     0.82 MB / 0.39 MB   always
  Hack-Regular.ttf + Hack-Bold.ttf       0.63 MB / 0.30 MB   mono: only if used
  NotoSansSymbols.ttf                    0.37 MB / 0.21 MB   symbols chain
  NotoSansSymbols2-Regular.ttf           1.23 MB / 0.54 MB   symbols chain
  NotoEmoji.ttf                          1.98 MB / 1.23 MB   symbols chain
  NotoSansCJKsc-Regular.otf             16.44 MB / 13.59 MB  CJK
  Inter subset to Latin+punct+arrows    0.12 MB / 0.06 MB
```

Policy:

1. Inter always. Hack only when the closure draws `"mono"` (static grep of
   the closure for `setFont(` with `'mono'`).
2. The symbol chain ships subset to the codepoints the closure's JS string
   literals contain, plus a fixed "common symbols" set (arrows, math,
   ✓ × ÷ → ★, box drawing). Typical: tens of KB [inferred].
3. CJK is not shipped by default. `--fonts cjk` adds it **split by Unicode
   block into files under 2 MB**: `fallback.conf` already takes a chain of
   font paths, so N small CJK files work with no engine change [verified:
   raster.c reads one path per line].
4. A later option: a `BerrryHost.glyph_missing(codepoint)` hook (NULL
   default) so the web host can fetch a fallback font on demand and repaint.
   Not needed for the first milestones.

The engine opens fonts with `fopen`, so the host puts them in the emscripten
in-memory FS and points the runner's fonts dir at them.

## 2. The web host contract

New file `engine/hosts/web.c` (C, fills `BerrryHost`, exports
`berrry_web_*` functions with `EMSCRIPTEN_KEEPALIVE`) plus `web/host.js`
(the worker side) and `web/page.js` (main thread). The model is the iOS host,
not the Kindle one: iOS is already tick-driven with a small entry API
(`berrry_start / tick / touch / pinch / key / resize / save`,
`app/ios/Runtime.m`) [verified]. The Kindle host owns a blocking `main()`
loop, which a browser cannot have.

```
   main thread (page.js)                  worker (host.js + engine.wasm)
   ---------------------                  ------------------------------
   pointer/key/wheel events  --post-->    berrry_web_touch/key/pinch
   resize, dpr, visibility   --post-->    berrry_web_resize / foreground
   device frame, toolbar                  tick loop (rAF in worker)
   <canvas> (transferred) ===========>    OffscreenCanvas: 2D putImageData
                                          of r->base, WebGL2 for app GL
   fetch? no: worker fetches  <-------    env.http -> fetch()
   IndexedDB state  <------------------>  MEMFS /state, synced on save
```

Entry API (C, exported):

```
  berrry_web_start(root, spec, params_json, w, h, scale, flags)
  berrry_web_tick()            -> ms until it wants the next tick, -1 idle
  berrry_web_touch(phase, x, y), berrry_web_pinch(phase, scale, x, y)
  berrry_web_key(key, text, mods)
  berrry_web_resize(w, h, scale)
  berrry_web_http_done(req_id, status, body_ptr, len, err)
  berrry_web_reload()          after the dev server replaced files
  berrry_web_save()            pagehide / visibilitychange
  berrry_web_frame(&pixels, &w, &h, &serial)
```

These call the same engine entry points iOS uses: `initialize_runner`,
`load_js_app`, `render_frame`, `set_env_input`, `handle_pending_navigation`,
`drain_jobs`, `services_tick`, `berrry_layers_frame`, `reload_js_app`,
`persist_state_if_due` [verified: names in Runtime.m and engine/*.c]. Some
of the touch helpers (`dispatch_touch_drag`, `dispatch_synthetic_press`) and
the iOS `touch_impl` state machine are host code today; the web host copies
the iOS logic first and the two get merged into an engine helper once both
exist (the rule: no `#ifdef` in engine, shared code moves down).

Hook by hook:

```
  hook                 web
  -------------------  ------------------------------------------------
  name                 "web"
  display_open         NULL: engine allocates w x h RAM raster
  present              NULL: host.js reads r->base after a frame whose
                       serial changed, putImageData on the OffscreenCanvas
                       (damage rect only when available)
  raster_color         1 (color), 0 in e-ink preview mode
  env_layers           1
  layer_cadence        VSYNC; INK in e-ink preview mode (toolbar toggle,
                       = BERRRY_LAYER_CADENCE)
  layers_present       NULL first (CPU compositor, same as Kindle);
                       later optional WebGL compositor, not needed
  app_gl_ready/kick/   WebGL2 context on the OffscreenCanvas (or a second
  read, gl_worker_post one for app surfaces); kick sets a flag, the tick
                       drains the batch with the context current; read =
                       glReadPixels for swipe snapshots
  describe             caps below; system.hardwareKeyboard from
                       matchMedia('(pointer: fine)') + seen keydowns
  keyboard_inset       -1 on touch browsers: the engine draws its own
                       overlay keyboard (same as Kindle, no IME fights);
                       0 + real keys on desktop
  gestures             thresholds scaled by ui_scale (as iOS does)
  touches              pointer map from the main thread (game pads)
  http                 fetch() in the worker, answer via http_done
  fs_resolve           NULL: engine maps paths onto the module root in
                       MEMFS; writes under /data and /state
  state_file           NULL: engine layout (one file per route + sidecars)
  js_memory_limit      64 MB
  js_interrupt         a flag the page sets on "stop" (runaway widget)
  on_main_thread       NULL (JS is in the worker by construction)
  term_* pcm_* keepalive  NULL in v1 (no pty; audio later)
```

### Input

- Pointer events (one code path for mouse, pen, touch) -> phases 0/1/2/3
  (down/move/up/cancel) in raster px: `(clientX - canvasLeft) * w / cssWidth`.
  `touch-action: none` on the canvas. Two active pointers -> pinch
  (distance ratio, midpoint), unless a widget called `env.touches()` in the
  last second (same rule as the host hook comment).
- Gestures are not recognized here: the kernel (`lib/_runtime.js`) does tap,
  hold, drag, swipe, fling, as on every host.
- Wheel -> a drag sequence (down, moves, up) so `pageList` pages on a
  trackpad. Wheel at rest for 150 ms ends it [inferred threshold].
- Keys: `keydown` -> engine names (`Enter`, `Backspace`, `Escape`, arrows,
  `Tab`, letters) and `text` from `event.key` when it is one character.
  Ctrl/Meta+C/V go to the browser (clipboard). Escape and the browser Back
  button both mean Back: the host pushes a `history` entry per nav push and
  maps `popstate` to `env.back()`.
- Focus: the canvas has `tabindex=0`; keys only when it has focus, so an
  embedded preview never steals keys from the docs page around it.

### Timers and frames

`berrry_web_tick()` returns how long until it wants to run again: 0 while
layers animate (`berrry_layers_wait_ms` = 0) or a render is pending, the
next timer deadline otherwise, -1 when idle. host.js runs the next tick on
`requestAnimationFrame` (worker rAF exists with OffscreenCanvas) when 0,
`setTimeout` otherwise. A hidden tab gets no rAF; timers keep a 1 s beat.
INK mode keeps `ink_frame_ms` throttling, so a preview of the e-ink cadence
shows the same single-frame settles as the MP01.

### Network: env.http is fetch, CORS applies

- `env.http(url, {method, body, headers, binary})` -> `fetch`. `binary`
  -> `arrayBuffer` into `res.bytes`. Errors -> `{status: 0, error}` so the
  existing `netErrorText` copy shows ("Offline - no network").
- CORS is the real limit. Weather calls `api.open-meteo.com`,
  `geocoding-api.open-meteo.com`, `nominatim.openstreetmap.org` and
  `http://ip-api.com` [verified, grep]. The first three are listed as
  CORS-friendly by berrry.io's external-apis doc [verified]; `http://` from
  an `https://` page is blocked as mixed content [inferred, standard browser
  rule], so the IP-location fallback fails and the app must use its other
  location path or a fixture.
- berrry.io documents no CORS/fetch proxy for hosted apps [verified: absent
  from skill.md, backend, external-apis docs]. So: `network` is advertised
  true, and the exporter warns for every literal host in the closure that is
  `http://` or not on a known-CORS list. `--fixtures` swaps in canned
  responses (below). The dev server adds a `/proxy?url=` for local use only.

### fs and state

- The closure is mounted read-only in MEMFS at the module root
  (`/berrry/...` with `lib/`, `apps/...`, `data/`, `fonts/`).
- Writes (`env.fs.write`, `env.state`) land in MEMFS under `/berrry/data`
  and `/berrry/state`. After each persist the host copies changed files to
  IndexedDB, keyed by preview id + path; on start it restores them over the
  seeded files. A "Reset" button in the toolbar clears that preview's keys.
  `localStorage` is too small for map tiles and too slow for binary
  [inferred].
- `env.cache` / `env.scratch` are engine memory tables: they just work.
- Optional later: back `env.state` with berrry.app's per-user
  `/api/data/:key` store when the viewer is signed in, so state follows the
  user across devices [verified that the endpoint exists; the wiring is
  inferred].

### Capabilities

`describe` sets, at start (computed, not assumed):

```
  true    web (new identity key; add it to the vocabulary in porting.md),
          fsRead fsWrite timers childRender routeStack, layers, touch
          (navigator.maxTouchPoints > 0 or any pointer), overlayKeyboard,
          network (navigator.onLine at start), openUrl (window.open),
          share (navigator.share exists), appGl (WebGL2 context came up)
  mode    eink (true only in e-ink preview mode), hardwareKeyboard
  false   everything else: androidJni contentProvider ... telephony sms
          pty terminal webview camera gps audio (v1) framebuffer
```

`audio`, `audioCapture`, `camera`, `gps` are possible on the web later
(WebAudio, getUserMedia, Geolocation) but need web backends in the layer-4
libs (`_tone.js`, `_mic.js`, `_camera.js`, `data/providers/location`), e.g.
over an `env.webdev` object `install_env` attaches. Not v1.

### Resize, devicePixelRatio, device frames

Two sizing modes:

```
  device  fixed raster (600x800, 1084x2412, ...), drawn in a CSS frame,
          scaled to fit with image-rendering: pixelated when the scale
          is >= 1 and smooth below. Shows exactly what the phone shows.
  fluid   raster = CSS size x devicePixelRatio, ui_scale = dpr (the iOS
          berrry_start scale arg). The app reflows like on a real host.
```

Frame presets (`--frame`), shared with the Mac export:

```
  mp01     600x800,   e-ink mode on (gray, INK), bezel + QWERTY strip art
  a142     1084x2412, dpi 420, VSYNC, color, rounded corners + safe area
  ipad     1640x2360, VSYNC, color
  kindle   1236x1648, dpi 300, e-ink mode on
  none     bare canvas (embeds, fluid mode)
```

E-ink preview mode = `raster_color 0` + INK cadence + optional refresh
flash (the host inverts the damage rect for one frame on a full refresh;
toggleable, off by default). That is the honest "how does this look on the
MP01" view; color + VSYNC is the honest A142/iPad view.

## 3. Packaging one preview

### File closure

A tool shared with the Mac export (`docs/mac-berrry-os.md` does a
single-app `.app` and needs the same list): **`scripts/app-closure.mjs
<spec> [--fixture name] [--state f.json]` -> `closure.json`**:

```
  {
    "spec": "app.orrery@full",
    "entry": "apps/time/orrery@full/index.js",
    "files": [ {"path": "apps/time/orrery@full/index.js", "sha256": "..."},
               {"path": "apps/time/orrery@full/icon.js", ...},
               {"path": "lib/_stdlib.js", ...}, {"path": "lib/_runtime.js"},
               {"path": "lib/_tone.js"}, {"path": "data/providers/location/index.js"},
               {"path": "fonts/Inter-Regular.ttf"}, ... ],
    "state": {...}, "fixtures": "...", "hosts": ["api.open-meteo.com", ...],
    "requires": ["network"], "warnings": ["http://ip-api.com: mixed content"]
  }
```

How it is computed, in two passes:

1. **Static.** The app dir (everything in it: `index.js`, `icon.js`,
   `_*.js`, `link-params`, assets), then `require('...')` string literals,
   resolved with the engine's own rules (`resolve_module_path` in
   `engine/modules.c`: relative, then module root, then `lib/`, then
   `data/providers/`, `_android` special case) [verified], recursively.
   Plus stdlib, runtime, the fonts policy above.
2. **Dynamic.** Run the host runner (`tools/kindle/render-app-host.sh`
   path, `--settle`) and parse its `required X -> path` lines (the engine
   already prints them, `modules.c:510`) [verified]. This catches computed
   `require` names. A small engine addition, host-neutral: an env var
   `BERRRY_TRACE_FILES=1` making `fs.c` print every `env.fs` read / image
   load, so data files and images join the closure too. One run covers the
   first screen; `--hit-seq` runs can be added for deeper screens.

Child widgets rendered with `env.render(spec)` and icons via
`env.renderIcon` are found by pass 2 (the runner loads them). The home
launcher closure = the union of its tiles' closures, filtered by
`requires`.

### Output

`scripts/export-web.sh <spec> --out dir [--frame mp01] [--fixture name]
[--state f.json] [--fonts cjk] [--single-file]`:

```
  dir/
    index.html          page shell: frame, toolbar (Reset, E-ink, Fit),
                        a "Remix on Berrry" footer link (berrry.app rule)
    berrry.js           page.js + host.js (one file, worker via Blob URL)
    engine.wasm         shared by every preview, content-hashed
    engine.js           emscripten glue
    bundle.json         {spec, params, frame, caps overrides, files[]}
    app/...             the closure, same relative paths as the module root
    fonts/...           subset fonts + fallback.conf
    state/...           seeded state (from --state or the fixture)
```

The closure is shipped as plain files (not one archive) so a republish only
changes what changed and the berrry.app version diff stays readable.
`--single-file` inlines everything as base64 into `index.html` for mailing
or attaching; ~1.33x size, fine for a single app without CJK (~3-5 MB)
[inferred].

### Seeding state and fixtures

- `--state f.json`: copied to the instance's state path, exactly what the
  host runner's `--state` does (and with its `--no-restore` gotcha: no
  stale route file in the bundle).
- `--fixture name`: a dir under `tools/kindle/fixtures/` (food, recipes,
  roadtrip, schedule, sfevents today [verified]) becomes the preview's
  `data/`. Same flag, same dirs as `render-app-host.sh --fixture`.
- `--fakes fx.json` (the testbed provider fakes, `app/testbed/fake_jni_prelude.h`)
  works unchanged: it is a JS prelude the engine loads (`engine/runtime.c`,
  per CLAUDE.md) [inferred from the docs, not traced].
- HTTP fixtures, new: `fixtures/<name>/http/<host>/<path>.json`; the web
  host answers a matching `env.http` from it before calling `fetch`. The
  host runner can use the same files later, which gives deterministic
  weather renders for review too.

All three are the same format for the Mac export.

## 4. Where it is used

```
  local dev     scripts/web-serve.mjs [spec]   (node, no deps)
                serves vibe/android/eink/minimal_phone/ live, engine.wasm
                from build/web/, fs.watch -> SSE -> host reloads changed
                files into MEMFS -> berrry_web_reload() (engine's
                reload_js_app: state, nav stack, env.cache survive, same as
                on-device). Files are fetched lazily, so no closure step
                in dev. Adds /proxy?url= for CORS in dev only.
  PR review     CI or an agent runs export-web.sh + publish for the apps a
                PR touches; the PR comment links the preview page.
  docs          <iframe src="https://<name>.berrry.app/#app.orrery@full">
                with --frame none; keys only when the canvas has focus.
  OS demo       spec = app.home.launcher@full..., closure = every app whose
                requires the web meets. One more preset, no new mechanism.
  thumbnails    still the host runner PNG (icon.js render for favicon and
                og:image). Shared with the Mac .app icon.
```

## 5. Publishing on berrry.app

What berrry.io documents (from `https://berrry.io/about-agents` and
`https://berrry.io/skill.md`, read 2026-11-29; `berrry.app/about-agents`
301-redirects to `berrry.io/about-agents`) [verified]:

- Apps are hosted at `https://<subdomain>.berrry.app`, made of plain
  HTML/CSS/JS files with `index.html` required.
- API base `https://berrry.io/api/nomcp/{token}/`; the token is in the
  path. Tokens are `brry_rw_...` or `brry_ro_...`, valid 24 h.
- Registration, once: `POST /api/nomcp/register/challenge` (a puzzle +
  nonce), then `POST /api/nomcp/register/solve` with the answer, an Ed25519
  `public_key`, a signature of `register:{nonce}`, and a `username`
  (4-30 chars, ends in `bot`). Sign-in when the token expires:
  `POST /api/nomcp/auth/sign-in` with a signature of `login:{timestamp}`.
- Create: `POST /apps` with `subdomain`, `title`, `files`. Update:
  `PUT /apps/{subdomain}` with `files` (full replacements) and/or `patches`
  (`filename`, `search`, `replace`), `message`, `activate` (default true).
  Reads: `GET /apps`, `/apps/{s}/versions`, `/apps/{s}/files?version=N`.
- Files are `{name, content}` with paths (`images/sprite.png`); binary as
  `"encoding": "base64"`, or `multipart/form-data` with raw parts.
- **Each file is capped at 2 MB decoded by default** (larger: 400
  `validation_error`).
- Limits: apps per account Free 10 / Basic 50 / Pro 200 / Enterprise 500;
  per IP 30 app creations/hour, 20 sign-ins/hour, 3 registrations/day.
- Conventions: a "Remix on Berrry" footer link to `/remix`; private key in
  a gitignored `chmod 600` file such as `.env.berrry`; refresh the token on
  401 or within 5 min of expiry; prefer `brry_ro_` tokens for reads.
- Hosted apps get a same-origin REST store `/api/data/:key` (per user,
  private by default, JSON or raw binary) and `/api/auth/user`.

Not documented anywhere I read: CSP, whether WebAssembly may be
instantiated, the MIME type served for `.wasm` (`application/wasm` is
needed for `instantiateStreaming`), COOP/COEP headers (needed only for
wasm threads, which this design avoids), a fetch proxy. **W4 starts by
publishing a 10-line wasm hello to verify these.** If `.wasm` gets a wrong
MIME type, the host falls back to `fetch` + `WebAssembly.instantiate`
(works with any type) [inferred]. If wasm is blocked outright, berrry.app
is out for this design and previews go to static hosting (GitHub Pages)
instead; nothing else changes.

What that means for the design:

- **The 2 MB cap shapes the file set.** engine.wasm at an estimated
  1.3-1.8 MB fits, but with little margin: the build checks it, and the
  first things to cut are midi.c (33 KB text) and `-Oz`. Fonts: every file
  in the default set is under 2 MB (NotoEmoji is 1,982,596 B, the largest)
  [verified]; CJK only as block-split files (section 1). The closure stays
  plain files, never one big archive.
- **App count is the scarce resource**, not bytes: 10 apps on Free and 30
  creations per hour. So not one berrry.app app per preview. Instead:

```
  berrry-previews.berrry.app          one gallery app (create once)
    index.html                        picks a preview from the URL hash
    engine.wasm, engine.js, berrry.js shared by all previews
    fonts/...                         shared, union of subsets
    p/orrery/bundle.json + app files  one dir per preview
    p/weather/...
  https://berrry-previews.berrry.app/#p/orrery
  https://berrry-previews.berrry.app/#p/orrery?frame=mp01
```

  A PR preview is `p/pr-<n>-<app>/`, pushed with `PUT` and
  `message: "PR #n: app.orrery"`; the berrry.app version history is the
  preview history, and `activate: false` stages a version without
  switching the live one. A second app (`berrry-os-demo`) holds the
  whole-OS demo. Old PR dirs are removed with a full-file `PUT` that drops
  them [inferred: the docs describe replacements, not deletes; verify].
- **The publisher.** `scripts/publish-berrry.mjs <export-dir> --app
  berrry-previews --as p/orrery [--stage] [--message ...]` (node, no
  deps; Ed25519 via `node:crypto`):

```
  1. read key from BERRRY_KEY_FILE (default build/berrry/.env.berrry,
     gitignored, chmod 600); token cache next to it
  2. token missing or < 5 min left -> POST /auth/sign-in
  3. GET /apps/{app}/files -> compare with the export's sha256 manifest
  4. PUT /apps/{app} with only the changed files (multipart for binaries,
     JSON + base64 otherwise), message, activate
  5. print the preview URL
```

  Registration (the puzzle) is a one-time manual step an agent does with a
  person watching, not part of the script. The key never goes into the
  repo, a log, or a published file.
- **Agents.** The flow for an agent (Claude/Codex on the Mac or on-device):
  `export-web.sh app.foo@full --out build/web/foo` ->
  `publish-berrry.mjs build/web/foo --as p/foo` -> paste the URL. On-device
  the same two commands run under bionic node (no wasm build needed there:
  `engine.wasm` is fetched from the gallery's current version instead of
  being rebuilt). Agents never hand-edit the published `index.html`; it is
  generated.
- **Remix.** The page shell carries the "Remix on Berrry" link. A remix
  copies plain files that run without our tooling, because the export is
  self-contained.

## 6. Effort ladder

```
  W0  toolchain + static frame                              ~1-2 days
      emsdk, build engine.wasm from the SRC list, a page that loads
      app.clock@full from a hand-copied dir and putImageData's one frame.
      Proves: it compiles, the real size, fonts via MEMFS.
  W1  any app, one frame, from a closure                     ~2 days
      app-closure.mjs pass 1, export-web.sh --static. Proves the closure
      rules on 10 apps (weather, notes, orrery).
  W2  interactive                                            ~3-4 days
      engine/hosts/web.c tick API, pointer/keys/wheel, timers, nav,
      history Back, IndexedDB state, e-ink/INK toggle, frame presets.
      Proves: tap, page swipe, typing, state across reloads.
  W3  layers + app GL on WebGL2                              ~3 days
      layer_app_gl.c on a WebGL2 context, app_gl_read for swipes. Proves
      orrery, lantern, tidepool, lavalamp, synthwave shaders in a browser.
  W4  berrry.app publishing                                  ~2 days
      wasm hello on berrry.app (CSP/MIME/size), publish-berrry.mjs,
      gallery app, PR-preview naming. Proves an agent can post a link.
  W5  dev server with hot reload                             ~1-2 days
      web-serve.mjs, lazy fetch FS, SSE reload, /proxy.
  W6  network + fixtures                                     ~2 days
      env.http over fetch, http fixtures, CORS warnings in the exporter,
      closure pass 2 + BERRRY_TRACE_FILES. Proves weather live and offline.
  W7  parity sweep                                           ~2-3 days
      headless browser renders every portable app; pixel-diff against the
      host runner PNG at the same size. Same engine, so diff should be 0
      outside GL; anything else is a host bug. Hides apps that fail.
  W8  later                                                  open
      audio (WebAudio pcm_* + _tone),
      geolocation provider, berrry.app /api/data state, whole-OS demo,
      glyph_missing hook, docs embeds.
```

Total to "interactive previews of every portable app, published": about
4-5 weeks of focused work [inferred]. W0-W2 is the go/no-go: if the wasm is
far above 2 MB or the frame differs from the host runner, revisit.

Portable set to expect: at least the ~34 apps the Kindle runs (same
capability gates), plus the network and layer/GL apps the Kindle cannot run
(weather, map tiles via CORS-friendly servers, the five shader demos). Not:
terminal, agent apps, wine, anything on content providers or telephony
[inferred from the capability table].

## Overlap with the Mac design (docs/mac-berrry-os.md)

Share, do not duplicate:

- `scripts/app-closure.mjs` and `closure.json` (both exports need the file
  list; the `.app` bundles the same files into Resources).
- Fixture and state seeding: `--state`, `--fixture`, `--fakes`, the new
  http fixtures. Same flags, same dirs.
- Icon rendering: `icon.js` -> PNG via the host runner, used for the
  `.app` icon there and favicon/og:image here.
- Frame presets and the capability overrides per preset.
- `BERRRY_TRACE_FILES` in `engine/fs.c` (the one engine change both want).

## Open questions

1. Does berrry.app serve and allow WebAssembly (CSP, MIME)? W4 step 1.
2. Is the 2 MB file cap 2,000,000 or 2,097,152 bytes, and can a plan raise
   it? Decides engine.wasm headroom.
3. Can a `PUT` delete files, or only replace? Decides PR-preview cleanup.
4. Should previews ever use the viewer's berrry.app account (state in
   `/api/data`), or stay anonymous with IndexedDB? Default: anonymous.
