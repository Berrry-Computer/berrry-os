# Berrry OS on the web (design)

Status: W5 passed; W4 passed except the differential fuzz (December 2026). `hosts/web/host/` (engine.js, ctx.js, layers.js, layers_env.js, gl.js, modules.js, vfs.js, fonts.js, boot.js) + `hosts/web/index.html` + `tools/web/serve.mjs` + `tools/conform/run-web.mjs`. Conformance (`hosts/web/conform/cases/`, 40 timelines, web caps profile with `layers: true`) against `tools/conform/run-c.sh`: T0-T5 pass on 39 of 40 (app-minesweeper: the timer glyph width, known); T6 pixels pass everywhere except a 1.12% text-AA drift on canvas-4-text (reported only). W2 gate: micro-fixtures plus 10 apps trace-equal. W3: `gestures` (one fling = one page change), `focus`, typing apps (notes, calculator) and the overlay keyboard (lifted above the layers as the `#keyboard` card) are trace-equal. W4: `env.layers` is a port of `engine/layers_env.c` (layers_env.js) over a port of layer_model.c + layer_cpu.c (layers.js): cards, grids, to/present, configure (parent, matrix, clip), paint, page swipe + reveal + band + header, nav slides, damage, INK and VSYNC cadence. layertest, layertest-vsync, layerparent, uipager, uipager-vsync, uitree and launcher-swipe-vsync are scene- and pixel-equal with the C engine. The compositor is the CPU one writing the canvas ImageData (not one DOM canvas per card yet). In Chrome the live loop composites layer frames on requestAnimationFrame, so launcher pages follow the finger and settle on release. Deviation: ctx draws into a JS framebuffer (raster.c port), text via Canvas2D coverage masks measured at the font's units-per-em and shaped with `textRendering = optimizeLegibility` (whole-line shaping, as HarfBuzz does), one putImageData per frame. W5: `env.layers.gl` records into the engine's GL ring exactly as layers_env.c does (capacities, control words, time slot, repeat), and gl.js runs it on a WebGL2 context: a port of `exec_app_gl_commands` (layer_app_gl.c), app GLSL as written (ES 1.00 compiles on WebGL2), one RGBA8 texture + FBO per surface, readPixels back into the surface's texture with rows flipped (as berrry_gl_read on iOS). A repeating batch replays every VSYNC frame with the time slot filled, never on INK. `appGl` and `stats().gpu` are true only when WebGL2 came up (`?gl=1`, the default interactively; timelines run `gl=0`, like the C runner, so conformance stays on the software path). A GL surface rendered smaller than its card (lavalamp) is stretched by the compositor (nearest). Orrery, lantern, tidepool, lavalamp and synthwave render on both paths; `gl-*` timelines are trace-equal on the software path (gl-orrery calls: one float32 ulp from Apple's cosf, known), and `tools/conform/gl-scene.mjs C_DIR WEBGL_DIR` checks scene-equal for the GL path (shared layers equal, GL card where the software card was; synthwave real-time, structure only). 45 cases, 44 pass. VSYNC frame time at 1084x2412 in headless Chrome: orrery 6.5 ms (60 fps), lavalamp 6-12 ms (60), lantern 8.5-19 ms (50-60), synthwave 15-23 ms (44-60), tidepool 34-38 ms (~26-28): the CPU compositor (rotated kelp, full-screen water card) dominates, GL + readback is 1-5 ms. Not yet: the layer differential fuzz against layer_model_test.c, the native touch tracker (swipeArm/track*: false, as on the C runner), image decode, `env.http`, PTY, MIDI, publishing (W6).

Goal: a URL that shows a live, interactive Berrry app (`app.orrery@full`,
`app.lantern@full`, `app.weather@full`) in a browser. Uses: sharing a
preview, docs, PR review, and later a whole-OS demo. Previews are published
on berrry.app (section 5).

The companion doc [web-conformance.md](web-conformance.md) is the other half
of this design: how the web host is kept from drifting from the C engine.
Without it this plan repeats the JavaScriptCore stack.

