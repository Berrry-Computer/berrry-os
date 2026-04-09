# Native vs JS Split

A look at what Vibe OS does in C versus what it delegates to JS widgets,
and what could realistically move between the two layers.

## Overall architecture

```
     JS LAND (widgets)        │      NATIVE LAND (C)
     vibe/apps/*.js           │      app/jni/*.c
                              │
  ┌───────────────────┐       │   ┌────────────────────┐
  │ widget module     │       │   │ NativeActivity     │
  │ init / render /   │       │   │ main loop (ALooper)│
  │ destroy           │       │   │ inotify hot-reload │
  └─────────┬─────────┘       │   └─────────┬──────────┘
            │ ctx.* env.*     │             │ needs_render
            ▼                 │             ▼
  ┌───────────────────┐  JSC  │   ┌────────────────────┐
  │ drawing calls     │◀─────▶│   │ jsc_bridge.c       │
  │ system calls      │  FFI  │   │ marshals args,     │
  │ touch/key handlers│       │   │ applies x/y offset │
  └───────────────────┘       │   └─────────┬──────────┘
                              │             │
                              │             ▼
                              │   ┌────────────────────┐
                              │   │ fb_*  framebuffer  │
                              │   │ 600×800 RGBA       │
                              │   │ → ANativeWindow    │
                              │   └────────────────────┘

  ── DONE IN JS ──            │   ── DONE IN NATIVE ──
  • app logic, state          │   • pixel rasterization
  • layout & composition      │   • stb_truetype glyphs
  • launcher, clock,          │   • PTY + terminal grid
    weather, terminal UI,     │   • HTTP, GPS, haptics,
    radio UI, settings        │   • radio (MediaPlayer)
  • per-widget JSON state     │   • clipboard, intents
  • require()-shared stdlib   │   • inotify hot reload
                              │   • JSC eval + bridge
```

## Input handling split

Roughly **30% policy in JS, 70% mechanics in C**.

**Native does** (in `input.c`, 353 lines):
- Raw Android keycode → name string (`"a"`, `"Enter"`, …)
- Alt-layer character map (Minimal Phone kcm — Q→&, W→1, E→2, …)
- Modifier latching: Alt / Sym / Ctrl (right-shift) / Command — sticky for one keypress
- Shift→uppercase resolution
- Per-frame text accumulation buffer
- Hit-zone registry (max 128 zones, reverse-order test for z-order)
- Touch state machine: DOWN/MOVE/UP → tap vs hold (>500ms) vs swipe (>50px) vs drag
- Swipe direction classification (up/down/left/right)
- Drag lifecycle (start after hold+move, end on UP)

**JS gets** (per frame in `env.input`):
- `key` — name string
- `text` — resolved character (already case- and Alt-mapped)
- `alt / sym / ctrl / command` — modifier flags
- `hit` — id of tapped hitZone (already resolved)
- `pressed` — id currently held (for press-inversion buttons)
- `touch.{x,y,type,active}` — `type` is `"tap"` or `"hold"`
- `swipe.{dir,active}` — direction already classified
- `drag.{x,y,active,ended,start_x,start_y}`

**JS only decides:**
- Which hitZones to register each frame (`env.hitZone(x,y,w,h,id)`)
- What to *do* with `hit` / `key` / `swipe.dir` (routing, state changes)
- Custom key remapping (e.g. calculator widgets mapping bare letters to digits)

JS never sees raw keycodes, never does swipe-threshold math, never tracks press
timing, never resolves Alt layers. It only sees cooked semantic events and
reacts.

## What could move from native to JS

```
┌──────────────────────────────────────────────────────────┐
│       WHAT CAN MOVE FROM NATIVE → JS  (~9.5k LOC)        │
└──────────────────────────────────────────────────────────┘

  MOVE  (~500 LOC, easy wins)
  ┌────────────────────────────────────┐
  │ • widget spec parse + nav stack    │ widget.c   136
  │ • modifier latching, swipe/drag    │ input.c    ~200
  │ • alt-layer keymap (→ JSON)        │ input.c    ~120
  │ • per-widget JSON state save       │ jsc_bridge ~50
  └────────────────────────────────────┘
              ▲ pure logic, no perf cost

  MAYBE  (~1000 LOC, cost > benefit)
  ┌────────────────────────────────────┐
  │ • glyph layout loop  (font.c)      │  ← per-glyph FFI
  │ • shape primitives   (renderer.c)  │  ← per-pixel FFI
  │ • vt100 parser       (terminal.c)  │  ← per-byte FFI
  └────────────────────────────────────┘
              ▲ JSC marshalling kills it on e-ink

  STAY NATIVE  (~7000 LOC, must be C)
  ┌────────────────────────────────────┐
  │ jsc_bridge.c   2455  (the bridge)  │
  │ jni_bridge.c   1616  (JNI thunks)  │
  │ terminal.c     1379  (PTY/forkpty) │
  │ webview_wpe.c   991  (WebKit C++)  │
  │ main.c          734  (ALooper/ANW) │
  │ loader.c        447  (dlopen)      │
  │ net.c           353  (Java MP/HTTP)│
  │ font.c          256  (stb_truetype)│
  │ renderer.c      230  (pixel loops) │
  └────────────────────────────────────┘
              ▲ syscalls, JNI, hot pixel paths

  ───────────────────────────────────────
  realistic delete budget:  ~500 LOC
  realistic stretch:        ~1500 LOC
  hard ceiling:             ~2500 LOC
```

