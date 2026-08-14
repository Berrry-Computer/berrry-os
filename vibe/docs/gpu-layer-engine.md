# GPU Layer Engine (CoreAnimation-style)

A retained layer/animation engine for Vibe OS, modeled on Apple
CoreAnimation but built on GLES (Vulkan later), behind a backend
interface so the same scene runs on e-ink, LCD, and OLED.

Status: software vertical slice and first GLES backend built (August 2026);
the fixed-buffer/render-thread architecture below remains the scaling target.

What exists now:

```
env.layers.card(key, contents)    cached CPU texture + retained identity;
                                  card icons include transparent chevrons
env.layers.to(key, target)        C-owned interpolation from live PRESENT
env.layers.present(key)           current transformed values
env.layers.swipe(dx, y, h, timeMs, prevDx, prevTimeMs)
                                  clipped page viewport follows a gesture;
                                  timestamps are optional but let Android
                                  resample motion on the display clock
env.layers.swipeReveal(direction) retain outgoing while neighbor renders
env.layers.swipeEnd(direction)    settle/cancel the already-visible pair
env.layers.swipeHeader(a,b,dir,lift)
                                  scrub fixed-chrome retained state from the
                                  same native swipe PRESENT position
env.layers.swipeMove(key,fromX,fromY,toX,toY[,fromA,toA,fromS,toS])
                                  move one stable chrome layer from its old
                                  layout/style state to its new one on that timeline
env.layers.discard(prefix)        release matching live nodes without cancelling
                                  an already-captured page-swipe snapshot
env.layers.stats()                count/capacity, backend, FPS, p95/worst frame ms
card metric: 'perf'               native-updated "FPS / P95" texture; JS does not poll
card filter: 'blur'               GLES 25-tap box filter (software currently unfiltered)
env.layers.clear()                release this widget's retained nodes

GLES compositor                  base texture + cached layer textures/quads
software compositor              translate / scale / rotate / opacity fallback
native frame path                 animates without calling widget JS
PRESENT hit testing               inverse transform, then legacy-zone fallback
render liveness                   layers not declared by a full render are freed
```

`app.present_lab@full()` is the end-to-end proof: six page-controlled demos
change only native targets (`claimed(false)`), cards continue moving while JS
sleeps, taps resolve against current PRESENT transforms, and horizontal page
drags move the clipped page viewport under the finger while header and pager
stay fixed. Once horizontal intent is known, GLES retains the outgoing scene
and JS renders its neighbor immediately, so both are visible before release;
release only settles the already-visible pair. Global header/pager chrome stays
anchored. The page-specific action crossfades at a pinned navbar Y, while the
heading crossfades/slides; both follow exact native page progress through settle
and cancellation reversal. The stable `PRESENT Lab` navbar title is one layer:
because differently sized actions change its free-band center, `swipeMove`
interpolates that layout shift instead of redrawing it at the new x. Pager
chevrons are transparent retained icons: their boundary opacity is scrubbed by
the same swipe. At a physical footer, each arrow stays inside the measured
corner-safe layout while its target and DOWN surface span a full screen half;
the target also extends through the bottom edge. DOWN crossfades to that black
side surface with a white glyph, and UP crossfades back. The surface is
retained, so it cannot get baked into the immediate base and remain stuck. On
Android, a full JS render uploads one immediate-mode base texture plus any dirty card
textures; following frames update transforms and draw cached textured quads.
The fifth Depth Warp page batches one focus change into twelve retained shards:
far, middle, and near bands use different displacement, scale, opacity, spring,
and duration targets, making native-only parallax visible after JS goes idle.
The sixth Layer Storm page runs 48 large overlapping textures for roughly
twelve seconds; each GLES quad applies a real 25-tap blur, for about 16x
geometric overdraw and substantially higher texture-sampling pressure. With
navbar and pager chrome it holds 59 of 64 layer slots. The transition captures
outgoing pixels, then discards only that page's live body prefix so all 48
incoming textures fit on the first frame; cancellation can still show the
snapshot and recreates the original body at cleanup. Its native metric badge
reports retained layer count, average compositor FPS, and rolling p95 frame
interval without adding a JS timer or repaint.

