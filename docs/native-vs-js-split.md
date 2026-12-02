# Native vs JS Split

A look at what Berrry OS does in C versus what it delegates to JS widgets,
and what could realistically move between the two layers.

> **Historical.** This analysis was written against Android's original
> JavaScriptCore runtime (`hosts/android/jni/main.c`, `jsc_bridge.c`, `renderer.c`,
> `font.c`, `terminal.c`, `widget.c`, `jni_bridge.c`), which was deleted in
> October 2026. Android now runs the shared QuickJS engine (`engine/*.c`,
> hosted by `hosts/android/jni/host_android.c` + `jni_bridge_qjs.c`); the same split
> holds there (raster, glyphs and the VT parser stay native in `engine/`).
> The current picture: [architecture.md](architecture.md).

## Overall architecture

```
     JS LAND (widgets)        │      NATIVE LAND (C)
     vibe/android/eink/       │      hosts/android/jni/*.c
     minimal_phone/apps/      │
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
- Raw touch capture: DOWN/MOVE/UP/CANCEL with coordinates and a ms clock

Since architecture step 2 the touch state machine (tap vs hold >=500ms vs
swipe >=50px in <300ms vs drag, swipe direction, drag lifecycle) is the
shared JS kernel `lib/_runtime.js` (`__runtime.touch`), as are keyboard focus,
bubbling and default Back. `input.c` reports raw phases through
`input_set_gesture_kernel` and applies the answer. Widgets still see only the
cooked fields below; the kernel is host API, not widget API.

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
  │ webview.c       545  (WebView JNI) │
  │ main.c          734  (ALooper/ANW) │
  │ loader.c        447  (dlopen)      │
  │ net.c           353  (Java MP/HTTP)│
  │ font.c          256  (stb_truetype)│
  │ renderer.c      230  (pixel loops) │
  └────────────────────────────────────┘
              ▲ syscalls, JNI, hot pixel paths

  ───────────────────────────────────────
  done so far:              ~150 LOC  (widget.c parser)
  realistic on one session: ~350 LOC  (+ input cooking, MOVE #2)
  hard ceiling:            ~2500 LOC  (everything but bridge/JNI/PTY)
```

> **Note:** the ~500 LOC "easy wins" estimate originally in this doc was
> off by roughly 2×. After executing MOVE #1 (widget.c parser) and
> auditing the rest, only one other item (input cooking) is a real LOC win;
> the others are either feature wins (reflashable keymap), API breaks
> dressed as refactors (state save), or *more* FFI traffic, not less
> (hit-zone storage). See the revised "Easy wins" table below.

### Easy wins — what actually pencils out

The original "~500 LOC, easy wins" estimate proved over-optimistic once I
started executing it. Only one item was as cheap as the doc claimed; the
others either added comparable parser/bridge code, broke widget APIs, or
needed bridge hooks that complicate the JSC integration. The honest table:

| Native today | Reality | Verdict |
|---|---|---|
| **Widget spec parser** (`widget.c`, ~100 lines of `widget_parse_spec` + `WidgetSpec` + `widget_size_to_height`) | The vertical-stacking layout in `main.c` was already a vestige — `boot.txt` only ever has one line (the launcher), rendered full-screen. Deleting the parser meant deleting the layout code with it. **Done in commit `15e0bb2`**, ~147 LOC removed across `widget.c`/`widget.h`/`main.c`. | ✅ **Done** |
| **Per-widget JSON state save** (`state_save`/`state_load` in `jsc_bridge.c`, ~50 lines) | C uses `JSValueCreateJSONString` (a JSC API) and auto-saves on init/render lifecycle. Moving to JS means widgets call save explicitly — that's a 50-widget API break, not a 50-line refactor. The C code is small *because* it leans on JSC's serializer; JS would need its own auto-save hook in stdlib (which means a per-render bridge callback) to preserve the current behavior. | ⚠️ **Bigger than it looks** |
| **Alt-layer keymap → JSON** (`alt_char_for_keycode` 17 lines, `keycode_to_string` 57 lines) | Replacing two switch tables with a file-loaded array adds ~50 lines of parser + lookup wrappers. Net LOC delta is roughly break-even (~−4 lines). The actual *value* is "reflash layout without rebuild," which is a feature win, not a code-size win. | 🟡 **Feature, not deletion** |
| **Hit-zone storage + reverse-order test** (~60 lines) | Doc said "saves a round-trip per `env.hitZone`" — but hit *registration* happens in JS, hit *testing* happens in C on the touch event. Moving the array to JS means the C touch handler now has to FFI back into JS to ask "what's at (x,y)?" — *more* round-trips, not fewer, and on the latency-sensitive path. | ❌ **Doc was wrong** |
| **Modifier latching + swipe/hold/drag classify** (~200 lines in `input.c`) | Self-contained state machine, real candidate. But: needs a per-frame bridge hook so `_stdlib.js` can cook raw events into `env.input.{key,text,hit,swipe,drag}` *before* widget render, otherwise every widget needs an explicit `cookInput(env)` call. The hook is doable but invasive (touches the hot path), and a bug here breaks all input across all 50 widgets. Worth doing — **with on-device verification**. | 🟠 **Real win, real risk** |
| **Testbed request handler** (~80 lines in `main.c`) | JSON parsing with `strstr` hacks, file IO, PNG writing. Could move to JS — but the testbed is a dev tool, not a hot path, and the C version doesn't cost anything at runtime. Moving it costs more than it saves. | 🟡 **Not worth it** |