### Easy wins (~500 LOC deleted)

| Native today | Why JS is fine |
|---|---|
| `input.c` modifier latching, swipe/hold/drag classification (~250 lines) | Pure state machine over events. C only does it because that's where AInputEvent arrives. Expose raw `{down, up, move, x, y, t}` to JS, do the rest in `_stdlib.js`. |
| Hit-zone storage + reverse-order test (~60 lines) | Trivial JS array + loop. Saves a JS→C round-trip per `env.hitZone` call. |
| Alt-layer keymap + keycode→string table (~120 lines) | Two switch tables. Pure data. Belongs in `_stdlib.js` next to the keyboard layout doc. |
| Widget spec parsing + nav stack (`widget.c`, 136 lines) | String parsing and an 8-deep stack. Zero reason for it to be C. |
| Per-widget JSON state save/load | JS already produces the JSON; C just `fopen`+`fwrite`. Move to JS via a single `env.fs.writeAbs(path, data)`. |
| Testbed request handler (~80 lines in main) | Read JSON, render widget, write PNG — JS could orchestrate; only `stb_image_write` needs a thin C export. |

### Hard middle (could move, but cost > benefit)

| Native today | Tradeoff |
|---|---|
| `font.c` measureText/fillText loop (~256 lines) | stb_truetype itself must stay C. The per-glyph layout loop *could* be JS calling `ctx.drawGlyph(codepoint, x, y)`. You'd pay one JSC call per glyph — ~50–200 calls per render. On JSC arm64 that's ~5–15 ms extra per frame on e-ink. Probably not worth it. |
| `renderer.c` shape primitives (~230 lines) | fillRect/drawLine/circle. Pure pixel loops. Could be JS writing into a typed-array view of the framebuffer — *if* JSC exposed direct ArrayBuffer-backed memory. Today the bridge marshals every call, so moving these would 100× the JS workload per frame. **Stay native.** |
| `terminal.c` vt100 parser (~600 of 1379 lines) | The parser runs on every byte of shell output. Moving it would tank `cat` / `tail -f` throughput. The PTY ioctls themselves have no JS equivalent and must stay C. |

### Cannot move (~7000 LOC)

- **`jsc_bridge.c` (2455)** — by definition, the bridge itself is C.
- **`jni_bridge.c` (1616)** — JNI thunks for HTTP, GPS, haptics, radio, clipboard, intents. JS *uses* these; the JNI calls themselves must be C.
- **`terminal.c` (1379)** — PTY (`forkpty`, termios, signal handling, vt100 parser).
- **`webview_wpe.c` (991)** — WPE WebKit C++ API binding. Untouchable.
- **`main.c` (734)** — NativeActivity lifecycle, ALooper, ANativeWindow buffer locking.
- **`net.c` (353)** — JNI thunks to Java MediaPlayer / OkHttp.
- **`loader.c` (447)** — dlopen of `libvibe_real.so`.

## Recommended order of work

If the goal is "make the C smaller and the JS more capable," highest leverage first:

1. **Move all of `widget.c` (spec parse + nav stack) to JS.** 136 lines deleted, zero performance cost, makes navigation hackable from `_stdlib.js`. *Easy.*
2. **Move modifier latching + swipe/drag classification out of `input.c`.** Expose raw `{key_down, touch_down/move/up}` events; do the cooking in `_stdlib.js`. ~200 lines deleted, and now widgets can override behavior (e.g. a drawing app wanting different swipe thresholds). *Medium.*
3. **Move the alt-layer keymap to JSON in `vibe/`.** Lets you re-flash the keyboard layout without rebuilding. ~120 lines deleted. *Easy.*
4. **Move JSON state persistence to JS.** Trade C's `fopen` for `env.fs.write`. ~50 lines deleted, plus JS gets explicit control over *when* to save (right now it saves after every render, which is wasteful). *Easy.*

Total: ~500 lines of C deleted, hot reload becomes more fun, no perf regressions. That is the realistic budget.

What you should **not** move: anything in the per-pixel hot path (font glyphs, primitives, framebuffer writes), and anything that's a thin shim over a syscall/JNI call (HTTP, PTY, location, audio). Those are C because they have to be, not because nobody got around to porting them.
