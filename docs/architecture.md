# Berrry OS Architecture

Where code lives, which side of the native/JS line it belongs on, and the
contract between the shared widget engine and each device host. Porting
history and the capability vocabulary: [porting.md](porting.md). What stayed in
C on Android and why: [native-vs-js-split.md](native-vs-js-split.md).

## The five layers

```
  +--------------------------------------------------------------------+
  | 5  APPS & WIDGETS            JS, common                            |
  |    vibe/android/eink/minimal_phone/{apps,widgets,controls}/**      |
  |    draw with ctx, keep state in env, feature-detect capabilities.  |
  |    (later: never touch env.jni / native ops directly)              |
  +--------------------------------------------------------------------+
  | 4  JS PLATFORM LIBS          JS, common                            |
  |    lib/_stdlib.js, lib/_*.js, data/providers/**                    |
  |    one JS API per service; Android = JS over env.jni,              |
  |    iOS = env.native op -> ObjC, Kindle = absent via capabilities   |
  +--------------------------------------------------------------------+
  | 3  JS KERNEL                 JS, common     (step 2: input policy) |
  |    lib/_runtime.js, loaded by BOTH engines after _stdlib.js:       |
  |    gestures, focus, addressing + bubbling, claims, default Back.   |
  |    later: nav policy, instances, state-save scheduling             |
  +--------------------------------------------------------------------+
  | 2  NATIVE ENGINE CORE        C, common to QuickJS hosts            |
  |    engine/*.c: QuickJS bindings for ctx/env primitives, raster +   |
  |    fonts + images, VT terminal, module loader, JSON state I/O,     |
  |    input dispatch, frame loop                                      |
  +--------------------------------------------------------------------+
  | 1  HOST                      native, one per device                |
  |    kindle: fb0 + eips/EPDC, evdev, forkpty, curl, inotify, main()  |
  |    ios:    UIKit/CA, UITouch/UIKeyInput, ios_system + WASI + lg2,  |
  |            NSURLSession, WKWebView, ObjC services                  |
  +--------------------------------------------------------------------+

  Android stays on its own stack for now: app/jni/*.c (JavaScriptCore,
  ANativeWindow, ALooper) implements layers 1-2 by itself and runs the same
  layers 3-5 JS. The only C it shares with engine/ is the retained-layer
  core in engine/layers/ (model, CPU compositor, GPU stub); layer 3 is the
  first JS both stacks run from one source.
```

## The rule

```
  native = mechanism      pixels, glyphs, VT bytes, syscalls, OS APIs,
                          display, the event loop
  JS     = policy         what to draw, what an event means, where focus
                          goes, what to save and when
```

When a feature needs both, the native side exposes the smallest primitive that
makes the JS possible (a blit, a byte stream, an OS call) and the decision stays
in JS. A native function that decides *which* widget gets something, or *what*
a gesture means, is a candidate to move up to layer 3.

## Engine and host

The engine lives at `engine/` in the repo root, not under `tools/kindle/` or
`app/ios/`, because both of those are hosts of it: the Kindle build script and
the iOS Xcode project each compile the same `engine/*.c` and add their own host
file. Nothing in `engine/*.c` knows which device it runs on; there is no
`BERRRY_IOS` or Kindle ifdef in the engine core.

