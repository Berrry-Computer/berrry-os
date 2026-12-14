# GPU Layer Engine (CoreAnimation-style)

A retained layer/animation engine for Berrry OS, modeled on Apple
CoreAnimation but built on GLES (Vulkan later), behind a backend
interface so the same scene runs on e-ink, LCD, and OLED.

TL;DR: on Android the layers are composited by GLES by default, on both
e-ink and LCD (`debug.vibe.layers_software 1` forces the CPU compositor).
The GLES worker is its own thread, driven by AChoreographer: it drains
patches, advances animations and draws on each vsync while something
moves, with the JS thread asleep (`render_thread_main`/`render_frame` in
`hosts/android/jni/layer_gpu.c`). iOS presents through Core Animation, Kindle and the Mac composite
on the CPU; there C steps the scene without calling JS, but on the JS
thread's tick, so a busy JS thread stalls motion on those hosts. Paging
is fed by JS per touch sample on every host, and so is pinch except on
Android, where a layer group opted in with `env.layers.track` is pinched by
the render thread ("Built: the pinch half of `view`" below). The gaps and
the fix: "Never block on JS" below.

Status: the usable non-Vulkan engine is implemented (August 2026): 16,384 slots, the
24-field SoA MODEL/PRESENT schema, a 65,536-entry no-copy JS patch ring,
active-only animation records, an AChoreographer render worker that exclusively
owns EGL/GLES, shared/static texture handles, parented planar mat4 nodes, clips,
PRESENT hit testing, software fallback, keyed declarative layout, and GLES3
instancing. App-authored GLES command streams, render-to-texture surfaces, and
the change-only declarative component tier are also live. Vulkan remains
deliberately deferred.

Where the code lives (October 2026): the portable core (`layer_model.c`,
`layer_cpu.c`, `layer_gpu_none.c`, headers, `layer_scene.c`) is in
`engine/layers/`, compiled by both Android (`hosts/android/jni/Android.mk`) and the
QuickJS engine (Kindle, iOS). `hosts/android/jni/layer_gpu.c` (EGL/GLES worker) stays
Android-only. On QuickJS, `engine/layers_env.c` binds the same `env.layers`
API: the Kindle host composites in software at INK cadence, iOS hands the scene
to a Core Animation presenter (`hosts/ios/LayerPresenter.m`) at VSYNC. `gl.*`
command streams need the GLES worker: there they are accepted but draw
nothing (a `gl.createSurface` texture stays blank). See docs/architecture.md, "Layers on the QuickJS engine".

Cadence and the stock interactions (October 2026): every host reports its
panel cadence (Kindle INK, iOS VSYNC, Android probes for e-ink) and JS reads
it with `env.layers.cadence()`. Three interactions use the swipe machinery
without any app code: `pageList` pages (`pageSwipeInput` in `_stdlib.js`:
`swipe` + `swipeReveal` on the first horizontal drag in the list band,
`swipeEnd(dir)` on release past max(72px, half the width) or a fling, `swipeEnd(0)`
springs back), nav push/pop (`layers_nav_transition` in `layers_env.c`, a
reveal of the new screen over the old one) and the launcher page swipe. A
swipe over a page with no layers is a valid scene (`swipe_base_ready` on the
GL path: the transition starts only once the new page is captured). On INK
the drag produces no frame and the release exactly one; on VSYNC the drag
tracks the finger and the settle animates. `hosts/kindle/layer-test.sh`
checks both cadences through the host runner (`--drag-steps`, `--step-ms`,
`--after-ms`).

What exists now:

```
env.layers.card(key, contents)    cached CPU texture + retained identity;
                                  card icons include transparent chevrons;
                                  cx/cy/scale/rotation/opacity in `contents` are
                                  a *declaration*: re-declaring a live layer with
                                  a changed value re-seeds it (see below)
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
env.layers.stats()                count/capacity, backend, FPS, p95/worst frame ms,
                                  draw calls, instance batches/count
env.layers.settling()             is C mid-page-transition? (drag/settle/retained
                                  outgoing snapshot -- NOT "is anything animating")
env.layers.whenIdle()             render me once that transition ends
card metric: 'perf'               native-updated "FPS / P95" texture; JS does not poll
card filter: 'blur'               GLES 25-tap box filter (software unfiltered
                                  by design — see Deliberate boundaries)
env.layers.clear()                release this widget's retained nodes
env.layers.buffer/slot/commit     C-owned PATCH/PRESENT TypedArrays; one commit
                                  for a changed field batch
layerBatch().capacity/.ease/      slot stride, ease ids and the field map, so a
  .fields/.present                hot loop reads PRESENT as
                                  present[field * capacity + slot] instead of
                                  paying a call and a string lookup per field
env.layers.keep(prefix)           renew liveness for an unchanged retained run
env.layers.grid(prefix,n,spec)    bulk identical-card allocation in one crossing
env.layers.configure(key,spec)    parent, anchor, planar mat4 and clip
env.layers.texture/useTexture     retained RGBA texture handles
env.layers.paint(w,h,draw[,id])   one-shot ctx paint into a retained texture;
                                  an existing handle is updated in place (a
                                  freed id paints a new texture: keep the
                                  returned id)
env.layers.freeTexture(id)        free a texture()/paint() id: dead at once,
                                  its slot reused under a new id (generation),
                                  pixels + GL texture go when no card shows it
                                  (a bound card keeps it until rebound);
                                  stats().textures/.textureIds count them
env.layers.upload(textureId)      hand a painted texture to the GPU on the next
                                  frame instead of on the frame that first
                                  draws it -- prewarming a page it is not on
uiPrewarm(env, tree)              paint a ui tree's canvases into the same cache
                                  the reconcile reads, without declaring layers
env.layers.gl.createBuffer        retained vertex data, uploaded by render worker
env.layers.gl.createIndexBuffer   retained uint16 indices (drawElements)
env.layers.gl.updateBuffer        new contents for a buffer, re-uploaded once
env.layers.gl.createProgram       retained app shader program
env.layers.gl.createSurface       FBO-backed compositor texture; {depth: true}
                                  adds a depth renderbuffer
env.layers.gl.uniform             retained uniform-location handle
env.layers.gl.attrib              retained named-attribute handle
layerGL(env)                      no-copy command/uniform encoder; one commit
layout(env)                       change-only retained declaration; may return
                                  an env.ui keyed component tree
env.ui                            stacks, text, checkbox, rule, icon, image,
                                  canvas, keys, deps, actions and transitions
env.invalidate()                  schedule logical layout/render with no timer

GLES compositor                  base texture + ref-counted shared content;
                                  identical consecutive z-runs are instanced
software compositor              translate / scale / rotate / opacity fallback
native frame path                 animates without calling widget JS
PRESENT hit testing               inverse transform, then legacy-zone fallback
render liveness                   layers not declared by a full render are freed
retained store                    16,384 stable slots, free list, hashed owner/key
z order                           cached until a layer is added/removed/reordered
```

`app.present_lab@full()` is the end-to-end proof: four page-controlled demos —
Catch, Shuffle, Storm, Portal — each driven by a gesture rather than a button,
with a header action as the secondary control. They change only native targets
(`claimed(false)`), cards continue moving while JS sleeps, taps resolve against current PRESENT transforms, and horizontal page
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

The first Catch page makes the MODEL/PRESENT split something you watch: each
card's MODEL target is an immediate-mode crosshair, the card itself is PRESENT,
and the action jumps every crosshair on one frame while the cards are still
travelling to the old ones. Tapping a card resolves against its current PRESENT
transform mid-flight and sends it somewhere new; the score is the only reason
that page asks for a repaint.

The third Storm page exercises the real capacity rather than stopping
at the old backend limit. On GLES it declares 16,368 particle layers, leaving a
small reserve for navbar/pager chrome; the measured scene contains 16,378-16,380
live layers depending on transition chrome. Every particle has stable identity,
MODEL/PRESENT state, z order, and
hit metadata, while its identical card pixels are stored and uploaded once.
The particle z-run is submitted as one 16,368-instance draw; the complete frame
currently takes eight draws including the immediate base and distinct chrome.
The stage covers nearly the whole page, so the toy and page paging arbitrate by
direction rather than by region: the first ~20px of a drag decide it — clearly
horizontal goes to paging, anything else to the toy — and the winner keeps the
rest of the gesture. A drag that commits a page also marks its touch spent, so
the fling event that arrives afterwards cannot commit a second page (leaving a
page by dragging used to skip one).

Dragging inside the stage bends the field: each input sample patches a rotating
4,096-particle window toward the finger with a distance falloff, so successive
samples sweep all 16,368 without ever exceeding the patch ring, and a tap bursts
a 6,144 window away from the tapped particle's PRESENT position. Both run
entirely from the input pulse — no JS render frame is involved. Particles the
force does not reach are skipped rather than written, motion uses a 90ms ease
while opacity lands instantly (a third animation record per particle costs as
much as the two carrying the movement), and the pull stops at a floor radius
instead of collapsing everything onto the finger — a collapsed field stacks
thousands of blended quads on the same pixels and the per-tile blending
serialises. The particle slot run is confirmed contiguous once, so a sweep is
arithmetic rather than 4,096 hashed key lookups. The action
animates 1,024 particles and toggles between a cadence/capacity mode
and a deliberately dense 25-tap fill-rate stress mode. Software and host paths
retain the former 48-quad version so the fallback remains practical. Its native
metric badge reports retained count, compositor FPS, and rolling p95 interval
without adding a JS timer.

The fourth Portal page exercises the app-GL content path. JS creates a
vertex buffer, shader program and 512x768 render surface once, then writes a
small fixed-width command batch and uniform payload into C-owned rings. The
render worker compiles/uploads/replays with its context current, paints the
surface FBO, and the ordinary compositor treats its texture like any CPU card.
Dragging steers it: the drag position becomes a `u_center` uniform and a fresh
command batch, and the retained GL chip is retargeted to the finger, all from
the input pulse. It holds 90 FPS on the attached panel and correctly recreates
programs, VBOs, FBOs and contents after an Android window/EGL teardown. App-GL state is
explicitly isolated from compositor state; a hardware test caught and fixed a
VBO binding leak that had corrupted ordinary quads after custom rendering.