On the attached 1084x2412 90Hz LCD, the unfiltered and 9-tap variants both
held panel cadence. The 25-tap page crosses the measured knee: the in-app badge
reports about 51 FPS / 21ms p95, while SurfaceFlinger measured 50.6 FPS,
19.76ms mean, 22.66ms p95, and 22.70ms worst over 125 active intervals. The
single initial idle gap was excluded from that event-driven sample. This makes
Layer Storm an actual GPU fill/filter benchmark rather than a scheduler demo.
The software compositor sustained panel cadence for the earlier small-card
transform test (89.8 FPS, 11.13ms mean, 11.68ms p95, 12.16ms worst), but does
not yet implement the blur filter. Full-page software translation remains
substantially heavier
(roughly 40-45 FPS), which is why both paths matter. An earlier fixed 16ms gate
measured 60-63 FPS but alternated 11/22ms presentation gaps and made touch
tracking visibly jitter; `eglSwapInterval(1)` is now the only fast-path pacing
clock. E-ink/host execution retains static/software behavior.

Low-frame-rate motion can be exercised on Android without changing the panel
mode or animation durations:

```
adb shell setprop debug.vibe.layer_fps 15   # intentionally skip layer frames
adb shell setprop debug.vibe.layer_fps 0    # restore native swap cadence
```

This is a frame-delivery fault injector, not a different motion model. Tween
and swipe positions continue to be evaluated from absolute timestamps, so a
missed frame removes a sample from the path but does not slow the path down.

The backend itself can be isolated as well (restart the activity after either
command):

```
adb shell setprop debug.vibe.layers_software 1  # CPU framebuffer compositor
adb shell setprop debug.vibe.layers_software 0  # GLES compositor (default)
```

Interactive two-page swipe capture runs in both backends. GLES retains the
outgoing scene in a texture; software retains the clipped viewport in a CPU
buffer and row-blits both pages at the timestamped PRESENT offset. The latter
is intentionally useful as a stress path even when GLES is the default.

This first backend deliberately keeps the small object API and 64-layer cap.
It does not yet include shared patch buffers, AChoreographer/a dedicated render
thread, generic texture handles/tree, instancing, clips, or mat4 perspective.

## Why

E-ink only needs static frames, but LCD/OLED want smooth 60fps
color animation. We want **one** scene/animation API that targets
all three, with the panel difference isolated to two places:
the timing engine (snap vs tween) and the backend present path
(direct swap vs readback+dither).

CoreAnimation's real value isn't "GPU draws layers" — it's the
**model/presentation split** plus a **render thread that animates
independently of the app thread**. We copy that.

## Architecture

```
APP THREAD (JSC)        RENDER THREAD (C)
--------------          -----------------
mutate model            every vsync
set() targets           (AChoreographer):
commit()      ====>      drain patches
                         advance anims
                         write PRESENT
                         backend.draw

         +------------------+
         |  LAYER TREE API  |  panel-agnostic
         +--------+---------+
                  |
         +--------v---------+
         | BACKEND iface    | draw(tex,mvp,a)
         +--+----+-----+----+
            |    |     |
         GLES  Vulkan  software
            |    |     |
   present per panel:
   LCD/OLED -> swap            (60fps tween)
   e-ink    -> readback+dither (snap)
```

Panel gating lives ONLY in timing + present. The layer/animation
API is identical everywhere.

## The fast JS path: shared binary buffers

The naive "rebuild the tree from JS each frame" path dies at
~50 layers @60fps because every node pays object allocation +
JSC bridge marshalling + GC. The fix: JS never builds objects.
It writes floats into a shared, preallocated TypedArray over
C-owned memory (`JSObjectMakeTypedArrayWithBytesNoCopy`), zero
copy, one bridge crossing per frame.

Two rules make it optimal:

1. **Change-only** — JS calls `set()` only for fields that
   changed. Nothing changed => JS does nothing that frame.
2. **Targets-only** — JS writes the *target* value (+ optional
   duration/easing). C owns interpolation. `from` is sampled
   live from PRESENT, giving free CoreAnimation-style
   interruptible animation (retarget mid-flight, smooth redirect).

Result: JS cost scales with **changes**, C cost scales with
**active animation** — neither scales with layer count N or with
framerate. N only affects the GPU draw (one instanced call).

### Cost model

```
JS/frame   = (#changed fields) * ~0.3us
             0 changes -> ~0 us
C/frame    = (#active anims)  * ~0.2us + draw
idle UI    = JS 0, anims 0, may skip redraw
```