Claims are tagged **[verified]** (measured or read in this repo or on the
berrry.io docs, November 2026) or **[inferred]** (reasoning, not tested).

## TL;DR

```
 browser tab (main thread, v1)                         publish
 +--------------------------------------------+        scripts/publish-berrry.mjs
 | app index.js        runs in V8 as-is       |  --->  <name>.berrry.app
 | lib/_stdlib.js  lib/_runtime.js  (reused)  |        (wasm + binary files OK)
 | ---- web host (new JS) ------------------- |
 | ctx     -> Canvas2D (near 1:1)             |
 | env     -> state, timers, hit zones, nav   |  <---  pointer / keys / resize
 | layers  -> one <canvas> per card + CSS     |
 | gl      -> WebGL2, app GLSL as-is          |
 | fonts   -> same TTFs as webfonts           |
 +--------------------------------------------+
        ^ kept equal to the C engine by web-conformance.md (built first)

 W0 conformance harness -> W1 one app -> W2 10 apps trace-equal (go/no-go)
 -> layers, GL, publish, hot reload, corpus      ~6-7 weeks
 no-go -> "exact mode": engine/*.c + QuickJS as wasm
```


```
  runtime     widget JS runs natively in the browser (V8 / JSC / SM).
              A JS web host implements ctx on Canvas2D and env (state,
              cache, scratch, timers, hit zones, child render, nav, fs),
              the CommonJS loader and env.layers.
              lib/_stdlib.js and lib/_runtime.js run unchanged.
  text        the same TTFs as the engine, loaded as webfonts, at the
              engine's size rule. measureText matches the C engine
              exactly in Chrome (115 of 115 samples) [verified].
  layers      one <canvas> per card, moved with CSS transforms (like the
              iOS host compositor); the JS layer model is authoritative.
  GL          env.layers.gl executes on WebGL2; app GLSL runs on the GPU.
  drift       a differential conformance harness against the C engine
              (web-conformance.md) gates every change. Built first.
  later       "exact mode": engine/*.c + QuickJS as wasm, pixel-identical.
  publish     scripts/publish-berrry.mjs -> <name>.berrry.app (NOMCP API).
```

## 1. Runtime: a JS web host over Canvas2D

**Recommendation: run widget JS in the browser's own JS engine, with a JS
implementation of the host and engine API.** Wasm becomes an optional later
"exact mode" (end of this section).

Why this over a wasm build of the engine:

- **Layout matches without the C raster.** A layout depends on
  `measureText`, not on how a glyph is antialiased. Loaded with the same
  Inter / symbol TTFs and the engine's size rule (below), Chrome 158's
  `measureText` returned the engine's width for all 75 Latin samples
  (5 sizes x 15 strings) and all 40 accent/symbol/fallback samples
  (✓ × → ★ ♫ ☀ ≤ ½, 4 sizes) [verified: host runner vs headless Chrome,
  scratchpad experiment]. Chrome shapes with HarfBuzz like the engine
  [inferred reason]. Same widths mean the same ctx calls, so the same
  layout, hit zones and line breaks.
- **Size and startup.** No wasm, no QuickJS: a host bundle of an estimated
  5-7k lines of JS, ~60-90 KB brotli [inferred], plus fonts. The browser
  JIT runs widget JS faster than QuickJS.
- **GL is native.** `env.layers.gl` commands go straight to WebGL2. The C
  executor is 248 lines of GLES2-level calls (`layer_app_gl.c`) [verified];
  its JS port is about the same size.
- **Debuggable.** Widget code is visible in devtools with source maps per
  module.
- **The old testbed is the starting point, and a warning.**
  `testbed/index.html` (476 lines) implements 13 of the engine's 52 ctx
  functions, imports widgets as ES modules (`mod.default`) though they are
  CommonJS, draws `env.render` children as placeholder boxes, has no input
  kernel, and loads `../vibe/apps/_stdlib.js`, a path that no longer
  exists. `testbed/cli/testbed.js` (990 lines, node-canvas) has 16 ctx
  functions, a `require` shim, a stub layer stage and Proxy stubs for the
  rest [verified]. Both drifted silently because nothing compared them with
  the engine. Reuse their loader and fixture ideas (`testbed/cli/fixtures.js`),
  not their API code.