```
  engine/
    berrry_host.h     the host contract (BerrryHost table)
    engine.h          shared types (Runner, BerrryTerminal, TtfFont, ...),
                      constants and the engine's internal prototypes
    util.c            errors, files, paths, clamps, clocks, arg helpers
    modules.c         spec <-> path resolution, CommonJS loader, require(),
                      init/render/onInput call helpers
    raster.c          RGBA32 raster (straight alpha), dirty tiles + shadow
                      diff (damage-hint limited), shapes, TTF fonts/text
                      (stb_truetype), PNG/JPEG (stb_image), blits
    canvas.c          the ctx object: JS bindings over raster.c, make_ctx()
    terminal.c        VT/xterm emulator and env.term*; bytes go via the host
    input.c           hit zones, gesture targets, keyboard focus, event
                      batches, dispatch (tap/hold/swipe/drag/key), bubbling,
                      default Back
    env.c             the env object: timers, keyboard,
                      clipboard, http (via host), fake providers, make_env()
    fs.c              env.fs sandbox, atomic writes, env.cache/scratch stores
    widgets.c         env.render/renderIcon, navigate/back/close, route stack
    state.c           env.state JSON I/O, child state, shared cache, sessions
    runtime.c         screen metrics, overlay keyboard, render_frame, job
                      draining, JS context lifecycle, app load, runner init,
                      the host table holder
    layers_env.c      env.layers: the Android API over engine/layers/, the
                      layer surface on raster.c, per-frame capture/advance,
                      host or CPU compositing, stats()
    layers/           retained-layer core, shared with Android (app/jni
                      compiles the same files): layer_model.c (scene, clock,
                      hit test, damage, cadence), layer_cpu.c (software
                      compositor), layer_gpu_none.c (no-GPU stub),
                      layer_scene.c (scene-as-data for host compositors),
                      tests/layer_model_test.c (scripts/test-layer-model.sh)
    hosts/
      kindle.c        Kindle host + macOS host-smoke build + main()

  app/ios/Runtime.m   iOS host: fills BerrryHost from UIKit/ObjC services
  app/ios/Main.m      UIKit view, touch + keyboard translation
  app/ios/LayerPresenter.m
                      Core Animation presenter for env.layers
  tools/kindle/build-berrry-js-runner.sh
                      builds engine/*.c + engine/hosts/kindle.c into
                      berrry-js-runner (ARMv7 static) and
                      berrry-js-runner-host (macOS/Linux smoke)
  app/ios/project.yml lists engine/ (hosts/ excluded) at -O2
```

`Runner` (in `engine.h`) is still one struct for engine and host state. A few
fields are only ever touched by the Kindle host (`fb_map`, `fd`, `epdc_*`,
`refresh_*`, `hot_reload_*`, `http_reqs`). Moving them behind a host-private
pointer is cleanup for a later step; nothing in the engine reads them.

## Raster memory

The raster went from 1 to 4 bytes per pixel. At Kindle size (1236x1648) one
RGBA32 buffer is 8,148,096 B (~7.8 MiB); the engine keeps two (r->base and
the shadow used for the dirty diff), ~15.5 MiB against ~3.9 MiB for the old
gray pair. A screen with live env.layers adds a layer-free copy of base
(another ~7.8 MiB) plus one RGBA texture per layer; the LayerEngine reserves
its arena lazily, on the first env.layers call. At 600x800 a buffer is
1.83 MiB. The Kindle framebuffer itself stays 8-bit gray.

## Layers on the QuickJS engine

The engine runs one frame of the layer engine after every JS render and on
its own clock in between (`berrry_layers_wait_ms` tells the host loop how long
to sleep, `berrry_layers_frame` composes one C-only frame). The host loop
treats a C frame like a render: it presents the damaged rects. Cadence and
damage follow Android (CLAUDE.md, "Layer engine cadence and damage") with env
overrides instead of setprops: `BERRRY_LAYER_CADENCE=ink|vsync`,
`BERRRY_LAYER_DAMAGE=0` (every frame full), `BERRRY_INK_FRAME_MS=N`.

Kindle: eips takes no region, so the damage rect cannot pick a sub-rect for a
bare eips pass; it narrows the shadow diff, and with it the refresh regions
the EPDC ioctl path (BERRRY_KINDLE_REFRESH) updates. Under INK a to() lands in
one frame, so a step costs one refresh. `BERRRY_KINDLE_REPORT_DIRTY=1` logs the
regions (`refresh_regions n= pct=`).

iOS: frames are composed in the display-link tick; the presenter maps each
LayerSceneItem (texture, affine, opacity, clip, z) onto a holder + content
CALayer pair with implicit actions off, so CA never tweens on its own and the
engine clock stays the single source of truth (hit tests match what is
shown). The display link runs at 60 fps while layers animate, 30 otherwise.

