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

The pattern is the same in all three cases: JSC calls are cheap *individually*
(~5 µs each on arm64) but ruinous *in aggregate*. Anything inside an inner loop
that runs hundreds-to-thousands of times per render falls off a cliff once you
make it pay an FFI tax per iteration.

#### `font.c` — measureText / fillText (~256 lines)

What it does today: walks the input string codepoint-by-codepoint, looks up each
glyph in the stb_truetype info struct, computes its advance + kerning, and
either measures the bounding box or rasterizes 8-bit alpha into the framebuffer
with sub-pixel positioning. All of this happens inside one C function per call.

Hypothetical JS version: bridge exposes `ctx.glyphAdvance(cp, fontSize)` and
`ctx.drawGlyph(cp, x, y, fontSize)`, JS does the layout loop. Per-render cost:

- Average widget render touches ~80 glyphs (date strings, button labels, list
  rows). The launcher icon grid is closer to 200. Terminal render is 60×38 ≈
  2280 cells.
- Each glyph becomes 2 JSC calls (advance + draw) → ~160–4500 FFI crossings
  per frame. At ~5 µs per call that's 0.8–22 ms of pure marshalling overhead
  added on top of the actual rasterization.
- E-ink full refresh is ~200 ms so the *display* is not the bottleneck — but
  burning 22 ms of CPU on a Cortex-A53 to render a single terminal frame means
  battery drain and noticeably laggier scrolling.

There is no architectural payoff: the layout logic is dead-simple (no complex
shaping, no BiDi, ASCII only) and rewriting it in JS doesn't enable any feature
the C version blocks. The only thing it would unlock is widget-side font
fallback chains, which we don't have any user demand for. **Stay native** —
revisit only if we add a compositor that batches glyphs into a single draw call.

#### `renderer.c` — shape primitives (~230 lines)

What it does today: fillRect, drawLine (Bresenham), fillCircle / drawCircle
(midpoint), strokeRect. Each function writes ABGR pixels directly into the
framebuffer with clip-rect tests inlined. fillRect alone gets called ~30–60
times per launcher frame.

Hypothetical JS version requires picking a bridge model, and *every* model is bad:

1. **Per-call FFI** (`ctx.fillRect(x,y,w,h)` becomes a JS function that walks
   pixels via more JSC calls): a 100×30 fillRect would do 3000 FFI crossings
   instead of one. This is 1000× slower. Non-starter.
2. **Typed-array view of framebuffer**: JS gets a `Uint32Array` over the raw
   ABGR buffer and writes pixels directly. JSC *does* support
   `JSObjectMakeTypedArrayWithBytesNoCopy`, so this is technically possible.
   But: (a) pixel loops in JS arm64 are ~3–5× slower than C even with JIT,
   (b) clip-rect logic has to be reimplemented in JS for every primitive,
   (c) every widget render now competes with the C side for cache lines on the
   2.4 MB framebuffer, and (d) we lose the option to retarget the renderer
   (e.g. for an offscreen scratch buffer) without touching every widget.
3. **Display list** (JS builds a list of `{op, args}` records, C executes):
   moves the orchestration to JS but keeps the hot path in C. This is the only
   model that doesn't regress, but it adds a layer of indirection and a
   serialization step for *zero* expressiveness gain — JS already calls
   `ctx.fillRect` and the display list would be the same call set.

The primitives are 230 lines of "boring code that runs a lot." Moving them
buys nothing and risks frame-time regressions that are hard to claw back.
**Stay native.**

#### `terminal.c` vt100 parser (~600 of 1379 lines)

The parser is a state machine over every byte coming out of the PTY master fd.
Idle shell: ~0 bytes/sec. `ls`: a few hundred. `cat largefile`, `tail -f`,
`make` output, `vim` redraws: 50 KB/sec sustained, with bursts into the MB/sec
range. Every byte either advances the parser state (ESC, CSI, OSC, intermediate,
final), updates a cell in the 60×38 grid, mutates cursor/SGR/scroll-region
state, or gets discarded as a NOP. There is no "batch this in JS" trick that
helps — the state transitions happen one byte at a time and can't be reordered.

Three things rule out a JS port:

1. **Throughput**: at 50 KB/sec with even one FFI call per byte, that's 50,000
   crossings/sec ≈ 250 ms/sec of pure bridge overhead. The terminal would
   appear to run at 25% of real speed. Bursts (`cat` of a log file) would
   visibly stall the UI thread.
2. **The parser is not the interesting part**: the actually-tricky terminal
   code is the *PTY layer* — `forkpty`, `tcsetattr`, signal forwarding, window
   resize via `TIOCSWINSZ`, EIO handling on child exit, `waitpid` reaping.
   None of this has a JS equivalent and *all* of it has to stay C regardless.
   Moving the parser would split one cohesive subsystem into two halves
   communicating across a bridge, for negative benefit.
3. **No JS-side wins**: the only thing widgets need from the terminal is the
   rendered cell grid + cursor position. They already get that via
   `env.termRender()`, which draws the whole grid in one C call. Exposing the
   parser to JS would not enable a single feature we don't already have.

In short: the C-ness of `terminal.c` is not an accident of "nobody ported it
yet." It's a hard requirement of the syscalls it makes (`forkpty`, `ioctl`,
`select`, `waitpid`, `kill`), the throughput it has to sustain, and the fact
that the byte-stream parser and the kernel-side PTY are *the same subsystem* —
splitting them across an FFI boundary is architectural damage with no upside.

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