What it costs, and the answer to each:

```
  cost                                     answer
  ---------------------------------------  ------------------------------
  a second implementation of the API       web-conformance.md: manifest,
                                           call-trace and scene diffs vs
                                           the C engine, gating
  pixels are not identical (text AA,       compare semantics, not pixels;
  path AA: engine is aliased by default,   pixels are a reported tier
  Canvas2D always antialiases paths)       with a tolerance
  e-ink look is an approximation           gray at setColor + luma images
                                           ported from the engine; INK
                                           cadence is exact (JS model)
  other browsers' text may differ          Chrome is the gate; Safari /
                                           Firefox are reported only
```

### What the web host implements

The C engine policy that is not in `_runtime.js` has to exist in JS. From
`engine/` [verified line counts]:

```
  hosts/web/host/ module     ports                                C lines
  -------------------  -----------------------------------  -------
  modules.js           spec <-> path, name fixups, CommonJS   781
                       wrapper, require() rules, stdlib
                       density rewrite (apply_stdlib_scale)
  ctx.js               ctx on Canvas2D: state stack, clip,    1906
                       transform, paths, dashes, images,     (canvas.c +
                       text align/baseline/ellipsis, gray     canvas_ext.c)
                       reduction, setPaper
  text.js              size rule, fallback list, cut with …   (raster.c
                                                              text part)
  env.js               env object, system, screen, metrics,    549
                       timers, keyboard flags, capabilities
  input.js             hit zones, gesture targets, event      1825
                       batches, dispatch, overlay keyboard
  widgets.js           env.render/renderIcon/navigate/back/   1480
                       close, instances by (spec, params),
                       route stack
  state.js, fs.js      env.state JSON, sidecars, env.fs        1140
                       sandbox, env.cache/scratch/cacheShared
  layers.js            the layer model: scene, clock,         2086 +
                       animation, hit test, damage, cadence,  1766
                       env.layers API, env.layer page cache
  compositor-dom.js    one canvas per card, CSS transforms    (iOS
                                                              presenter)
  gl.js                env.layers.gl executor on WebGL2        248
  http.js, boot.js     fetch, fixtures, the tick loop
```

About 12k lines of C, much of it memory management and bindings, so the
JS is smaller [inferred]. Not ported: terminal.c (no PTY), bidi.c and
shape.c (the browser shapes), midi.c (later, with audio), raster.c pixel
code (Canvas2D draws).

The layer model is the riskiest port: interpolation, settle, hit test and
INK rules are subtle and `scripts/test-layer-model.sh` fuzzes them in C.
web-conformance.md ports that fuzz as a differential test (same random ops
into both models, compare scenes). If that cannot be made to pass, the
fallback is to compile just `engine/layers/layer_model.c` (+ geom headers,
no JS bindings, no Android headers) to a small wasm and keep one model
[inferred: it is portable C, built on the Mac by test-layer-model.sh today].

### Text and fonts

The engine's rule [verified, `engine/raster.c`]: `setFont(N)` makes the
primary face's line height (hhea ascent - descent) N px
(`stbtt_ScaleForPixelHeight`); fallback faces draw at the primary's em size;
`measureText().width` is the shaped width rounded half up; `ascent` is
`trunc(hhea.ascent * scale)`; `height` is N.

Canvas2D `font` is an em size, so the web host sets

```
  em_px = N * unitsPerEm / (hhea.ascent - hhea.descent)
  Inter: 2048 / (1984 + 494) = 0.8265 x N   [verified, fontTools]
  ctx.font = em_px + 'px BInter, BSym, BSym2, BEmoji'
  width    = Math.floor(m.width + 0.5)
```

CSS already draws fallback faces at the same em size, which is the engine's
fallback rule. The ratio is read per face from the font file at load
(Inter-Bold and Hack have their own).