## The host contract

`engine/berrry_host.h`. A host fills one `BerrryHost` and calls
`berrry_engine_set_host(&table)` before `initialize_runner()`. Every hook is
optional; NULL means the documented default.

```
  field                     Kindle            iOS               NULL default
  ------------------------  ----------------  ----------------  ---------------------
  name                      "kindle"          "ios"             "unknown"
  display_open(r,fw,fh)     mmap fb0 + RAM    -                 engine allocs fw x fh
                            backbuffer                          white RAM buffer
  display_close(r)          munmap/close fb0  -                 nothing
  present(r)                eips/EPDC refresh -                 host reads r->base
                            of dirty rects                      itself (iOS: CGImage)
  frame_begin(r)            -                 clear pending,    nothing
                                              refresh info
  frame_end(r)              -                 schedule next     nothing
                                              tick
  battery_percent()         sysfs             -                 unknown (null)
  describe(ctx,r,sys,caps)  kindle, fb, eink, ios, framebuffer, defaults stay false
                            network, pty,     network
                            terminal
  install_env(ctx,env)      -                 env.native and    nothing
                                              ObjC services
  raster_color              0 (gray at set)   1 (RGB)           0: colors reduced to
                                                                gray, images as luma
  env_layers                1                 1                 env.layers undefined
  layer_cadence             INK               VSYNC             AUTO: INK on 600x800
  layers_present(r,it,n)    - (CPU)           CALayer per layer software compositor
                                                                blends into r->base
  data_root_for_writes      0                 1 (bundle is RO)  writes under module
                                                                root data/
  keyboard_inset()          -                 soft kbd height   -1: engine draws the
                                                                overlay keyboard
  keyboard_request(v,mode)  -                 show/hide UIKit   nothing
                                              keyboard
  gestures(r,ctx,cfg)       -                 points x ui_scale e-ink px defaults
                                              thresholds        (kernel configure)
  http(ctx,argc,argv)       curl child        NSURLSession      env.http is a no-op
  term_start(t,shell)       forkpty           ios_system job    terminal never starts
                                              behind a pipe fd
  term_alive(t)             waitpid WNOHANG   job alive         dead
  term_stop(t)              SIGHUP/SIGKILL    stop job          nothing
  term_write(t,data,len)    write(2) loop     job stdin         dropped
  term_paste(t,data,len)    -                 job paste         term_write
  term_control(t,byte)      -                 job control byte  term_write of byte
  term_reply(t,data,len)    write(2)          job reply         term_write
  term_resize(t,cols,rows)  TIOCSWINSZ        job winsize       nothing
  term_execute(t,argv_json) -                 run argv in job   no env.termExecute
  term_write_returns_status 0 (undefined)     1 (bool)
```

The engine owns the VT state and reads terminal output from `t->master_fd`
itself (non-blocking `read()`), so a host only supplies the process behind that
fd. Logging is plain stdout on both hosts (Xcode captures it on iOS); there is
no log hook.