The second Shuffle page exercises `layout(env)` and `env.ui`: a CPU canvas with
no `deps` (painted once), six stable keyed cards, free FLIP-style reorder
motion, explicit enter/exit transitions, and function-backed PRESENT hit
targets. Tapping two cards swaps them and the action rotates the whole deck;
both move layers only. A `deps`-keyed counter badge is the single layer that
repaints, so the page can show "REORDERS 9" beside "CPU CANVAS REPAINTS 1". Action callbacks are scoped
by widget instance, so identical local component paths in two live widgets do
not collide.

Several engine costs surfaced while making the Storm page draggable, all of them
invisible at small layer counts and decisive at 16K:

- Releasing a layer scanned the whole animation array for its records. Tearing
  down the page while tens of thousands of field animations were live was
  O(layers x animations) — seconds of frozen UI thread. The field index already
  maps (field, slot) to a record, so release is now O(fields) per layer.
- The render worker held the engine mutex across `eglSwapBuffers`, which blocks
  on display back pressure. Since the JS thread takes that same mutex for every
  `card()`, `slot()`, `present()` and `commit()`, ordinary widget calls were
  waiting on vsync. The swap now runs unlocked; the EGL context belongs to the
  render thread and detach joins it.
- Legacy cx/cy/scale/rotation/opacity were copied into the SoA arrays for every
  layer every frame: ~8 scattered writes at a 64KB stride, measured at 3.5ms of
  an 11ms budget for a 16K scene, nearly all of it for layers that had not
  moved. Syncing only what the animation tick changed or what JS just
  redeclared brought that to ~1.2ms.

Declaring a 16K scene is itself the other half of the story, because render
liveness frees anything a full JS render did not declare — so a repaint has to
re-declare all of it. Entering the Storm page cost a 59ms JS render, which lands
as three dropped frames exactly when a page swipe is animating. Four changes:

- `env.layers.keep(prefix)` renews liveness for a whole run without
  re-declaring its cards: one prefix compare per live layer instead of a hash,
  a spec copy and a texture lookup. A Storm repaint whose spec is unchanged
  went from 14ms to 2ms. It has one caller, and an audit found no second
  candidate — `present_lab` is the only widget that uses `env.layers` at all,
  besides the pager and declarative helpers in `_stdlib`, whose scenes are a
  handful of layers where this saves nothing measurable. It is here for the
  next widget with a large retained scene, not for a migration.
- Bulk declaration builds keys by writing digits instead of `snprintf`, hashes
  the (identical) card spec once for the run, and `snprintf("%s")` was replaced
  by a bounded copy everywhere on the card path — it was four calls per card.