```
SCALES WITH        NOT WITH
changes            layer count N
active anims       framerate
```

## Buffers (fixed, preallocated, ~6MB)

```
const MAX_LAYERS = 16384   // 2^14
const FIELDS     = 24      // f32 per layer
const PATCH_CAP  = 65536   // 2^16
const ANIM_CAP   = 65536   // 2^16
```

```
PRESENT  f32 SoA [field][N]   C writes, GPU reads
  24*4 * 16384        = 1.5 MB
  x2 double-buffer    = 3.0 MB
PATCH    ring of patch entries (16B each)
  16B * 65536         = 1.0 MB
ANIM     active anim records  (32B each)
  32B * 65536         = 2.0 MB
-----------------------------------------
TOTAL                 ~6 MB, zero realloc
```

PRESENT uses Structure-of-Arrays: cache-linear for C, and
`mat[]` is one contiguous block uploadable straight as the GPU
instance buffer.

### Field layout (24 f32 per layer)

```
posX posY                2
boundsW boundsH          2
anchorX anchorY          2
transform mat4          16   (CATransform3D)
opacity                  1
texId (int view, same backing) 1
                        --
                        24   (bump to 32 if needed)
```

### Patch entry (16B, padded)

```
u16 layer
u16 field
f32 to
f32 dur      // 0 = snap
u8  ease     // preset enum
```

### Anim record (32B, padded)

```
u16 layer
u16 field
f32 from     // sampled live at commit
f32 to
f64 start
f32 dur
u8  ease
```

## Protocol

### JS side (the whole hot path)

```
set(layer, field, to, dur=0, ease):
  i = HEAD++                       // atomic
  PATCH[i] = layer,field,to,dur,ease
  // ~5 typedarray writes, no obj, no GC

commit():
  publish HEAD (seqlock)
```

### C render thread, per vsync (AChoreographer)

```
1 DRAIN PATCH (only new entries):
   from = PRESENT[field][layer]    // live
   if dur == 0: PRESENT = to       // snap
   else: add Anim{from,to,now,dur,ease}

2 ADVANCE active anims only:
   t = (now - start) / dur
   PRESENT = lerp(from, to, ease(t))
   t >= 1 -> PRESENT = to; retire

3 upload PRESENT.mat[] -> instanced draw
```

E-ink: force `dur = 0` in the timing engine (snap), and the
backend `present` does glReadPixels -> dither -> framebuffer,
only on change (not per vsync).

## Threading

Single-producer (JS thread) / single-consumer (render thread)
ring + seqlock on HEAD. JS never blocks. PRESENT is written only
on the render thread; GPU upload happens after the advance step,
same thread, so no read/write race. Double-buffer PATCH if commit
atomicity is needed across a swap.

## Backend interface

```c
typedef struct Backend {
  void    (*begin)(int w, int h);
  Texture (*upload)(void* px, int w, int h);
  void    (*draw)(Texture, Mat4 world, float a, Rect clip);
  void    (*present)(void);   // swap, or readback+dither
} Backend;
```

- **GLES**: textured quad, one shader (mvp + alpha), instanced;
  `present` = eglSwapBuffers. First backend — unlocks LCD/OLED.
- **Vulkan**: same scene API, one pipeline, push-constant
  mvp+alpha, instanced quads. Add only if profiling shows the
  app is CPU/driver bound (won't be for dozens of layers).
- **software**: rasterize into the existing RGBA framebuffer;
  fallback when EGL is broken (Mali `EGL_BAD_ATTRIBUTE`) or no
  usable GPU. Good enough for e-ink (no 60fps need).

## GLES vs Vulkan

For a layer compositor (quads + one shader) you are not GPU-bound
at realistic layer counts. Vulkan's wins (low driver overhead,
multithreaded command buffers) only show at thousands of draws.
Ship GLES first; the backend iface keeps Vulkan a drop-in later.

Real perf is lost, in order: too many draw calls (-> instanced),
texture re-upload (-> upload once, redraw on dirty), e-ink
readback per frame (-> only on change), overdraw (-> opaque
first), main-thread stalls (-> model/present split). GPU API
choice is below all of these.

## Content sources & app GLES

A layer's **contents** can come from several sources. The
compositor doesn't care which — it draws every layer's resulting
texture as a quad. Custom 3D/shaders are just one content type;
nothing else in the engine changes.