Fonts are the engine's own files, loaded with `FontFace` before the first
frame (`document.fonts.load` for each face). A frame drawn before they load
measures with a system font and lays out wrong, so the host waits.

```
  file                           raw / gzip -9          when
  Inter-Regular + Inter-Bold     0.82 MB / 0.39 MB      always
  Hack-Regular + Hack-Bold       0.63 MB / 0.30 MB      app uses "mono"
  NotoSansSymbols                0.37 MB / 0.21 MB      symbol chain
  NotoSansSymbols2-Regular       1.23 MB / 0.54 MB      symbol chain
  NotoEmoji                      1.98 MB / 1.23 MB      symbol chain
  NotoSansCJKsc-Regular         16.44 MB / 13.59 MB     --fonts cjk only
  Inter subset Latin+punct       0.12 MB / 0.06 MB brotli
                                                        [all verified]
```

Exports may subset each face to the codepoints the closure's string
literals use plus a fixed common set (pyftsubset keeps kerning). A glyph
missing from a subset falls through to the next face, then the browser's
system font, which can change widths, so conformance runs use full fonts.
CJK: without `--fonts cjk` the browser's system CJK font draws it (widths
may differ from the device; acceptable for previews). With it, the font is
split by Unicode block into files under 2 MB, listed in order in the
font-family list.

### Threading