- A fresh layer writes only the matrix diagonal, since slot storage is zero on
  arrival (calloc'd, and wiped again on release): 4 scattered writes instead of
  16, three arrays deep.
- Bulk declaration sorts the free-list window it is about to consume so a run
  gets ascending, contiguous slots. Beyond cache locality, this is what lets a
  caller address 16K particles by arithmetic instead of by key lookup — the
  Storm gust went from 19ms to 6ms once its slots were contiguous again.

One JS-side lesson belongs with them, because it is the difference between a
smooth demo and an app the system kills: a drag sample that patched 4,096
particles through `batch.get()/set()` with string field names cost ~50ms of JS.
Touch samples arrive far faster than that, and every accepted event has to be
finished inside the system's 5s input timeout, so the backlog grew until
Android declared the app unresponsive — an ANR with no crash, the app thread
busy inside JS. Hoisting the field ids and reading PRESENT directly took the
same sample to ~3ms; the app also drops all but the newest drag sample in a
batch, since only the newest can still be true.

Together: 59ms -> 27ms. The page also defers the field by one frame when it is
first shown during a page transition, so the gesture frame itself is 8ms and the
field lands while the swipe is still settling.

Measured on the same frame with the debug instrumentation: patch drain 0.0-0.35ms
for ~3,000 patches, the animation tick 0.1-0.25ms for 25,000 live records, and
the legacy sync 1.1-1.5ms. The animation tick is cheap; what is expensive is
anything paid per layer per frame, and anything paid per animation *record* —
which is why direct manipulation should patch with duration 0 or a short ease
and only touch the layers the gesture actually reaches.

On the attached 1084x2412 90Hz LCD, the 16,368-instance smooth mode holds panel
cadence: the badge reports 90 FPS / 14ms p95 and SurfaceFlinger measured 91.06
FPS, 10.98ms mean, 14.15ms p95, and 20.08ms worst over 125 active intervals.
Dense 25-tap mode crosses the fill-rate knee without changing layer count or
batching: the badge reports about 34 FPS / 32ms p95 and SurfaceFlinger measured
33.78 FPS, 29.61ms mean, 30.93ms p95, and 42.32ms worst over 126 intervals.
This separates scene-capacity/CPU overhead from fragment pressure in one demo.
The software compositor sustained panel cadence for the earlier small-card
transform test (89.8 FPS, 11.13ms mean, 11.68ms p95, 12.16ms worst), and does
not implement the blur filter — deferred by design, not missing. The software
path exists for e-ink and GL-less hosts, where a 25-tap box filter is both
unaffordable per frame and invisible on a 16-level greyscale panel; a widget
asking for `filter: 'blur'` there gets the unfiltered card, which is the right
answer for that target. Full-page software translation remains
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

The small object API remains as a compatibility adapter, but hot updates use
the shared ring and Layer Storm declares its 16,368 identical particles through
one bulk call. PRESENT interpolation and GLES submission now happen exclusively
on the choreographer worker. GLES2 and software retain correct per-quad
rendering; planar mat4 perspective, parent transforms, clips, and hit testing
share the same PRESENT source in both paths.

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
APP THREAD (JS)         RENDER THREAD (C)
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
   LCD/OLED -> GLES swap       (native-refresh tween)
   e-ink    -> software pixels (snap/static today)
               GL readback+dither only if custom GL snapshots are needed
```

Panel gating lives ONLY in timing + present. The layer/animation
API is identical everywhere.

## The fast JS path: shared binary buffers

The naive "rebuild the tree from JS each frame" path dies at
~50 layers @60fps because every node pays object allocation +
JS bridge marshalling + GC. The fix: JS never builds objects.
It writes floats into a shared, preallocated TypedArray over
C-owned memory (`JS_NewArrayBuffer` + `JS_NewTypedArray` in
`engine/layers_env.c`; `JSObjectMakeTypedArrayWithBytesNoCopy` under JSC), zero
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

E-ink policy forces `dur = 0` (snap) and presents only on change. The current
e-ink/host implementation takes the software backend from the start. A future
device that requires app-GL content on e-ink can add
`glReadPixels -> dither -> framebuffer` without changing the layer API.

## Threading

The PATCH and app-GL command paths are single-producer (JS thread) /
single-consumer (render thread) rings with release/acquire publication of HEAD.
Publishing either hot-path batch does not wait for the render worker. PRESENT
is written only on that worker and GPU upload follows the advance step on the
same thread. Layer identity, texture lifetime and full-tree reconciliation are
rarer structural operations and currently use one recursive scene mutex; they
may briefly wait for a draw. `present()` takes the same lock for a coherent
debug/input sample, while the no-copy Float32 PRESENT view is an observational
fast path whose individual aligned floats may advance between reads.

Two things that look structural are deliberately outside the lock:

```
  commit()   publishing a batch is one release store of the ring head.
             it took the lock anyway, so a commit per drag sample could
             block behind a whole composite -- an 18ms wait, measured.
  stats()    counters the worker publishes as it goes. diagnostics: a
             frame-stale number is invisible, a frame of latency is not.
```

The rule: the lock protects *identity* (which key owns which slot, which
texture is alive), never a counter or a ring head.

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
- **Voodoo Graphics (bare metal, DOSBox-X)**: `hosts/baremetal/src/
  voodoo_layers.zig` on `voodoo.zig`, an external presenter through
  `BerrryHost.layers_present` like iOS's Core Animation one. Base is
  12 RGB565 texture tiles re-downloaded only where a frame changed
  it; layers are 256x256 texture tiles (RGB565 opaque, ARGB1555
  binary alpha, ARGB4444 soft alpha) re-downloaded on
  `texture_version`; quads are affine-mapped, alpha = opacity x texel,
  clip in software or the card's clip. `stats().compositor` =
  `"voodoo"` (`BerrryHost.compositor_name`). A scene that does not fit
  texture memory is a software frame. Numbers:
  `docs/baremetal-berrry-os.md`, "Voodoo Graphics compositor".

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
  TEX   uploaded texture (static image)                 DONE
  CPU   cb -> pixels -> upload (2D paint;               DONE
        the existing ctx API lands here)
  GL    command stream -> layer FBO                     DONE
        (custom shaders, meshes, 3D)
  EXT   app-owned texture / AHardwareBuffer             FUTURE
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
the context current. A future native-module ABI can skip encoding
and register a C render callback for maximum performance.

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
  native     : future C render cb on a GL layer (no encode)
  => raw GL from JS, zero cross-thread GL
```

Geometry/programs/surfaces are uploaded once and referenced by
handle; the per-frame command stream is small (a few binds +
draws per layer), so its bridge cost is negligible. Heavy data
(vertices) never crosses per frame. The implemented JS command set covers
clear, program/buffer bind, scalar/vector/matrix uniforms, named attributes,
indexed and plain draws (triangles, strips or lines), depth test, culling,
blending and sampling painted textures. Surface textures compose through the
ordinary layer path.

### App GL: 3D (December 2026)

One executor (`engine/layers/gles/layer_app_gl.c`, ported to WebGL2 in
`hosts/web/host/gl.js`) runs the stream on every GL host: Android's
compositor worker, the iOS GL thread, the Mac on ANGLE, the browser. A host
without app GL (Kindle, the host runner, software Android) keeps `appGl`
false, records the same stream and never runs it; apps draw their fallback.

```
resources (env.layers.gl)
  createSurface(w, h, {depth: true}) -> {surface, texture, w, h, depth}
                                     depth: a DEPTH_COMPONENT24 renderbuffer,
                                     cleared with the colour by CLEAR
  createIndexBuffer(Uint16Array)     -> buffer id (same id space as createBuffer)
  updateBuffer(id, Float32Array | Uint16Array)
                                     replace a buffer's data (the array kind
                                     must match the buffer; the size may
                                     change); uploaded before its next use.
                                     Resources are never freed, so geometry
                                     that changes reuses its buffers this way
  attrib(program, name)              -> attribute handle (shares the uniform
                                     handle table and its cap of 256)

commands (16 bytes: op, surface, a, b; layerGL(env) method in brackets)
  8  ENABLE        a=cap b=arg   [depth(on, readOnly) cull(on, front) blend(mode)]
                   DEPTH_TEST b&1 = test without writing (LEQUAL)
                   CULL_FACE  b 0 = cull back faces (CCW is front), 1 = front
                   BLEND      b 0 alpha, 1 additive (src*a + dst),
                              2 premultiplied
  9  DISABLE       a=cap         [depth(false) cull(false) blend(false)]
  10 UNIFORM_MAT4  a=uniform b=offset of 16 floats, column-major   [mat4(id, m)]
  11 ATTRIB        a=buffer|attrib<<16, b=size|stride<<8|offset<<16 (floats)
                                 [attrib(aid, buf, size, stride, offset)]
  12 BIND_INDEX    a=index buffer                                  [index(id)]
  13 DRAW_ELEMENTS a=mode<<24|first index, b=count (uint16)
                                 [drawElements(mode, first, count)]
  14 TEXTURE       a=texture id (paint/texture), b=sampler uniform|unit<<16|
                   flags<<24 (1 nearest, 2 repeat)
                                 [texture(unit, tex, uid, {nearest, repeat})]
  15 UNIFORM3      a=uniform b=offset of 3 floats   [uniform(id, [x, y, z])]
```

State is part of the stream: a batch, and every surface switch inside it,
starts with depth test, culling and blending off, depth writes on and no
vertex arrays enabled, and the executor puts that state back when it
finishes (the Android compositor shares the context). Before December 2026
the Android executor inherited the compositor's alpha blend; it no longer
does, so all hosts agree. `layerGL(env).uniform` picks UNIFORM3 for three
values and UNIFORM_MAT4 for sixteen; `.has3d` is false on an engine without
these ops.

A sampled texture is the CPU pixels of an `env.layers.paint`/`texture` id,
uploaded into the executor's own GL texture and re-uploaded when its pixels
change (a repaint into the same id); up to 64 per engine, dropped when the id
is freed. `v = 0` is the painted image's top row. Up to 8 units.

#### Render to texture

TEXTURE also takes the texture id of another GL surface (`made.texture`
from `createSurface`): the shader then samples that surface's pixels. This is
how post passes and GPU simulations chain: draw the scene into surface A,
then `target(B)` and sample A, and so on, all in one (repeating) batch.

- The pixels are the ones drawn into that surface earlier in the same batch,
  else the ones on screen (the previous batch or repeat). So a surface drawn
  in frame N and sampled before it is redrawn in frame N+1 carries state from
  frame to frame (ping-pong: sample P into Q, then copy Q back into P).
- A surface never samples itself (a GL feedback loop): that binding is
  dropped (it samples black). Every surface switch also unbinds the units the
  last surface used, so a texture still bound from an earlier pass is never
  the attachment being drawn.
- Surfaces sample linear and clamped; the nearest/repeat flags are ignored.
  A surface whose texture is shown nowhere still renders: only the card that
  shows the last pass needs `useTexture`.
- Hosts: Android samples the surface's own texture (`gpu_texture`); iOS and
  the Mac rotate each surface's IOSurface textures per batch, so
  `LayerAppGLHooks.surface_sample` returns the one drawn this batch or the
  one on screen; the web host samples the surface's WebGL texture.

`app.glrtt@full` (dev) is the demo and the conformance case
(`gl-glrtt.timeline.json`): seven passes over five surfaces (scene, bright
pass, a two-pass blur, a trail carried between frames, the composite). The
papercity Night view blooms its lights the same way (scene -> quarter-size
bright pass -> blur across and down -> scene + bloom), about 1 ms of GPU per
frame on an M1 Mac (GL frame 2.2-2.5 ms with bloom, 1.3-1.5 ms without).
On an INK panel with app GL (the Minimal Phone) papercity's map opens a
"Postcard" instead: the same scene drawn once (repeat off, fixed clock)
and dithered to black and white by a last pass (8x8 ordered dither in
screen pixels), sampling the scene surface the same way.

The repeat buffer (512 commands) and the time slot make a 3D scene cost no
JS per frame: animate in the vertex/fragment shader off `uniformTime`, and
commit a new batch only when the camera or the scene changes.
`app.gl3dtest@full` (dev) exercises every op; `app.papercity@full`'s Night
view is the showcase.

Models: `lib/_mesh.js` parses Wavefront OBJ (+ MTL colours) and glTF 2.0
(`.gltf` JSON, buffers as data: URIs or handed in; the default scene's
node tree) into one indexed triangle list per material, with normals and
bounds; `fit`/`transform` place it. It reads text and bytes the widget
already has (a module holding the OBJ text, or an `env.fs` read), so it runs
on every host. Papercity's University and airport tower are OBJ models
(`_models.js`): 810 + 186 vertices.

Native render callbacks and imported `AHardwareBuffer`/external textures are
not needed by any current widget and are not implemented yet. They are ABI and
lifetime-management extensions to this content tier, not missing pieces of the
MODEL/PRESENT compositor. The current e-ink path likewise uses the software
backend directly; GLES readback+dither remains useful only if a future e-ink
device needs custom GL snapshots.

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

## Whose frame is it: settling() / whenIdle()

The frame that first shows a page is the same frame the page swipe is animating
on. That frame has ~11ms at 90Hz; declaring Storm's 16K cards costs ~15ms of JS
thread. So the one frame that must stay smooth is handed the heaviest render in
the app, and the user sees it as two dropped frames mid-gesture.

The widget's answer is to skip that frame and declare on the next one. What it
needs to know is not "is anything animating" -- a card easing toward its target
is the engine's normal state and JS may repaint straight over it -- but
"does C currently own pixels a repaint would fight":

```
  settling() is true for exactly the page-transition states
    swipe_dragging            finger down, scene tracking the drag
    swipe_anim.active         finger up, the pair settling to rest
    swipe_commit_pending      commit not yet applied
    swipe_transition_active   outgoing snapshot still retained
```

Usage is three lines:

```js
if (env.layers.settling() && !env.layers.present('storm:0')) {
  placeholder(ctx);          // cheap, keeps the page legible
  env.layers.whenIdle();     // one render when the transition ends
  return;
}
```

`present_lab` previously inferred the same fact from three app-private cache
keys it wrote itself, retried on a guessed 16ms timeout, and capped itself at 8
attempts because a stale marker was indistinguishable from a live transition.
The engine cannot be wrong about its own transition, so the guess and the cap
both disappear; entering Storm now costs one deferred frame and one real one.

## Who owns a layer's position

`card()` seeds a layer's transform, `to()` and patch batches move it. When one
key is declared from two call sites (one badge shared by four pages, one header
title), "seed only what I just created" silently keeps the first caller's
geometry, and the second call site looks ignored — three separate bugs in the
demo app were this, each patched with a `to(..., duration: 0)` pin:

```
card('chrome:fps', {cx: 480, ...})   page A: narrow box, centered at 480
card('chrome:fps', {cx: 300, ...})   page B: wide box  -> stayed at 480,
                                              hanging off the right edge
```

So the initial is a declaration, not a creation argument:

```
re-seed a live layer when ALL of:
  the caller WROTE the field       (not a defaulted cx/opacity)
  the value CHANGED               (same layout every frame = inert)
  nothing else DRIVES the field   (no to(), no SoA patch ownership)
```

The third clause is what keeps declarative layout animating: `_stdlib`
re-declares every card at its new center and then calls `to()` to travel there,
so the first `to()` takes ownership for good and the declaration stops seeding.
The rule in one line: **card() declares content; whoever moves a layer keeps
it.**

## Never block on JS: gesture trackers (design, December 2026)

Status: design, nothing built. Rule: **JS runs at the edges of a motion
(declare, arm, result), never per frame and never per touch sample.** Tweens
already follow it on Android (`to()`, patches, settles run on the render
thread). Three things do not:

```
1 finger-follow is fed by JS
  finger -> host input thread -> q_touch ring (host_android.c:2017,
  busy JS collapses moves) -> JS thread: _runtime.js drag (10px slop,
  axis) -> widget onInput -> pageSwipeInput (_stdlib.js:3773)
  -> L.swipe(dx, y, h) -> layer_engine_swipe(sample_ms = now)
  The render thread projects the last sample at most 12 ms
  (layer_model.c advance_swipe_inner), then the page stops. JS busy
  200 ms = page frozen under the finger 200 ms, then a jump. The
  finger's capture time is dropped (swipe() gets no timestamps, so
  layers_env.c:1176 stamps the time JS got there), and the first
  frames wait for JS to see 10 px even when JS is idle.
2 pinch/pan is fed by JS: map (mapPinch, map@full/index.js:72),
  gallery viewer, orrery call ui.to(body, ..., 0) per sample.
3 The Mac and the software paths step the scene on the JS thread's
  tick (berrry_layers_frame in tick_impl, Runtime.m:710), so a busy JS
  thread stops tweens, nav slides and settles there. iOS with the Core
  Animation presenter does not: its display link already steps the
  engine on main (berrry_layers_host_frame, layers_env.c, try-lock),
  like Android's GLES worker; what it lacked was the finger (1, 2).
```

### Trackers: JS declares, native moves

A tracker is a declaration, made at render/layout time like a hit zone,
that lets the engine move a layer with the finger by itself:

```
mode    declared by                     moves             release
page    ui.pageList / pageList          x of the page     native picks the page:
        {band y,h, pages n-1,n,n+1      pair, clipped     > 1/3 width or
         as prefetched layer keys}                        velocity > v0
scroll  ui.scroll / scrollList          y offset of a     fling with decay,
        {viewport, content h,           tiled content     rubber band at
         tile keys, bounds}             layer             the bounds
view    ui.view / env.layers.track      scale + pan of    snap scale ('none',
        {key, viewport, scale           a body layer      'pow2', [list]),
         {min,max,snap}, pan bounds,    (1 finger pan,    fling pan, rubber
         doubleTap [scales]}            2 finger zoom)    band, double tap
```

Flow:

```
render/layout (JS)      declares trackers with the layers it already
                        declares; the engine keeps them like hit zones
DOWN    host input thread: berrry_layers_touch(phase, x, y, id, t_capture)
        -> lock-free sample ring (same pattern as the patch ring).
        Engine hit-tests trackers against PRESENT, in z order.
        Events still go to JS as today.
MOVE    engine decides slop and axis (thresholds pushed from the
        kernel's configure(), one table). Past the slop and on its axis
        the tracker claims the finger; JS events then carry
        {tracked: key} and the kernel makes no tap, swipe or page turn
        from them. A finger that moves less than the slop is never
        claimed, so a tap on a button inside a pager still reaches JS.
        A second finger turns a view pan into a zoom about the midpoint.
VSYNC   render clock: latest sample (real capture time) + lead.
        INK: nothing moves while a finger is down; one frame at release.
UP      engine settles (page / fling / snap) on its own clock, then
        posts one event: {kind:'track', key, page} |
        {kind:'scroll', key, offset} | {kind:'view', key, scale, tx, ty}.
        JS updates env.state and renders once after the settle
        (whenIdle).
```

#### Built: the pinch half of `view` (December 2026)

Two fingers only; one-finger pan, snap, fling and double tap are still JS.

```
capability   env.capabilities.viewTrack (BerrryHost.layers_view_track):
             Android only; iOS, Kindle, the Mac leave it 0 and keep the
             JS path. Never on INK. setprop debug.vibe.view_track 0 = off
declare      env.layers.track({x, y, w, h, originX, originY,
               scale: [full keys],      pinch scales + moves them
               anchor: [full keys],     only their anchor moves (labels
               anchorOffsets: [dx, dy, ...]})   stay screen-size)
             each layout; null clears. Kept while the owner has layers.
feed         host_android.c post_pinch -> berrry_layers_pinch -> a mailbox
             (layer_pinch_post) + touch kick, before the event is queued
             for JS. The render thread (layer_engine_view_poll, every
             frame in render_frame) claims a pinch that began in the rect
             and sets each target to f + (base - f_ref) * k / k_ref.
JS           trackState() -> {gesture, active, k, x, y, ...}: a new
             gesture id = the engine has it. Mid-pinch a JS pose (a redraw
             at the pinch's zoom, a label layout) is made for the gesture
             as JS last saw it: trackRebase(fx, fy, k) first, then to();
             to() on a tracked layer sets its base, the pinch carries on
             from there. On release JS reads trackState() (ends tracking
             at the same sample) and rebases as before.
log          "view track: N frames N samples in T ms, max gap, frame gap,
             input gap" per pinch (VibeLayers).
```

The map (`trackDeclare`/`trackClaim`/`trackSync` in map@full/index.js) is
the first user. A142, pinch with JS spinning 50 ms per pinch event: JS-fed
15-17 transform updates per second (gaps 66-84 ms), tracked 70-90 frames
per second (frame gap 12-23 ms). Unit test: `view_track` in
`engine/layers/tests/layer_model_test.c`.

### Content ahead of the finger

Motion never waits for content; content may arrive late.

```
page    neighbours are prefetched layers (env.layer prefetch:true, the
        revealed===2 path today). Missing: the engine slides a blank
        paper card and posts 'need page n'.
scroll  content in tiles of about one viewport. When the offset comes
        within one tile of an unrendered one: 'need tile k'; a blank card
        until it lands.
view    content is anchored in world coordinates: JS publishes a texture
        plus the world rect it covers, the engine draws it as
        world rect x live view transform. JS may publish any time
        (sharper map tiles mid-pinch, a full-res gallery crop after
        release) and never touches the transform, so there is no
        "redraw and reset the transform in the same frame" step (the
        map's moveBody + _holdUntil + timeout(170) dance goes away).
```

### Every host steps the scene off the JS thread

```
Android  GLES render thread (AChoreographer)        built
iOS      CADisplayLink on main steps the engine      built (CA presenter;
         (berrry_layers_host_frame, try-lock);        software path: JS tick)
         later, optional: tweens/nav as
         CABasicAnimation so the render server runs them
Mac      CVDisplayLink, same as iOS, CPU compositor  today: the JS tick
Kindle   INK: one frame per gesture                  nothing to stream
```

Locks: the stepping thread must never wait on JS. Declarations and tracker
updates go through the ring; the JS thread must not hold the layers lock
across a long software composite (the 50 ms `compose_damage` hold found on
iOS, `docs/threading.md`).

### Proof: the stall test

A probe (`dev/jsbusy@full` style) spins JS for 500 ms while a drag, a fling,
a pinch and a Back slide are injected (`tools/android/touch.mjs` on the
A142, XCUITest press-and-drag on the iPad, the harness on the Mac). Pass:
at VSYNC at least 25 frames in those 500 ms, and the tracked layer within
one frame of the injected finger. Run per host in CI-style scripts next to
`scripts/test-gestures.sh`.

### What changes for apps

```
pageList / ui.pageList   no API change: declares a page tracker inside;
                         pageListInput keeps its return shape and reads
                         the tracker result instead of calling swipe()
scrollList               keeps working row-stepped; ui.scroll and
                         scrollList({native:true}) opt in, default later
map, gallery, orrery     replace hand-written pinch/drag code with a
                         view tracker (~150 LOC of gesture code removed)
env.layers.swipe/to      stay for custom gestures (present_lab, portal,
                         storm, wine's mouse)
```

Order: page tracker + host tap on Android and iOS + stall test, then
scroll, then view, then the Mac.

Status (December 2026): the page tracker is built. Hosts post every
primary-finger touch to a mailbox (`berrry_layers_touch` ->
`layer_touch_post`, its own mutex, never the engine lock) before queueing
it for JS: Android's glue thread, iOS's main thread; a second finger posts
a cancel. `pageSwipeInput` arms the engine after the reveal
(`env.layers.swipeArm(dir, startX, startY, farPx)`, refused for another
finger or a lifted one); from then the frame clock (`advance_swipe`)
moves the page to the latest sample and, on the UP, settles it with the
kernel's rule (far, or 70 px in 300 ms, or 0.5 px/ms that way), cancelling
when no snapshot is ready. JS's own `swipe()` calls are ignored while
armed; on release it reads `swipeResult()` (2 committed, 1 cancelled,
0 not armed -> the old `swipeEnd` path) and renders the page the engine
chose. Test: `native_swipe` in `engine/layers/tests/layer_model_test.c`. Size: trackers, ring and
release ~400 LOC C; host taps ~40 LOC each; kernel/stdlib ~150 LOC JS; scroll
tiles ~300 LOC C + ~150 LOC JS; view mode ~250 LOC C + ~100 LOC JS; iOS
display link ~80 LOC; stall tests ~150 LOC.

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
6. App-GLES command stream and render-to-texture content.
7. Keyed declarative reconciliation over the retained primitives.
8. Vulkan backend later, only if profiling demands it.

Current progress:

```
1 field schema              DONE: shared 24-field C/JS contract
2 C interpolation/PRESENT   DONE: patch drain + active list + choreographer
3 JS API (JSC, now QuickJS) DONE: no-copy TypedArrays + batch commit
4 software backend          DONE: retained cards, mat4, parents, clips
5 GLES backend              DONE: render-worker ownership + instancing
6 app GLES contents         DONE: shared commands + uniforms + FBO surfaces
7 declarative components    DONE: keyed diff + deps + enter/exit + actions
8 Vulkan                    deferred by design
```

## Deliberate boundaries

- Easing uses the fixed `linear`, `ease` and `spring` u8 presets. Arbitrary
  cubic-bezier patches are intentionally outside the compact 16-byte ABI.
- Texture/content lifetime uses integer handles with ref-counted layer
  ownership. App-GL resources are process-lifetime retained definitions and
  rebuild their GPU names after context loss.
- `layer_schema.h` is the single field/ABI source. The engine binding
  (`engine/layers_env.c`; originally the JSC bridge) exports its
  constants into the no-copy JS buffer object, avoiding a duplicate JS table.
- Native render callbacks, imported external buffers and an e-ink GL
  readback/dither presenter remain optional platform extensions. No current
  widget or connected target needs them.
- The two remaining engine gaps are both closed on purpose, and neither is
  waiting for time: **Vulkan** (GLES holds 90 FPS at 16K instances; a second
  backend buys nothing until profiling says otherwise) and the **software blur
  filter** (see above — wrong cost and wrong output on the targets the software
  path serves). Reopen either only with a workload that demands it.

See also: `CLAUDE.md` (rendering pipeline, `ctx`/`env` API),
`docs/design-system.md` (e-ink visual language).
