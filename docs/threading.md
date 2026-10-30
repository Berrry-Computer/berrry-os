# Threading: scripts off the main thread

Rule: JavaScript (QuickJS widgets today, WASM tomorrow) never runs on the
platform's main/UI thread. Main does only what must be native there: capture
touches and keys, run the layer clock, present through the platform
compositor, call UIKit/Android UI. A JS render, a GC pause or a slow `require`
then cannot stall an animation frame.

Status (2026-10-29): **iOS implemented** (`app/ios/Runtime.m`,
`engine/layers_env.c`). Android, Kindle and the Mac runner are still
single-threaded; their plan is at the end.

```
            MAIN (UIKit)                         JS THREAD "berrry.js"
  touches/keys ──── js_post ───────────────▶ touch_impl / key_impl
  display link                                 QuickJS + Runner + engine
   ├ berrry_host_frame()                        render_frame()
   │   lock layers ─ advance clock ─ scene        └ env.layers calls (locked)
   │   present via Core Animation              publish() after every job
   │   unlock                                    ├ frame_pixels (committed copy)
   └ berrry_tick() ── js_post (coalesced) ──▶   ├ zones+labels, route, focus
  drawRect: frame_pixels under frame_lock        └ notify_main → setNeedsDisplay
  UIKit services ◀── call_native (dispatch_sync) ── env.native.*
```

## Threads

| Thread | Runs | Never |
| --- | --- | --- |
| main | UIKit events, display link, `berrry_layers_host_frame` (clock + CA present), drawRect of the committed frame, UIKit service calls | QuickJS, a widget render, waiting on JS (one exception: the bounded terminate save) |
| JS (`berrry.js`, NSThread, 16MB stack, own CFRunLoop, QoS user-interactive) | QuickJS, the Runner, every engine call except the clock step, http/native replies, timers | presenting (the presenter is main-only) |
| workers | CLI commands (own isolated JS runtimes), NSURLSession, ios_system | touching the widget runtime directly: replies go through `js_post` |

`js_post(block)` queues onto the JS run loop (`CFRunLoopPerformBlock` +
wake); with `BERRRY_JS_THREAD=0` it runs inline on main and everything behaves
as before (A/B switch).

## Contracts

**1. Input: post, don't wait.** `berrry_touch/key/resize/tick` return at once.
Each posts one job; the job runs the engine and then `publish()`es. Ticks are
coalesced (`tick_queued`): a busy JS thread sees one tick, not a backlog.
Order is preserved (one serial run loop), so a down/move/up sequence arrives
in order even if JS is behind.

**2. Publish: main reads snapshots only.** After every job the JS thread
copies what main needs, under `frame_lock`:

- `frame_pixels`: a copy of the engine's base framebuffer, taken when pixels
  changed, the size changed, or the layer base version moved;
  `frame_serial` bumps each copy, `frame_base_version` records which base it is.
- hit zones + accessibility labels (labels recomputed only when zones change);
- route, keyboard owner, soft-keyboard visible/mode.

Then it notifies main once (coalesced `dispatch_async`) to `setNeedsDisplay`.
`berrry_route()`, `berrry_zone*()`, `berrry_pixel_gray()` and drawRect read
these copies, never the Runner.

**3. Layers: one lock, never across a render.** `g_layers_mutex` (recursive)
guards the LayerEngine pointer and its model. The JS thread takes it per
`env.layers` call (a trampoline around every `put_fn`) and per engine frame
step; `env.layers.paint` takes it only to look the engine up and to upload the
texture, not while the JS draw callback runs. Main takes it for one clock
step. So the clock never waits for a JS render to finish. Lock order:
layers lock, then `frame_lock`.

**4. The JS thread never presents.** With `berrry_layers_set_threaded(1)` the
engine's present calls (`host_present`) only set flags: `g_scene_pending`
(present this scene) or `g_takedown_pending` (remove the host layers). Each
display-link tick main runs `berrry_layers_host_frame()`: takedown first, then,
if the scene is pending or the clock is animating, advance the clock, build
the scene and hand it to the presenter. A scene the presenter cannot express
(perspective, a swipe over a page that has layers) returns -1: main sets
`g_software_pending`, and the JS thread's next tick composites that frame in
software and drops the external presenter.

**5. Base pixels come from the committed copy.** A page swipe shows the
base's own pixels (slot `LAYER_SCENE_SLOT_BASE`). Main must not read
`engine.base` while JS draws into it, so `present_threaded` points those items
at `frame_pixels` instead, and only when `frame_base_version` equals the
item's `texture_version` (else it returns 0 and the scene stays pending until
JS commits that base). Card textures are only replaced under the layers lock,
so they are read in place.

**6. Native services hop to main.** A host hook that needs UIKit
(`env.native.*` via `call_native`, keyboard, clipboard, pickers) does
`dispatch_sync` to main when called off main. JS may wait for main; main never
waits for JS, so this cannot deadlock. Async completions (http, native
requests) come back with `js_post`. `berrry_native_changed()` is callable from
any thread: an atomic flag the next tick turns into a render.

**7. Saving.** Backgrounding posts a save inside a background task
(`berrry_save(done)`). Terminate is the one place main waits on JS:
`berrry_save_wait(1.0)`, bounded to one second.

**8. Startup.** `berrry_start(..., done)` starts the JS thread, posts the
engine start + first publish, and calls `done(ok)` on main. Main sets up the
presenter and the display link only then; before it the view shows a
placeholder.

Host hook kinds, for porting:

| Kind | Called on | Examples |
| --- | --- | --- |
| thread-safe | any thread | `native_changed`, clock/time, fs |
| main async | JS thread, result later via `js_post` | http, native requests, pickers |
| main sync | JS thread, `dispatch_sync` to main | clipboard, keyboard state, `env.native` getters |
| present | main only | layer presenter, drawRect |

## Testing and A/B

- `BERRRY_JS_THREAD=0` (simulator: `SIMCTL_CHILD_BERRRY_JS_THREAD=0`) runs
  JS on main. Home screen screenshots match pixel for pixel (AE 0) between
  the two modes.
- UI tests read route/zones from the snapshot (`berrry_route()`), so they
  poll as before; a published snapshot is at most one job behind.
- Engine tests (`scripts/test-layer-model.sh`, `tools/kindle/layer-test.sh`,
  `scripts/test-android-host.sh`) run single-threaded: the lock is a no-op
  unless `berrry_layers_set_threaded(1)` was called.

## Other platforms (planned)

| Host | Main/UI thread | JS thread | Compositor |
| --- | --- | --- | --- |
| iOS | UIKit, display link, CA present | `berrry.js` | Core Animation (done) |
| Android | NativeActivity looper: input capture, ANativeWindow/GL present | new JS thread owning QuickJS | GLES worker already off-thread; the clock moves to it |
| Kindle / MP01 INK | evdev reader + eips/EPDC refresh | JS thread | CPU compositor on the refresh thread |
| Mac host runner / testbed | none | SYNC: everything inline | CPU |

The same contracts apply everywhere: input posted to the JS thread,
snapshots published back, the presenter driven by the host's clock thread,
UI-only services hopped onto the UI thread. Tests keep a SYNC mode so frames
stay deterministic.