The capability defaults the engine sets before `describe` runs: core keys
(`fsRead fsWrite timers childRender routeStack touch overlayKeyboard`) true,
every device key false. A host flips only what it verified, which is how
`network` stays a computed fact on Kindle (a usable curl) rather than a
constant. The vocabulary itself: [porting.md](porting.md#the-capability-contract).

## The JS kernel (layer 3)

`vibe/android/eink/minimal_phone/lib/_runtime.js` defines one global,
`__runtime`, evaluated right after `_stdlib.js` by `engine/input.c`
(`kernel_load`, from next to the stdlib) and by `app/jni/jsc_bridge.c`
(`kernel_load`). It is not widget API: widgets keep calling `env.*` and
returning `true` / `claimed()`, and the engines call the kernel underneath.
An edit to it is a full JS reload, like `_stdlib.js`.

```
  C (mechanism)                         __runtime (policy)
  ------------------------------------  ---------------------------------------
  raw finger phases + ms clock    --->  touch(phase,x,y,t,hit) -> what it means
  zone under the finger (lookup)  --->  event(kind,hit,key,touch,owner)
  each env.render(child)          --->  enter/leave: dispatch it? bubble to it?
  each onInput return value       --->  result(ret, role): repaint / handled
  end of dispatch                 --->  back(): pop, blur, or nothing
  render pass                     --->  frameBegin/frameEnd: focus liveness
  nav push/pop                    --->  navigated()
  env.hasFocus()                  --->  hasFocus(me, isChild)
```

The full entry-point list, the per-host threshold table and every place the
two engines used to disagree: [input-event-system.md](input-event-system.md#the-input-kernel-lib_runtimejs-architecture-step-2-done).

## Adding a host

1. Write `engine/hosts/<name>.c` (or an ObjC/Swift file in the app, as iOS
   does) that fills `BerrryHost`, then call `initialize_runner()`,
   `render_frame()` and the input dispatch entry points from its loop.
2. Start with only `display_open` = NULL (RAM buffer) and read `r->base` after
   each frame: that is the host-smoke path and it renders every app.
3. Add `present`, input, `describe`, then terminals and http as the device
   allows. Anything left NULL degrades to "this host has no such thing".

Do not add `#ifdef <HOST>` to `engine/*.c`. If the engine needs a decision only
the host can make, add a hook (or a flag) to `BerrryHost` with a NULL default
that keeps today's behavior. The only platform conditional in the engine today
is the `struct stat` mtime field in `util.c`, which is libc portability, not a
host decision.

## Migration steps

```
  1  split the Kindle runner into engine core + hosts            DONE
     tools/kindle/berrry-js-runner.c (11,960 lines) -> engine/*.c +
     engine/hosts/kindle.c; iOS uses the host table instead of
     #include-ing the runner. No behavior change: Kindle renders are
     byte-identical at 1236x1648 and 600x800, the iOS host sweep is
     byte-identical across ~80 apps.
  2  JS kernel                                       input: DONE
     lib/_runtime.js, one file in both engines (QuickJS and Android
     JSC), owns gesture recognition, keyboard focus, event addressing
     + bubbling, the onInput return contract and default Back. Gone
     from C: the classifiers in app/jni/input.c, engine/hosts/kindle.c
     and app/ios/Runtime.m; focus/bubble/claim/consume state in
     jsc_bridge.c, main.c, engine/input.c and widgets.c. C keeps raw
     capture, the zone table + lookup, the nav stack, widget calls.
     Still todo: nav policy, instance lifetime, state-save scheduling.
  3  env.jni out of widgets                                      todo
     every JNI call moves into a layer-4 provider; widgets call the
     provider API, which iOS backs with env.native and Kindle omits.
  4  RGBA32 raster                                               DONE
     engine raster is 0xAABBGGRR, straight alpha. BerrryHost.raster_color
     = 0 (Kindle) reduces ctx colors to gray when set and draws images as
     luma, so every pixel has r==g==b; sync_shadow takes one channel into
     the 8-bit fb. Kindle renders are byte-identical to the gray engine
     at 1236x1648 and 600x800 (only the known nondeterministic apps
     differ). iOS (raster_color = 1) shows real color. Host runner:
     --out-ppm writes the RGB raster, --color forces color on a Mac run.
  5  layers in the QuickJS engine                                DONE
     Android's layer_model/layer_cpu/layer_gpu_none moved to engine/layers/
     and both stacks compile them. engine/layers_env.c binds the same
     env.layers API; stats() reports cadence, damage and compositor
     ("cpu" | "host"). Kindle: CPU compositor, INK cadence, the damage
     rect narrows the dirty diff and so the refresh regions. iOS: VSYNC,
     BerrryHost.layers_present -> one CALayer per layer (contents
     re-uploaded only on texture change), CPU fallback for frames CA
     cannot express (page swipe, perspective). Tests:
     scripts/test-layer-model.sh (C), tools/kindle/layer-test.sh
     (QuickJS binding + frame loop, via dev/layertest@full).
  6  maybe Android on QuickJS                                    open
     app/jni becomes one more host of engine/.
```