```
LAYER.contents = one of:
  TEX   uploaded texture (static image)
  CPU   cb -> pixels -> upload (2D paint;
        the existing ctx API lands here)
  GL    command stream -> layer FBO
        (custom shaders, meshes, 3D)
  EXT   app-owned texture / AHardwareBuffer
```

This unifies the whole UI: existing 2D `ctx` widgets become CPU
content layers, new 3D/shader widgets become GL content layers,
and both composite side by side as quads. On e-ink the scene
renders to an FBO then readback+dither (static 3D snapshots —
fine, no 60fps need).

### App GLES without cross-thread calls

GL must be single-threaded per context, so the GL context lives
on the **render thread**. JS never calls GL across threads.
Instead it **encodes** a command stream into shared memory (same
philosophy as PATCH), and C **replays** it against real GL with
the context current. Native modules skip encoding and register a
C render callback directly for max perf.

```
RETAINED GL RESOURCES (created once, handles)
  buf  = gl.createBuffer(Float32Array)  -> id
  prog = gl.createProgram(vs, fs)       -> id
  tex  = gl.createTexture(px | null)    -> id

PER-FRAME GL CMD STREAM (shared ring, like PATCH)
  BIND_PROGRAM  prog
  SET_UNIFORM   loc, off -> UNIFORM buf
  BIND_BUFFER   buf, attribLayout
  DRAW          mode, first, count

JS encodes -> C replays on render thread -> layer FBO
uniforms via a shared float buffer, offset ref,
change-only (same rules as PRESENT).
```

```
THREADING
  GL context : RENDER THREAD only
  JS thread  : encodes cmd stream (no GL calls)
  native     : C render cb on a GL layer (no encode)
  => raw GL from JS, zero cross-thread GL
```

Geometry/programs/textures are uploaded once and referenced by
handle; the per-frame command stream is small (a few binds +
draws per layer), so its bridge cost is negligible. Heavy data
(vertices) never crosses per frame.

## Widget lifecycle: `layout` vs `render`

The retained model splits today's single `render(ctx, env)` into
two distinct jobs, so each gets its own name:

```
module.exports = {
  init(env)    {}  // create layers once
  layout(env)  {}  // reconcile on CHANGE: create/destroy
                   //   layers, set targets, redraw dirty
                   //   textures. NO per-frame loop, NO pixels.
  render(ctx)  {}  // paint ONE layer's texture (on dirty).
                   //   this is the only place pixels happen.
  destroy(env) {}
}
```

Two decoupled loops:

```
LOGICAL (JS, on change only)
  state changes -> layout(env) reconciles the tree
  + sets animation targets. runs once per change.

VISUAL (C render thread, every vsync)
  applies committed targets: interp transform/opacity,
  composite textures. NO JS. drives the whole animation.
```

Key distinction that resolves the confusion: **moving a layer
is not redrawing it**. Position/opacity changes are applied by C
to the existing texture (JS asleep). Only content changes (text,
checkbox) trigger a one-shot `render(ctx)` for that layer.

So `layout` fires on input / data / nav — **not** on animation
frames. The per-frame timer you used to need for animation goes
away; C owns motion from the last committed targets.

Why these names:

```
layout   declarative "declare the desired arrangement /
         target state on change". no per-frame or
         geometry-only baggage if read as "declare state".
render   KEEPS meaning "make pixels" -> no retraining, no
         breakage. now paints into a layer texture, not the
         whole screen.
(never animate -- it would lie about when it runs; the
 hook sets targets, it does not run the animation.)
```

Migration: a legacy widget with only `render` = one CPU layer,
auto-reconciled. Add `layout` only when you want a retained,
animated tree.

## Declarative API (components)

The imperative tier (`L.create/set/commit`) is the low level.
On top sits a React/SwiftUI-style declarative tier: `layout(env)`
returns a node tree built from pure helper functions; the engine
diffs it by key and animates the difference. No coordinate math,
no per-node `ctx` callbacks, no `this.rows` bookkeeping.

Three altitudes, pick per widget:

```
HIGH  components (Row, Header) -- most apps
MID   ui primitives (vstack, text, checkbox)
LOW   raw layers (L.create/set) + canvas()
```

`env.ui` helper catalog:

```
containers  vstack(opts, kids) hstack(...) box(...)
            zstack(...) spacer(n) list(arr, fn)
drawables   text(s, style) checkbox(on) rule()
            icon(name) image(handle) canvas({draw})
modifiers   .key .pad .gap .on{tap,swipe}
            .deps .transition .enter .exit
anim preset SLIDE_IN FADE SPRING POP (named, reused)
```

- Containers auto-position children, so insert / remove / reorder
  changes a child's computed position and the engine animates the
  move for free (FLIP-style layout animation).
- Drawables carry their own draw; raw `ctx` only via `canvas({draw})`.
- Components are plain functions returning nodes — reusable,
  composable, unit-testable.
- `deps` is the repaint trigger: a layer's texture is repainted
  only when its `deps` change; moves/fades never repaint.

It all compiles down to the same retained tree + C animation:

```
vstack/text/... = pure fns -> plain node tree
layout() returns tree -> engine diffs by key
containers compute x/y/h before diff
text()/checkbox() -> CPU layers w/ built-in draw
canvas() -> CPU layer w/ your draw cb
```

The diff runs on `env.invalidate()` (on change, a few times/sec),
NOT per frame — so the declarative tier keeps retained-tree perf;
the 60fps interpolation stays in C.

## Identity: keys vs slots

Two id concepts, never conflated:

```
KEY    app-facing STRING, stable across layout()
       runs ('row:3'). used for DIFFING.
SLOT   engine-facing INT index into the shared
       buffers: PRESENT[field][slot]. assigned on
       create, recycled on destroy.
```

The engine owns the map and translates:

```
key 'row:3' --map--> slot 17
set() writes slot 17 in PATCH/PRESENT.
the app only ever uses keys.
```

Reconcile by key:

```
diff(prevTree, nextTree):
  key in both  -> reuse slot, set new targets
  key only new -> alloc free slot, enter anim
  key only old -> exit anim, then free slot
```

Slot allocation = free list over [0, MAX_LAYERS):

```
freeList: stack of unused slot ints
create:  pop slot, bind key->slot
destroy: clear PRESENT[*][slot], push slot back
=> recycle within the fixed 16384 cap, no realloc
```

Key scoping (so components don't collide), React-style
path keys:

```
local keys scoped by tree PATH:
  'root' / 'root/list' / 'root/list/row:3'
the full path string is the map key, so two
components can both use local key 'header' safely.
```

Rules that matter:

```
1 list items NEED data-id keys ('row:'+t.id).
  index keys break animation identity on insert/
  remove/reorder (the React footgun).
2 keys must be stable across renders, else the
  engine sees a new layer -> wrong enter/exit.
3 unkeyed nodes -> auto path key by position.
  fine for static chrome, NOT for lists.
```

Full chain:

```
app:    key 'row:3'
engine: key -> slot 17 (map + free list)
buffer: PRESENT[POSY][17] = ...
GPU:    instance 17 drawn at that transform
```

## Overflow policy (defensive, ~never hit)

```
PATCH full -> commit() drains early (render thread,
              reset HEAD), or assert+log in debug. Don't grow.
ANIM full  -> coalesce same (layer,field) / drop oldest;
              log once.
```

## Build order

1. FIELD schema as one shared const (JS + C generated from one
   source — offset drift = bugs).
2. C: PATCH drain + interp + AChoreographer tick + PRESENT.
3. JSC: noCopy TypedArray over PATCH; `set()` / `commit()` JS API.
4. software backend (paints into existing framebuffer) — proves
   the full loop end to end.
5. GLES backend behind the iface — unlocks LCD/OLED 60fps.
6. Vulkan backend later, only if profiling demands it.

Current progress:

```
1 field schema              prototype AoS transform fields only
2 C interpolation/PRESENT   DONE; main-loop cadence, not AChoreographer yet
3 JSC API                   DONE as env.layers object API; binary patch API next
4 software backend          DONE for retained cards
5 GLES backend              next performance milestone
6 Vulkan                    later
```

## Open questions

- Ease: small preset enum (cheap u8) vs arbitrary cubic-bezier
  control points (4 f32 in the patch).
- Contents/textures: pass by handle/id in the int field; pixel
  upload + lifetime managed separately from the float buffers.
- Schema generation: hand-keep JS/C in sync, or codegen both.
```

See also: `CLAUDE.md` (rendering pipeline, `ctx`/`env` API),
`docs/design-system.md` (e-ink visual language).
