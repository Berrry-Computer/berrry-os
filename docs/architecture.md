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
  layers 3-5 JS. It shares no C with engine/; layer 3 is the first thing
  both stacks run from one source.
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
    raster.c          8-bit gray raster, dirty tiles + shadow diff, shapes,
                      TTF fonts/text (stb_truetype), PNG/JPEG (stb_image), blits
    canvas.c          the ctx object: JS bindings over raster.c, make_ctx()
    terminal.c        VT/xterm emulator and env.term*; bytes go via the host
    input.c           hit zones, gesture targets, keyboard focus, event
                      batches, dispatch (tap/hold/swipe/drag/key), bubbling,
                      default Back
    env.c             the env object: timers, keyboard, layers stub,
                      clipboard, http (via host), fake providers, make_env()
    fs.c              env.fs sandbox, atomic writes, env.cache/scratch stores
    widgets.c         env.render/renderIcon, navigate/back/close, route stack
    state.c           env.state JSON I/O, child state, shared cache, sessions
    runtime.c         screen metrics, overlay keyboard, render_frame, job
                      draining, JS context lifecycle, app load, runner init,
                      the host table holder
    hosts/
      kindle.c        Kindle host + macOS host-smoke build + main()

  app/ios/Runtime.m   iOS host: fills BerrryHost from UIKit/ObjC services
  app/ios/Main.m      UIKit view, touch + keyboard translation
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
  env_layers                1                 0                 env.layers undefined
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
  4  RGBA32 raster                                               todo
     color on iOS; Kindle converts to gray at present().
  5  layers in the QuickJS engine                                todo
     layer_model + CPU compositor; INK cadence + eips damage on Kindle,
     Core Animation on iOS.
  6  maybe Android on QuickJS                                    open
     app/jni becomes one more host of engine/.
```