**Realistic delete budget after auditing:**
- Done: ~147 LOC (`widget.c` parser)
- Achievable in one focused on-device session: ~200 LOC (input cooking → stdlib, MOVE #2)
- Beyond that: feature wins, not LOC wins

The original "~500 LOC easy" budget was off by ~2× because it didn't account
for the parser/bridge/API overhead that comes with moving each item. The
real ceiling for "make C smaller" without changing widget APIs is closer to
~350 LOC, and reaching it requires the bridge hook for input cooking.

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
shaping, no BiDi; UTF-8 with a native fallback chain) and rewriting it in JS doesn't enable any feature
the C version blocks. (The fallback chain this paragraph once called missing
landed natively, in font.c and the Kindle runner.) **Stay native** —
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
- **`webview.c` (545)** — Android WebView JNI bridge.
- **`main.c` (734)** — NativeActivity lifecycle, ALooper, ANativeWindow buffer locking.
- **`net.c` (353)** — JNI thunks to Java MediaPlayer / OkHttp.
- **`loader.c` (447)** — dlopen of `libvibe_real.so`.

## Recommended order of work

Revised after executing MOVE #1 and auditing the rest:

1. ~~**Move `widget.c` spec parser.**~~ ✅ Done in `15e0bb2`. 147 LOC deleted, zero perf cost. The nav stack itself stayed in C — it's only ~30 lines in `jsc_bridge.c` and tightly coupled to `main.c`'s render-on-nav-change loop; moving it isn't worth disturbing that path.
2. **Move modifier latching + swipe/drag/hold classification to `_stdlib.js`.** *Medium, ~200 LOC.* Requires a new bridge hook: stdlib registers `_cookInput(rawEvent)` and the C bridge calls it once per frame before invoking widget render. This preserves the current `env.input.{key,text,hit,swipe,drag}` shape so all 50 widgets keep working unchanged. **Needs on-device verification** — input is the most-touched code path in the system and a regression would brick navigation.
3. **Move keymap to a data file** *(feature, not deletion).* Replace both `keycode_to_string` and `alt_char_for_keycode` with init-time-loaded lookup tables from `vibe/keymap.txt`. Net LOC change is ~−4 (parser eats most of the deletion), but the layout becomes reflashable without `make ndk`. Worth doing for the UX of swapping keyboards, not the code-size savings.
4. ~~**Move JSON state persistence to JS.**~~ Skipped. The doc said "trade `fopen` for `env.fs.write`" but the C side leans on JSC's `JSValueCreateJSONString` and a debounced auto-save tied to the render lifecycle. Moving it to JS *while preserving auto-save* needs the same per-frame bridge hook as item 2 plus a stdlib state-tracking layer; moving it *without* auto-save means every widget has to call save explicitly — a 50-widget API break for a 50-line C deletion. Bad trade.

Realistic total: **~350 LOC C deleted**, plus reflashable keymap as a side benefit. Half the original estimate, but real and verifiable.

What you should **not** move: anything in the per-pixel hot path (font glyphs, primitives, framebuffer writes), and anything that's a thin shim over a syscall/JNI call (HTTP, PTY, location, audio). Those are C because they have to be, not because nobody got around to porting them.