Widget JS runs on the page's main thread in v1, because the compositor is
DOM (cards are elements). This departs from `docs/threading.md` ("JS never
on main"): a runaway widget freezes its tab, and there is no
`js_interrupt`. Acceptable for previews. Later: widget JS in a Worker, each
card an OffscreenCanvas, the main thread only moving elements
[inferred feasible; not needed to ship].

### Later: exact mode (wasm)

The full engine (engine/*.c + QuickJS + HarfBuzz) built with emscripten, as
one more `BerrryHost` (`hosts/web.c`, shaped like the iOS tick API),
drawing `r->base` into a canvas. Pixel-identical to the device by
construction. Estimate: 1.3-1.8 MB wasm raw, ~0.5-0.7 MB brotli (the same
sources as the macOS host runner are 1.84 MB, 662 KB brotli) [verified
inputs, inferred result]. Outside `bridge_net.c` and the hosts, engine/*.c
uses no sys/pty/signal headers [verified], so it should compile as is.
`emcc` is not installed here [verified]. Uses: pixel review of e-ink
dithering, and a second oracle for the conformance harness that runs in
the same browser. Not on the critical path.

## 2. The web host contract

The JS host fills the same roles a `BerrryHost` does, plus the engine's.
It is written to the documented contract (CLAUDE.md, architecture.md),
and web-conformance.md checks it against the C engine.

```
   page (main thread)
   ------------------------------------------------------------------
   pointer / key / wheel events -> input.js -> _runtime.js kernel
   tick loop (rAF / setTimeout) -> timers, http callbacks, nav, render
   base canvas (Canvas2D)          the immediate-mode frame
   card canvases + CSS transforms  env.layers (layers.js model)
   WebGL2 canvases                 env.layers.gl surfaces
   IndexedDB                       env.state / env.fs writes
```

### Input

- Pointer events (mouse, pen, touch) -> down/move/up/cancel in raster px:
  `(clientX - left) * w / cssWidth`. `touch-action: none` on the stage.
  Two pointers -> pinch (scale, midpoint), unless a widget called
  `env.touches()` in the last second (the engine's rule).
- Gesture meaning stays in `lib/_runtime.js`, with thresholds set through
  its `configure()` scaled by `ui_scale` (as iOS does).
- Wheel -> a drag (down, moves, up after 150 ms idle) so `pageList` pages on
  a trackpad [inferred threshold].
- Keys: `keydown` -> engine names (`Enter`, `Backspace`, `Escape`, arrows,
  `Tab`, letters), `text` from `event.key` when one character. Ctrl/Meta+C/V
  stay with the browser. Escape and the browser Back button mean Back (one
  `history` entry per nav push, `popstate` -> `env.back()`).
- Touch browsers get the engine's overlay keyboard, ported in input.js
  (`keyboardInset` < 0), as on the Kindle. Desktop: hardware keys.
- The stage has `tabindex=0` and takes keys only when focused, so an
  embedded preview never steals keys from the page around it.

### Timers and frames

One tick loop. A tick drains due timers, http callbacks and nav requests,
runs `onInput`/`render` when a render is pending, then steps the layer
model. Next tick: `requestAnimationFrame` while layers animate (VSYNC) or a
render is pending, `setTimeout` to the next timer deadline otherwise, none
when idle. INK cadence keeps the engine's rules (moves land in one frame,
C-made frames throttled to `ink_frame_ms`). A hidden tab gets no rAF;
timers keep a 1 s beat.

### Network: env.http is fetch, CORS applies

- `env.http(url, {method, body, headers, binary}, cb)` -> `fetch`;
  `binary` -> `res.bytes` (`Uint8Array`); failures -> `{status: 0, error}`
  so `netErrorText` shows "Offline - no network".
- Weather calls `api.open-meteo.com`, `geocoding-api.open-meteo.com`,
  `nominatim.openstreetmap.org` and `http://ip-api.com` [verified, grep].
  berrry.io's external-apis doc lists the first three as CORS-friendly
  [verified]. `http://` from an `https://` page is blocked as mixed content
  [inferred], so that fallback fails and the app uses another path or a
  fixture.
- berrry.io documents no CORS/fetch proxy [verified: absent from its docs].
  The exporter warns for every literal `http://` host and every host not on
  a known-CORS list. HTTP fixtures (section 3) answer first when present.
  The dev server adds `/proxy?url=` for local use only.

### fs and state

- The closure is a read-only virtual tree (a `Map` path -> bytes, fetched
  from the export or lazily from the dev server), mounted at the module
  root so `VIBE_ROOT`/`VIBE_DATA` paths resolve the engine's way.
- Writes (`env.fs.write`, `env.state`, `env.close` deletes) go to an
  overlay persisted in IndexedDB per preview id. State saves keep the
  kernel's policy (`stateDirty`/`stateDue`, ~2 s debounce, save before
  destroy), plus a save on `pagehide`. A toolbar Reset clears the overlay.
- `env.cache` / `env.scratch` / `env.cacheShared`: in-memory, JSON-only,
  same semantics (cache survives a hot reload, scratch does not).
- Later, optional: back `env.state` with berrry.app's per-user
  `/api/data/:key` when the viewer is signed in [verified the endpoint
  exists; wiring inferred].

### Capabilities

`env.capabilities` is set (the web is not the Android reference runtime),
computed at start:

```
  true    web (new identity key; add it to porting.md), fsRead fsWrite
          timers childRender routeStack layers touch overlayKeyboard
          network (navigator.onLine) openUrl (window.open)
          share (navigator.share exists) appGl (WebGL2 came up)
  mode    eink (e-ink preview mode), hardwareKeyboard
  false   androidJni contentProvider ... telephony sms pty terminal
          webview camera gps audio (v1) framebuffer
```

A capability is true only when web-conformance.md's honesty check sees
its API on the web objects. `audio`, `audioCapture`, `camera`, `gps` are
possible later (WebAudio, getUserMedia, Geolocation) through web backends in
the layer-4 libs (`_tone.js`, `_mic.js`, `_camera.js`,
`providers/location`).

### Layers: the DOM compositor

- layers.js is the model (scene, matrices, opacity, clip, parent, clock,
  hit test, damage, cadence). It is the only source of truth: hit tests,
  `env.layers.stats()` and conformance scene dumps read it, never the DOM.
- compositor-dom.js mirrors the scene each frame: one `<canvas>` per card
  (its texture: painted once, replayed while `version` is unchanged),
  `transform: matrix(...)`, `opacity`, clip via a wrapper with
  `overflow: hidden`, z order by DOM order. No CSS transitions: on VSYNC
  the model interpolates and the compositor writes each step; on INK it
  writes the settled value once.
- The base frame (immediate-mode ctx) is the bottom canvas; damage-limited
  redraws are a later optimization.
- `env.layers.gl`: one OffscreenCanvas WebGL2 context, an FBO per GL
  surface, the command stream replayed by gl.js (shaders, buffers,
  uniforms, draws), each touched surface read back into its texture for
  the CPU compositor. Planned: a GL compositor that samples the FBO
  textures directly and drops the readback.

### Resize, devicePixelRatio, frames, e-ink mode

```
  device  fixed raster (600x800, 1084x2412, ...); every canvas's backing
          store is raster px, CSS-scaled to fit (pixelated when >= 1x)
  fluid   raster = CSS size x devicePixelRatio, ui_scale = dpr; the app
          reflows as on a real host
```

Frame presets (`--frame`), shared with the Mac export:

```
  mp01     600x800, e-ink mode, bezel + keyboard strip art
  a142     1084x2412, dpi 420, VSYNC, color, rounded corners + safe area
  ipad     1640x2360, VSYNC, color
  kindle   1236x1648, dpi 300, e-ink mode
  none     bare stage (embeds, fluid)
```

E-ink mode ports the engine's gray path: `setColor`/`clear` reduce to gray
when set, images draw as luma, `blitLuma` dither options as in raster.c,
INK cadence, `capabilities.eink` true. An optional refresh flash (invert the
damage rect for one frame) is a toolbar toggle, off by default. Color mode
adds the paper palette (`setPaper`) for LCD hosts, as the engine does.

## 3. Packaging one preview

### File closure

Shared with the Mac export (`docs/mac-berrry-os.md` bundles the same list
into a `.app`): **`scripts/app-closure.mjs <spec> [--fixture name]
[--state f.json]` -> `closure.json`**:

```
  {
    "spec": "app.orrery@full",
    "entry": "apps/time/orrery@full/index.js",
    "files": [ {"path": "apps/time/orrery@full/index.js", "sha256": "..."},
               {"path": "apps/time/orrery@full/icon.js", ...},
               {"path": "lib/_stdlib.js", ...}, {"path": "lib/_runtime.js"},
               {"path": "lib/_tone.js"}, {"path": "providers/location/index.js"},
               {"path": "fonts/Inter-Regular.ttf"}, ... ],
    "state": {...}, "fixtures": "...", "hosts": ["api.open-meteo.com", ...],
    "requires": ["network"], "warnings": ["http://ip-api.com: mixed content"]
  }
```

Two passes:

1. **Static.** The app dir (`index.js`, `icon.js`, `_*.js`, `link-params`,
   assets), then `require('...')` literals resolved with the engine's rules
   (`resolve_module_path` in `engine/modules.c`: relative, module root,
   `lib/`, `providers/`, the `_android` special case) [verified],
   recursively. Plus stdlib, runtime, fonts.
2. **Dynamic.** Run the host runner (`--settle-ms`) and parse its
   `required X -> path` lines (`modules.c:510`) [verified]. Catches
   computed names and `env.render` children. A small host-neutral engine
   addition, `BERRRY_TRACE_FILES=1`, makes `fs.c` print every `env.fs` read
   and image load so data files join too. `--hit-seq` runs reach deeper
   screens. The web host can log the same thing, and the two lists are
   compared in conformance.

The home launcher closure is the union of its tiles' closures, filtered by
`requires`.

### Output

`scripts/export-web.sh <spec> --out dir [--frame mp01] [--fixture name]
[--state f.json] [--fonts cjk] [--single-file]`:

```
  dir/
    index.html          page shell: frame, toolbar (Reset, E-ink, Fit),
                        a "Remix on Berrry" footer link (berrry.app rule)
    berrry-web.<hash>.js  the web host, shared by every preview
    bundle.json         {spec, params, frame, caps overrides, files[]}
    app/...             the closure, same relative paths as the module root
    fonts/...           faces (subset or full) + their metrics
    state/...           seeded state (from --state or the fixture)
```

Plain files, not one archive, so a republish changes only what changed.
`--single-file` inlines all of it (base64 for binaries) into `index.html`
for mailing; a single app without CJK is ~1-2 MB [inferred].

### Seeding state and fixtures

- `--state f.json`: the instance's state, as the host runner's `--state`
  (and no stale route file, the `--no-restore` gotcha).
- `--fixture name`: a dir under `hosts/kindle/fixtures/` (food, recipes,
  roadtrip, schedule, sfevents today [verified]) becomes `data/`. Same flag
  and dirs as `render-app-host.sh --fixture`.
- `--fakes fx.json`: the testbed provider fakes. The engine loads them as a
  JS prelude (`testbed/fake_jni_prelude.h`, per CLAUDE.md); the web
  host loads the same prelude source [inferred, not traced].
- HTTP fixtures, new: `fixtures/<name>/http/<host>/<path>.json`, answered
  before `fetch`. The host runner reads the same files, which also makes
  conformance runs of network apps deterministic.

Same formats for the Mac export and for web-conformance.md timelines.

## 4. Where it is used

```
  local dev     scripts/web-serve.mjs [spec]   (node, no deps)
                serves os/ and web/ live;
                files are fetched lazily (no closure step); fs.watch ->
                server-sent event -> the host reloads changed files and
                re-evaluates stdlib, kernel and widgets, keeping env.state,
                the nav stack and env.cache (the device's hot reload
                contract). /proxy?url= for CORS, dev only.
  PR review     an agent runs export-web.sh + publish-berrry.mjs for the
                apps a PR touches and links the preview in the PR.
  docs          <iframe src="https://<name>.berrry.app/#p/orrery"> with
                --frame none; keys only when the stage has focus.
  OS demo       spec = the home launcher, closure = every app whose
                requires the web meets. One more preset.
  thumbnails    still the host runner PNG (icon.js for favicon/og:image),
                shared with the Mac .app icon.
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

berrry.app serves `.wasm` and other binary files (confirmed by the
berrry.app owner, 2026-11-29), so fonts, images and (in exact mode)
engine.wasm are ordinary app files. Still unchecked: the exact MIME type for
`.wasm` (`application/wasm` is needed for `instantiateStreaming`; otherwise
the host uses `fetch` + `WebAssembly.instantiate`, which works with any
type) and a fetch proxy. COOP/COEP headers are needed only for wasm threads,
which this design avoids.

What that means for the design:

- **The 2 MB cap.** The host bundle is far under it. Every default font
  file is under it (NotoEmoji, the largest, is 1,982,596 B) [verified]; CJK
  only as block-split files. Exact mode's wasm (est. 1.3-1.8 MB) fits with
  little margin, so its build checks the size.
- **App count is the scarce resource**, not bytes: 10 apps on Free and 30
  creations per hour. So one gallery app, not one app per preview:

```
  berrry-previews.berrry.app          one gallery app (create once)
    index.html                        picks a preview from the URL hash
    berrry-web.<hash>.js              shared host
    fonts/...                         shared faces
    p/orrery/bundle.json + app files  one dir per preview
    p/weather/...
  https://berrry-previews.berrry.app/#p/orrery
  https://berrry-previews.berrry.app/#p/orrery?frame=mp01
```

  A PR preview is `p/pr-<n>-<app>/`, pushed with `PUT` and
  `message: "PR #n: app.orrery"`; the berrry.app version history is the
  preview history, and `activate: false` stages a version without
  switching the live one. A second app (`berrry-os-demo`) holds the
  whole-OS demo. Old PR dirs are dropped with a full-file `PUT` [inferred:
  the docs describe replacements, not deletes; verify].
- **The publisher.** `scripts/publish-berrry.mjs <export-dir> --app
  berrry-previews --as p/orrery [--stage] [--message ...]` (node, no deps;
  Ed25519 via `node:crypto`):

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
- **Agents.** `export-web.sh app.foo@full --out build/web/foo` ->
  `publish-berrry.mjs build/web/foo --as p/foo` -> paste the URL. On-device
  the same two commands run under bionic node (no native build involved).
  Agents never hand-edit the published `index.html`; it is generated.
- **Remix.** The page shell carries the "Remix on Berrry" link. A remix
  copies plain files that run without our tooling.

## 6. Effort ladder

The conformance harness comes first, before most API work, so every API
lands already checked against the C engine.

```
  W0  harness + skeleton                                      ~4 days
      dev/apidump@full, docs/api/manifest.json, timeline format,
      tools/conform/run-c.sh + run-web.mjs + diff.mjs,
      BERRRY_TRACE_CALLS in the engine, the determinism prelude.
      hosts/web/host renders app.clock@full one frame.
      Proves: the loop runs end to end; the API gap is a list, not a guess.
  W1  ctx + text                                              ~4 days
      all 52 ctx functions, size rule, fallback faces, ellipsis,
      align/baseline, gray path. Gate: dev/conform_text, app.canvas@full
      pages trace-equal.
  W2  env core                                                ~5 days
      modules, state/cache/scratch, timers, fs, child render + instances,
      route stack, nav. Gate: micro-fixtures + 10 apps trace-equal at
      600x800 INK.
  W3  input                                                   ~3 days
      input.js dispatch + overlay keyboard under _runtime.js. Gate:
      gesturetest timeline (one finger = one page change), focus tests.
  W4  layers                                                  ~5 days
      layers.js model + DOM compositor + differential fuzz. Gate:
      layertest, layerparent, uipager, uitree scene-equal.
  W5  GL                                                      ~2 days
      gl.js on WebGL2. Gate: orrery, lantern, tidepool, lavalamp, synthwave
      scene-equal; pixels reported.
  W6  packaging + berrry.app                                  ~3 days
      app-closure.mjs, export-web.sh, publish-berrry.mjs, gallery app.
  W7  dev server                                              ~1-2 days
      web-serve.mjs, lazy files, reload, /proxy.
  W8  full corpus + CI                                        ~3 days
      every portable app x 3 geometries x INK/VSYNC, HTML report,
      workflow file, pre-commit hook.
  W9  later                                                   open
      audio, geolocation, worker mode, whole-OS demo, exact mode (wasm),
      Safari/Firefox text reports.
```

Total to "interactive previews of every portable app, published, under a
gating conformance suite": about 6-7 weeks of focused work [inferred].
W0-W2 is the go/no-go: if 10 ordinary apps cannot be made trace-equal,
switch the plan to exact mode.

Portable set: at least the ~34 apps the Kindle runs (same capability gates),
plus network and layer/GL apps the Kindle cannot run (weather, map tiles
from CORS-friendly servers, the five shader demos). Not: terminal, agent
apps, wine, content providers, telephony [inferred from the capability
table].

## Overlap with the Mac design (docs/mac-berrry-os.md)

Share, do not duplicate:

- `scripts/app-closure.mjs` and `closure.json`.
- Seeding: `--state`, `--fixture`, `--fakes`, HTTP fixtures; and the
  timeline format of web-conformance.md, which a Mac host can run as well.
- Icon rendering: `icon.js` -> PNG via the host runner (Mac `.app` icon,
  web favicon/og:image).
- Frame presets and per-preset capability overrides.
- Engine debug switches both want: `BERRRY_TRACE_FILES`, `BERRRY_TRACE_CALLS`.

## Open questions

1. `.wasm` MIME type on berrry.app (exact mode only).
2. Is the 2 MB file cap 2,000,000 or 2,097,152 bytes, and can a plan raise
   it?
3. Can a `PUT` delete files, or only replace them? Decides PR-preview
   cleanup.
4. Should previews ever use the viewer's berrry.app account (state in
   `/api/data`), or stay anonymous with IndexedDB? Default: anonymous.
5. Microtask timing: the browser drains promise jobs after every host
   callback, the engine at its `drain_jobs` points. If conformance shows
   async-heavy apps diverging, align the engine's drain points (web-conformance.md,
   "Known sources of divergence").
