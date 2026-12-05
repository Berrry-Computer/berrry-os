# Threading: scripts off the main thread

Rule: JavaScript (QuickJS widgets today, WASM tomorrow) never runs on the
platform's main/UI thread. Main does only what must be native there: capture
touches and keys, run the layer clock, present through the platform
compositor, call UIKit/Android UI. A JS render, a GC pause or a slow `require`
then cannot stall an animation frame.

Status (2026-10-29): **iOS, Android and Kindle (interactive) implemented.**
Terminal work counts as scripts too: a PTY flood or a CLI agent never runs on
main. The engine runner (Kindle, Mac host runner, `vibe-testbed`) runs on a
runner thread in every mode, so no host runs JS on main; tests stay
deterministic because that one thread does everything in order. Per-host
sections follow the iOS one.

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
in order even if JS is behind. Moves are merged the same way: a move still waiting
for JS takes the newer position instead of queueing its own job
(`move_waiting` in `berrry_touch`, like Android's `q_touch`), so a JS thread
stuck seconds per `onInput` gets one move, not a replay of the whole drag.
`PageSwipeStallTests` checks it on the iPad.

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
(`berrry_save(done)`); terminate posts one too and returns at once. Main
never waits for a save: backgrounding always came first, and `env.state`
writes itself within ~2s of a change anyway.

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
- Engine tests (`scripts/test-layer-model.sh`, `hosts/kindle/layer-test.sh`)
  run single-threaded: the lock is a no-op unless
  `berrry_layers_set_locking(1)` (Android: lock only) or
  `berrry_layers_set_threaded(1)` (iOS: lock + deferred present) was called.

### Enforced: no JS on main

`BerrryHost.on_main_thread` says whether the caller is the host's UI thread
while JS is meant to run elsewhere (Android: the Java UI thread, always;
iOS: main, unless `BERRRY_JS_THREAD=0`; Kindle: `main()`, unless the runner
thread failed to start). The engine calls `berrry_check_off_main()` wherever
JS starts (`eval_file`, `require`, `init`/`render`/`onInput`, kernel calls,
promise jobs) and from the QuickJS interrupt poll, so a script running on
main is caught both on entry and while it runs. It logs `berrry: JS on the
main thread (<where>)` once; `BERRRY_ASSERT_OFF_MAIN=1` aborts instead. iOS
Debug builds (every UI test run) set it, `scripts/test-android-host.sh` sets
it and fails on the line, and `BERRRY_JS_THREAD=0` on the harness (JS on its
main thread) is the negative control that trips it.

### Measuring main

The threads are named (`berrry.js`, `berrry.log`, iOS `berrry.terminal`), so
`/proc/<pid>/task/*/comm` and `top -H` show which one is busy. Two meters
measure main directly instead of through tap latency:

- iOS `BERRRY_MAIN_WATCHDOG=1`: a thread pings the main queue every 20ms and
  logs the worst wait each 5s (`berrry main watchdog`, also
  `Documents/watchdog.log`). Debug builds also run it under `BERRRY_TEST_RUN`, so every UI test measures main. A wait
  past 50ms also suspends main and logs its frame-pointer stack
  (`berrry main stall <ms>: <symbols>`; system frames show as `<redacted>`).
  Pull the file from a device with `ios-deploy --id <udid> --bundle_id
  com.berrry.os --download=/Documents/watchdog.log --to <dir>`.
- Android `setprop debug.vibe.glue_meter 1` (force-stop to apply): each 5s
  the glue thread logs its event count, its longest handler, and the oldest
  input event it was handed (kernel timestamp to glue, so a stalled UI
  thread, which forwards the InputQueue, shows up as age). A handler over
  100ms is logged without the prop. Stream it from the Mac
  (`adb logcat VibeOS:I '*:S'`); the on-device `logcat -c` and our
  `key_trace` lines can push it out of the ring buffer.

Workloads: a terminal flood (`yes flood`, iOS `js -e 'for(;;)print(...)'`)
and `dev/jsbusy@full` (spins JS 2s of every 2.1s). Measured October 2026:

```
                         A142 glue meter            iOS sim watchdog
                         input age / handler max    worst main wait
  idle                   17 / 0.9 ms                19-42 ms
  terminal flood         15 / 0.5 ms                30 ms
  jsbusy                 16 / 0.1 ms                0.3-6 ms
```

A142 under a `yes` flood in terminal@full with a tap a second (2026-10-30,
15s `atrace -a com.vibe.os sched input view gfx am`, parsed from the text
ftrace): the UI thread used 75ms of CPU, ran at most 2.2ms at a stretch,
waited at most 2.5ms from wakeup to running, and its longest slice
(Handler / `deliverInputEvent`) was 6.6ms; the glue thread ran at most 0.2ms.
`berrry.js` used 14.4s of the 15s with runs up to 130ms. So the 258-297ms
flood taps measured earlier are the JS thread's frame plus the screencap
polling floor (171-362ms idle), not main.

Rerun on the current build (2026-11-01, layers display-thread trylock in):
the flood left main at 141ms CPU, longest run 4.5ms, worst wakeup wait
2.6ms, no wait over 16ms; `berrry.js` 14.3s, runs up to 130ms. An app sweep
(33 apps opened, tapped and closed in three 40s traces) kept main's runs at
2.4-10.2ms and its waits under 8.1ms, while `berrry.js` ran up to 197ms. The
one long main slice was the browser's `WebViewChromium.init` (150ms), which
Android requires on the UI thread; it is WebView setup, not JS.

On the iPad (2026-10-30) the stall stacks named one real stall: 1.4-1.6s
at every launch, main inside `GCControllerManagerInit` (an IPC to the HID
server), started by the JS thread's per-frame `keyboard.hardware` native call
(`GCKeyboard.coalescedKeyboard`, `dispatch_sync` to main). The flag is now an
atomic in `NativeServices.m`, filled once on a background queue and by the
connect/disconnect notifications, read by the JS thread without a hop
(`berrry_ios_hardware_keyboard`). After it the worst wait in the three
responsiveness tests was 60ms, and every stack over 50ms was XCTest's own
accessibility snapshot; none had a QuickJS, terminal or WASM frame.

The full UI suite with the watchdog on in every test (the sampler also takes
the `berrry.js` stack) found one more: main's display tick waiting in
`berrry_layers_host_frame` on the layers lock while the JS thread ran the
software compositor under it (`compose_damage` from `layers_frame_end` or a
nav slide's snapshot), 50ms+ each. The display thread now try-locks and
skips that vsync. Rerun: 47 tests, 0 failures, no main stack in the layers
lock. Two native stalls remained and are fixed: the camera preview layer's
`session =` (330-530ms, AVFoundation IPC) is now set while the session is
still empty, and `pcm.*` no longer hops to main (`BerrryPCMPlayer` owns its
engine on a private serial queue; `pcm.start` was about 150ms). Rerun of the
Chords and Camera tests: worst main wait 33ms, no stall sampled.

Under jsbusy, taps wait for the JS thread: Back takes one spin plus the pop
(A142 1.0-3.2s), and each tap already queued gets its own busy frame first.

## iOS: terminal and commands

`TerminalSession` work (`terminal.*` native ops, including the per-tick
`terminal.poll`) runs on the serial `berrry.terminal` queue
(`call_terminal` in `Runtime.m`), not main: the JS thread `dispatch_sync`s
to it, so a busy PTY or `ios_system` command never stalls a display-link
tick. Nothing on that queue touches UIKit. Codex (`CommandCodex.m`) loads its
dylib under its own lock, separate from the run-state lock, so cancelling a
job never waits behind a load.

On hardware (2026-10-29, iPad Air 5, iPadOS 16.5.1, signed Debug build,
JS thread on): terminal Ctrl-C cancellation, paste, unicode rendering and
layers on Core Animation pass. `testBusyAgentLaunchCanRetry` failed once in
the batch and passed on rerun, in both modes.

## Android

`hosts/android/jni/host_android.c`. The NativeActivity glue thread is the "main" side
here: Android's UI thread blocks in the glue's lifecycle callbacks until the
glue thread gets back to `ALooper_pollOnce`, so a JS render on the glue
thread is an ANR. With the JS thread the glue thread only polls the looper,
queues input, owns the window, and answers lifecycle commands.

| Thread | Runs |
| --- | --- |
| glue (`android_main`) | looper, lifecycle, `ANativeWindow` ownership (`window_drop` on TERM_WINDOW), key decode (`hak_handle_key`), touch queueing |
| JS (`js_thread_main`, 8MB stack, JVM-attached) | QuickJS context start/reload, touches/keys/ticks/renders, presents, saves |
| GLES worker | the layer compositor, as before |

- **Queue:** `q_post(Q_WINDOW|Q_RESUME|Q_REPAINT|Q_PAUSE|Q_SAVE)` plus a 256-slot
  touch ring (`q_touch`, consecutive moves collapse); touches carry their
  capture time so gesture timing is the finger's, not the JS thread's.
- **Idle sleep:** with nothing queued the JS thread sleeps until the next env
  timer, timeout, service tick or software layer frame, at most 100 ms
  (`js_idle_wait_ms`). For 1 s after input, terminal output or a screen
  change it polls every 16 ms instead, so the polled sources (PTY output,
  inotify, the legacy trigger files) stay prompt; a render alone does not
  count, or a 1 s `env.timer` would keep it at 60 Hz. Other threads end the
  sleep: the glue's `q_post`/`q_touch`, `android_wake_js` (JNI and proxy
  results, http results, IME keys, a GL repaint request) and
  `berrry_bridge_wake` (BCP). Idle, that is ~10 wakeups a second instead of
  ~84 (MP01: ~800 us each). The legacy trigger files are checked once a
  second each (a `/sdcard` stat is ~1.5 ms on the MP01). Threaded, the glue
  loop waits up to 250 ms for an event instead of 16 ms: `vibe_glue_wait_ms()`,
  which the loader (`loader.c`, in the APK) `dlsym`s; a loader older than
  APK 1798 does not look for it and keeps polling at 16 ms.
- **GL idle:** the GLES worker posts its next Choreographer callback only
  while `layer_engine_wants_frames` (upload, animation, swipe, app GL) or a
  touch came in, and otherwise parks in `ALooper_pollOnce`. An unlock that
  leaves work (`LayerEngine.frame_kick`, from `layer_engine_app_unlock`) or
  a touch (`layer_touch_set_kick`) wakes it. A142, 20-40 s after a swipe:
  app 8.0% -> 2.9% of a core, the worker off the list (was ~100 wakeups/s,
  every vsync).
- **Sensors:** an accelerometer listener is woken at the sensor's system-wide
  rate (A142: ~52/s), whatever period it asks for. The shake queue is drained
  by its own thread every 200 ms (`berrry.shake`, 5/s), and the activity's
  orientation listener runs only while the camera wants it. A142 after both:
  idle 0.0-0.1% of a core, 0.8% 20-40 s after a swipe.
- **Locks:** engine layers lock, then `g_win_mutex` (present, attach, drop).
  `g_link_mutex` for the launch-intent/deep-link/alarm hand-off.
- **Saves:** PAUSE and SAVE_STATE both queue a save and return; the glue
  thread never waits for one.
- **Shutdown:** Android's `onDestroy` blocks the UI thread until
  `android_main` returns, so the exit path runs no JS at all: `g_js_abort`
  stops whatever script is running (the QuickJS interrupt,
  `BerrryHost.js_interrupt`), and the JS thread frees the context natively
  (`stop_context_ex(0)`: no save, no widget/service `destroy()`). The last
  save already ran at PAUSE, which always precedes destroy. The glue thread
  then joins a thread that is only freeing memory. A `.so` swap (nothing
  waiting on it) still saves and calls `destroy()`, with a 500 ms deadline.
  Nothing the JS thread can be inside at that moment waits on the UI thread:
  the PTY master is non-blocking and a write gives up after ~200 ms, a
  terminal stop escalates to SIGKILL after 100 ms, and every Java call that
  needs the UI thread (`runOnUiThread`, WebView) is posted, never awaited.
- **GL across pause:** PAUSE stops the GLES worker (`gl_pause`,
  `layer_engine_gpu_stop`: a trylock and a flag, no join) and presents are
  skipped until RESUME or a new window re-attaches it. Without that, a JS
  thread still rendering (a terminal flood) fed frames into a window that was
  being hidden. The worker then blocked on a buffer while holding the layer
  engine's mutex, `window_drop` waited on that mutex, and the UI thread waited
  in `surfaceDestroyed`. The surface is destroyed only after TERM_WINDOW
  returns, so nothing ever freed it: the app came back with no window. TERM_WINDOW
  also only stops the worker now. Its swap fails on the destroyed surface and
  the next attach reaps the thread.
- **A/B:** `BERRRY_JS_THREAD=0` / `setprop debug.vibe.js_thread 0` runs
  everything on the glue thread as before. `scripts/test-android-host.sh`
  passes in both modes (it calls `host_android_quiesce()` to wait for the JS
  thread before asserting, and resumes after each PAUSE it uses to flush
  saves, as Android does).

On hardware (2026-10-29, Nothing A142, loader APK, 1084x2412 VSYNC):
`Startup complete: QuickJS engine (JS thread)`. PTY reads are logged from the
JS thread (`seq 1 400000`, `yes` at ~260KB per read). Back during the flood
dispatches in the same frame. The pause fix above came out of this run:
Home + resume during `yes` hung in 3 of 3 runs before it and recovered in
4 of 4 after it, in both threaded and sync modes. An activity recreate (onDestroy)
during `yes` left `android_main` in 55 ms and 51 ms (two runs). Five more
recreates without the flood took 48–75 ms. All restarted cleanly with no ANR. The MP01
(INK) has not been tested on hardware; the harness covers INK.

## Kindle and the engine runner

`hosts/kindle/kindle.c` (the Kindle binary, `berrry-js-runner-host` on the
Mac, `vibe-testbed`). `main()` only starts `runner_main()` on an 8MB thread
and keeps SIGTERM/SIGINT (blocked, `sigwait`). The runner thread owns
everything else: in interactive mode (the KUAL service) its one `poll()` loop
covers evdev, PTYs, curl children, inotify, panel refresh and JS.

- **Stop (interactive):** main sets `g_stop_requested`, kicks `poll()` with
  SIGUSR2, and arms a 3 s deadline; past it the QuickJS interrupt
  (`BerrryHost.js_interrupt`) aborts the script, so a widget stuck in
  `for(;;){}` cannot wedge the service.
- **Stop (scripted: `--hit-seq`, `--out-pgm`, settle):** the signal kills the
  process as before (exit 143).
- **Children:** fork children reset the inherited signal mask
  (`child_reset_signals`), or a shell would ignore Ctrl-C.

Checked with the ARM Kindle binary under Docker (`linux/arm/v7`, a FIFO as
`--input`): clean SIGTERM stop, a spinning widget aborted after the grace
(`InternalError: interrupted`), a terminal child with `SigBlk 0`, and evdev
taps fed through the FIFO reaching JS.

On the Kindle itself (2026-10-29, KUAL service started with
`BERRRY_OS_BIN_SRC` pointing at the new binary): `js_thread=1` on the real
`/dev/input/event1`; two tasks, the runner thread with TERM/INT/USR1 blocked
(`SigBlk 0x4206`); the terminal's `sh` child `SigBlk 0`; SIGTERM stop in
300 ms; a `for(;;){}` widget aborted at the 3 s grace. Note for these tests:
the control script finds the runner with `pgrep -f berrry-js-runner`, so an
ssh command line containing that string is taken for the runner (and killed
by `stop`).

Rerun on the current build (2026-11-01, extension d46f9fff installed over
USBNet): 10 s of `yes` into the terminal's PTY left the main task at 0
utime/stime ticks, while the runner thread took 961 (it drains the PTY and
renders); SIGTERM under the flood still stopped the service in 300 ms.

## Terminals everywhere

The PTY drain (`term_read_pending`, `engine/terminal.c`) reads at most 256 KB
per call: a `yes` or `cat bigfile` costs one bounded slice per tick and the
rest stays in the kernel buffer for the next one, so input and frames keep
flowing. On every host the drain runs on the JS thread (iOS: the terminal
queue), never main.

## Platforms

| Host | Main/UI thread | Scripts | Compositor |
| --- | --- | --- | --- |
| iOS | UIKit, display link, CA present | `berrry.js` thread; terminal on `berrry.terminal` | Core Animation (app GL surfaces: `berrry.gl`) |
| Android | glue: looper, lifecycle, window, input queueing | JS thread | GLES worker |
| Kindle / Mac host runner / testbed | signals, stop watchdog | runner thread: poll loop, JS, refresh | CPU |

The same contracts apply everywhere: input posted to the JS thread,
snapshots published back, the presenter driven by the host's clock thread,
UI-only services hopped onto the UI thread. Tests stay deterministic because one
thread does the work in order (Android/iOS also keep `BERRRY_JS_THREAD=0`). A new host fills `BerrryHost.js_interrupt` so its stop
path can abort a runaway script.
