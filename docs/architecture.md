# Berrry OS Architecture

Where code lives, which side of the native/JS line it belongs on, and the
contract between the shared widget engine and each device host. Porting
history and the capability vocabulary: [porting.md](porting.md). What stayed in
C on Android and why: [native-vs-js-split.md](native-vs-js-split.md).

## The five layers

```
  +--------------------------------------------------------------------+
  | 5  APPS & WIDGETS            JS, common                            |
  |    os/{apps,widgets,controls}/**      |
  |    draw with ctx, keep state in env, feature-detect capabilities.  |
  |    never touch env.jni or iOS native objects directly (step 3)     |
  +--------------------------------------------------------------------+
  | 4  JS PLATFORM LIBS          JS, common                            |
  |    lib/_stdlib.js, lib/_*.js, providers/**                    |
  |    one JS API per service; Android = JS over env.jni,              |
  |    iOS = env.native op -> ObjC, Kindle = absent via capabilities   |
  +--------------------------------------------------------------------+
  | 3  JS KERNEL                 JS, common                  (step 2)  |
  |    lib/_runtime.js, loaded by the engine after _stdlib.js:         |
  |    gestures, focus, addressing + bubbling, claims, default Back,   |
  |    nav policy, instance lifetime, state-save scheduling            |
  +--------------------------------------------------------------------+
  | 2  NATIVE ENGINE CORE        C, common to every host               |
  |    engine/*.c: QuickJS bindings for ctx/env primitives, raster +   |
  |    fonts + images, VT terminal, module loader, JSON state I/O,     |
  |    input dispatch, frame loop                                      |
  +--------------------------------------------------------------------+
  | 1  HOST                      native, one per device                |
  |    kindle: fb0 + eips/EPDC, evdev, forkpty, curl, inotify, main()  |
  |    ios:    UIKit/CA, UITouch/UIKeyInput, ios_system + WASI + lg2,  |
  |            NSURLSession, WKWebView, ObjC services                  |
  |    android: ANativeWindow + GLES, ALooper, keys/IME, env.jni,      |
  |            forkpty, net.c http, WebView overlay, inotify           |
  +--------------------------------------------------------------------+

  Android used to implement layers 1-2 on its own JavaScriptCore stack
  (hosts/android/jni/main.c, jsc_bridge.c, renderer.c); that stack was deleted in
  October 2026 and Android is now one more host of engine/.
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

The engine lives at `engine/` in the repo root, not under `hosts/kindle/` or
`hosts/ios/`, because all of those are hosts of it: the Kindle build script, the
iOS Xcode project and `hosts/android/jni/Android.mk` each compile the same `engine/*.c`
and add their own host file. Nothing in `engine/*.c` knows which device it runs on; there is no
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
    layers/           retained-layer core (Android adds its GLES
                      compositor, hosts/android/jni/layer_gpu.c): layer_model.c (scene, clock,
                      hit test, damage, cadence), layer_cpu.c (software
                      compositor), layer_gpu_none.c (no-GPU stub),
                      layer_scene.c (scene-as-data for host compositors),
                      gles/layer_app_gl.c (env.layers.gl executor, GL hosts
                      only: Android's layer_gpu.c, iOS's LayerGL.m),
                      tests/layer_model_test.c (scripts/test-layer-model.sh)
    hosts/
      kindle.c        Kindle host + macOS host-smoke build + main()

  hosts/ios/Runtime.m   iOS host: fills BerrryHost from UIKit/ObjC services
  hosts/android/jni/host_android.c
                      Android host (make ndk): BerrryHost +
                      the VibeAPI loop, env.web/clipboard/cache, services,
                      file triggers, hot reload (see "The Android host")
  hosts/android/jni/host_android_keys.c, jni_bridge_qjs.c, pty_android.c
                      keys + IME through input.c, env.jni on QuickJS, the
                      Android PTY spawn
  hosts/ios/Main.m      UIKit view, touch + keyboard translation
  hosts/ios/LayerPresenter.m
                      Core Animation presenter for env.layers
  hosts/kindle/build-berrry-js-runner.sh
                      builds engine/*.c + hosts/kindle/kindle.c into
                      berrry-js-runner (ARMv7 static) and
                      berrry-js-runner-host (macOS/Linux smoke)
  hosts/ios/project.yml lists engine/ (hosts/ excluded) at -O2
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
(another ~7.8 MiB), on the software compositor a copy of the last composed
frame (~7.8 MiB more, for damage-limited JS renders) plus one RGBA texture per
layer; the LayerEngine reserves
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

The software compositor (`engine/layers/layer_cpu.c`) has two speedups that
draw the same pixels as the plain per-pixel path. A card whose transform
chain has no rotation, skew or perspective (translate + scale: the retained
UI) is blended through one texel map per column and one per row instead of an
unproject per pixel; opaque texels at opacity 1 are a store. And a JS render
no longer damages the whole frame: the new base is diffed against the last
one, and the damage is that bounding box plus the cards that changed;
everything else comes from the last composed frame (`front`). The first
frame, a resize, a GL bake or a host-compositor frame fall back to a full
compose. `BERRRY_LAYER_FAST=0` forces the per-pixel path (A/B);
`BERRRY_LAYER_VERIFY=1` redraws every software frame in full on the
per-pixel path and logs `layer_verify ok|mismatch` to stderr (a test hook).

Kindle: eips takes no region, so the damage rect cannot pick a sub-rect for a
bare eips pass; it narrows the shadow diff, and with it the refresh regions
the EPDC ioctl path (BERRRY_KINDLE_REFRESH) updates. Under INK a to() lands in
one frame, so a step costs one refresh. `BERRRY_KINDLE_REPORT_DIRTY=1` logs the
regions (`refresh_regions n= pct=`).

iOS: JS runs on its own thread and the layer clock on main
([threading.md](threading.md)): each display-link tick calls
`berrry_layers_host_frame()`, which advances the clock and presents the scene
under the engine lock while JS keeps running. The presenter maps each
LayerSceneItem (texture, affine, opacity, clip, z) onto a holder + content
CALayer pair with implicit actions off, so CA never tweens on its own and the
engine clock stays the single source of truth (hit tests match what is
shown). The display link runs at 60 fps while layers animate, 30 otherwise.

Android: JS runs on its own thread too; the NativeActivity glue thread keeps
the looper, lifecycle, window and input queueing, so a long render cannot
hold Android's UI thread in a lifecycle callback (ANR). Presents take the
engine layers lock, then the window lock. Kindle's interactive service runs
its poll loop off main, which keeps the signals and stops a runaway script
with the QuickJS interrupt. Details: [threading.md](threading.md).

Android: `layer_cadence` comes from `android_layer_cadence()`, which probes
the panel once (Minimal refresh-service permission file, `/system/app/MiniEink`,
manufacturer/brand/model/device props naming minimal/onyx/boox): INK on the
Minimal Phone, VSYNC on the A142, whatever the screen size. The GLES worker (`hosts/android/jni/layer_gpu.c`, carried over
from the old JSC runtime) composites on its own thread: `BerrryHost.layers_native`
says so per frame, and the engine then skips its own capture and composite and
`present` hands the frame to `layer_engine_gpu_capture_and_present`. When GL
fails to attach, or fails later, the host detaches it and the CPU compositor
takes over from the next frame. The setprops `debug.vibe.layer_cadence`,
`layer_damage`, `ink_frame_ms` are copied into the BERRRY_* variables at
startup, and `debug.vibe.layers_software=1` forces the CPU compositor.

### Page layers (env.layer)

Widget drawing stays immediate (`render(ctx, env)` redraws its screen), but a
widget can keep part of its output: `env.layer(key, {x, y, w, h}, version,
fn, opts)` runs `fn()` into that rect and keeps the pixels and hit zones it
made (layers_env.c, `PageLayer`). The next call with the same `version` (any
JSON value; a hash of it is compared) and the same rect copies them back
instead of calling `fn`. Rules:

```
version omitted          always drawn; the pixels are still kept for a swipe
fn rendered a child      never replayed on screen: the child repaints on its
                         own clock (digest data, an agent panel)
opts.prefetch            drawn off screen (the rect's pixels put back, zones
                         dropped); skipped while a page transition is in
                         flight, then drawn once it lands (render_when_idle)
new JS context           every page dropped (new code draws differently)
memory                   6 pages / 96 MiB, least recently used evicted
```

`env.layers.swipeReveal(dir, pageKey)` names a page of the same widget: when
it is kept and full-width, `layer_engine_swipe_reveal_band` puts its pixels
into the swipe band of the framebuffer and base and starts the transition
with no JS render (returns 2). The settled pair then holds until one render
draws the new page for real (nav dots, hit zones), so a host compositor never
shows a stale base for a frame. GL (Android) keeps the old reveal-then-render
path. `pageSwipeInput` takes it as `opts.layerKey(page)`; the home launcher
draws each page as `page:<n>` and prefetches both neighbors on VSYNC, so a
swipe is two cached textures moving and the first page render lands after
the settle. Chrome cards outside the swipe band (the pager's retained arrows)
ride on top of the swipe scene for an external presenter; a card inside the
band keeps that frame on the software path.

### Retained apps (layout())

The target shape for every full-screen app: `layout(env)` returns the whole
screen as an `env.ui` tree, the stdlib reconciles it into layers, and
`render()` only paints the same tree where there is no layer engine.
`apps/system/appdrawer@full` is the reference port.

```
layout(env)      { return uiTreeMode(env) ? tree(env) : null; }
render(ctx, env) { ctx.clear('#FFFFFF'); if (!uiTreeMode(env)) uiPaintTree(ctx, env, tree(env)); }
onInput          unchanged: ids, pageListInput(env, {stateKey}) and
                 eachInputEvent work as before

tree(env) = ui.zstack({key}, [
  ui.header(env, title, opts),             drawHeader as a card, same ids
  ui.canvas({key, x, y, w, h,              any immediate-mode block: the old
             origin: 'widget',             draw code, unchanged (widget
             zones: true,                  coordinates; env.hitZone calls
             deps: [...],                  become layer hits); repainted only
             transition: _UI_CUT,          when deps change; a cut, not a
             draw: function(c) {...}})     fade, unless the app wants motion
    .enter({opacity: 1, scale: 1}),
  ui.pageList(env, {...pageList opts,      pageList as a ui.pager: one kept
             version, renderItem(i, x, y,  canvas per page; renderItem gets
             w, ctx)}),                    the page's ctx as its 5th arg
])
```

Rules:

- `deps` must cover everything `draw` reads: state fields, module data (use
  a generation counter bumped where the data changes), geometry, the clock
  when time is shown (`Math.floor(Date.now() / 60000)`), and the pressed id
  for press feedback (`env.input.pressed === id`). A dep that is missing is a
  stale card; a needless one only costs a repaint.
- Measure text in `layout()` with `env._ctx` (`save`/`restore` around it).
- Split cards by how often they change: a ticking clock gets its own card, so
  the rest is not repainted every minute.
- Timers, loads and other side effects stay where they were or move into
  `tree()`; `layout()` runs every frame before `render()`.
- Child widgets: `ui.widget(spec, {x, y, w, h, params})`, not `env.render`
  inside a canvas (a canvas that renders a child is never replayed).
- An embedded child paints its tree (`uiPaintTree`) unless the parent passes
  `retained: true` (to `env.render` or `ui.widget`): then `env.retained` is
  set and the child reconciles its own tree into layers over the parent's
  frame at its rect, owned and hit-routed by the child. Only a parent that
  draws nothing over the child's rect may pass it (`modal_host` and the
  terminal's inline rows do; pick previews and pager slides do not). While a
  child runs, `env.spec` is its spec and `env.instanceId` its params (JSON,
  absent with no params): the ui tree's per-owner state (short keys for
  `ui.to`, actions, the cache scope) is keyed on them. A child
  whose embedded view is a different screen gates its tree to full screen
  (`uiTreeMode(env) && !isEmbedded(env)`: calendar, todo, digest).
- A retained child can hang under one of the parent's layers:
  `ui.widget(spec, {..., retained: true, parent: 'body'})` (a short or full
  key of a node in the parent's tree; on `env.render` it is the full key plus
  `parentX/parentY`, that node's top-left). The engine then converts the
  child's coordinates into that layer's space (`Runner.layer_origin`) and its
  root cards are configured with `{parent, parentOwner}`, so moving the
  parent's matrix moves the child with no repaint and taps still route to the
  child. A clip lives in its own layer's space and moves with its matrix: a
  scrolling viewport is a still, clipped outer group with a moving inner one
  (`dev/layerparent@full`, checked by `hosts/kindle/layer-test.sh`). A freed
  parent drops its children back to top level.
- The terminal is a tree (`apps/system/terminal@full`): a card per non-blank
  row inside a clipped `view` group and a `body` group that a scroll drag
  moves with `ui.to` (rows above/below are probed into extra cards first),
  inline widgets as retained children hung under `body`, modal chips as
  cards. A release scrolls the PTY and settles the body back to rest.
- The map is a tree too (`apps/internet/map@full`): a clipped `view` group,
  a `body` group a drag or pinch moves with `ui.to` (cx, cy, scale; VSYNC
  only), the tiles canvas under it (drawn with a margin on VSYNC, deps = the
  view and how many tiles are decoded) and the floating controls as one
  canvas above. The tiles are redrawn once, when the gesture lands.
- Wine is a tree too (`apps/tools/wine@full`, `wineTree`): one canvas per
  top-level guest window (`win:<hwnd>`), like wine-assembly's back canvas
  per window. `lib/_wine.js` keeps a version per window (a dirty site with
  no hwnd bumps them all) and `guest.layers()` hands each visible window's
  picture with a counter `n` that moves only when its pixels did; `n`, the
  cut and the scale are the canvas's deps. A window drag moves its layer
  and repaints nothing (on INK it stays put until the finger lifts); a busy
  window repaints its own layer, not the desktop or its neighbours. Our
  desktop, the guest's open menu, the cursor, the pad, the taskbar and
  dialogs are their own canvases. `layers=0` (or a host without layers)
  keeps the painted path (`compose()` into one frame).
- Not for the tree: WebView/camera overlays. Every other app under
  `apps/` has a `layout()` (November 2026).
- A host that shows a retained child's published title (`_modalHdr`) builds
  its header before the child lays out: `modal_host` renders the child from
  `render()` and asks for one more frame (`env.timeout(1)`) when the header
  it built is stale; `app.structure` takes the pager as a `ui.widget`, and
  the pager itself asks for the frame when its title changes while retained.
- Check: `hosts/kindle/retained-diff.sh <app dir>` renders HEAD and the
  working tree at 600x800, 1084x2412 and 1236x1648 on INK and VSYNC; a port
  is pixel-identical (`STATE=` seeds both, extra args drive input).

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
  layer_cadence             INK               VSYNC             e-ink probe: INK|VSYNC
  layers_present(r,it,n)    - (CPU)           CALayer per layer software compositor
                                                                blends into r->base
  data_root_for_writes      0                 1 (bundle is RO)  writes under module
                                                                root data/
  keyboard_inset()          -                 soft kbd height   -1: engine draws the
                                                                overlay keyboard
  keyboard_request(v,mode)  -                 show/hide UIKit   nothing
                                              keyboard
  status_bar(light)         - (Android: icon  -                 nothing
                            color, dark over
                            light paper)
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
  layers_native(r)          -                 -                 0: engine composites
  fs_resolve(arg,write)     -                 -                 /sdcard/berry-os/vibe
                                                                mapped onto the module
                                                                root
  state_file(spec,params)   -                 -                 one slugged file per
                                                                route + sidecars
  js_memory_limit           -                 -                 16 MB
  omit_capabilities         0                 0                 env.capabilities set
  bridge_wake()             - (polls wake fd) berrry_tick       next tick drains it
```

Android (`hosts/android/jni/host_android.c`) sets: `present` (ANativeWindow blit or the
GL worker), `frame_begin`/`frame_end`, `battery_percent`, `describe` (only
`system.hardwareKeyboard`), `install_env`, `raster_color` 1, `env_layers` 1,
`layer_cadence` (e-ink probe), `layers_native`, `keyboard_inset` (the IME inset, never
negative, so no overlay keyboard), `gestures` (the absolute thresholds the
old JSC runtime used, holds on MOVE), `http`, the `term_*` set over forkpty,
`state_file` (the pre-QuickJS Android paths), `fs_resolve` (absolute as-is, relative under
VIBE_ROOT/data/), `js_memory_limit` 256 MB and `omit_capabilities` 1. Keys
reach the engine as one dispatch each with the full description
(`runner_set_key_event`), not as a synthetic hit id.

### The control protocol (BCP) and the network bridge

Everything outside the app that drives it (`vibe-data`, an agent, a Mac over
adb, usbmux or Wi-Fi) speaks one protocol: newline-delimited JSON,
`{id, method, params}` -> `{id, result}` | `{id, error}`, plus pushed
`{event, data}` after `subscribe`. Spec, methods and security:
[control-protocol.md](control-protocol.md). Mechanism, one copy for every host:

```
  unix socket @berrry.com.vibe.os   TCP port (bridge_net.c)
  (uid via SO_PEERCRED)             first byte '{' -> bcp.c, 'POST' -> HTTP
            \                       /
       engine/bcp.c I/O thread: accept, uid check, read lines, write answers
            |  queue + berrry_bridge_wake()
  JS thread, each host tick:  berrry_bridge_net_drain -> berrry_bcp_drain
    JS_ParseJSON (never eval) -> auth | BerrryHost.bcp_method (host methods)
      | __bus.dispatch("bcp_request", {conn, id, method, params, peer})
        -> services/claude_bridge: provider.method, hello, subscribe,
           terminal.dump/handoff/open, bridge.info
    __bcpSend(conn, json) -> the connection the request came in on
```

No thread but the host's JS thread runs JS; the I/O threads only queue and
wake it through one shared wake (`BerrryHost.bridge_wake`, or
`berrry_bridge_net_wake_fd()` for a host asleep in poll()), so host loops did
not change when BCP arrived. Hosts: `berrry_bcp_listen_unix(name, uids, n)`
and/or `berrry_bridge_net_start(conf_dir, info_dir, allow_conf_file)` once at
startup, `berrry_bridge_net_drain` from the tick (it drains both), and
`berrry_bridge_net_stop` + `berrry_bcp_stop` before teardown (Android: before
a `.so` swap unloads the code their threads run). Hosts without services
(iOS, Kindle, the Mac runner) get the bridge module started by
`berrry_bridge_service`. A host adds a method by filling
`BerrryHost.bcp_method` (Android: `testbed.render`); everything else is JS.
A provider returns bytes as a `Uint8Array`; they travel as
`{$bytes: base64, length}` (`__bridgeBase64`).

Security posture: the unix socket admits listed uids only (Android: its own,
2000 = adb shell, root); another app gets `denied`. The TCP port binds
127.0.0.1 unless `bind=lan` (Android `setprop debug.vibe.bridge_port N` +
`debug.vibe.bridge_bind lan`, only adb shell can set those; iOS on by default
at 127.0.0.1:8765 for iproxy; iOS/Kindle `data/bridge.conf`). Each start
mints a 256-bit token from `/dev/urandom` into private storage (Android
`files/bridge.json`, iOS `Library/Application Support/berrry/`, Kindle
`data/`; 0600, deleted on stop, never logged); a client learns it with
`bridge.info` over a channel that is already trusted. The first BCP line on
TCP must be `auth` (constant-time compare, 4 KB and 5 s before auth); the
legacy `POST /query` needs the Bearer token, a Host that is an IP literal or
`localhost` (DNS rebinding) and a digits-only Content-Length. Limits: 16 BCP
connections, 64 requests in flight each, 1 MB lines, 48 MB of unread output;
HTTP 8 KB of headers, 1 MB body, 4 connections, 60 s for the reply. `bind=lan`
means anyone on the Wi-Fi can reach the port and the traffic is clear text:
trusted networks only. The old trigger files (`claude-query.json`,
`testbed.json`, `term_dump_req`, `.agent-handoff.json`) are read only while
`berrry_legacy_triggers()` is on (default, one release). Tests:
`scripts/test-android-host.sh`, the Mac runner with `--interactive` and
`BERRRY_BCP_SOCKET=<path>`.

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

`os/lib/_runtime.js` defines one global,
`__runtime`, evaluated right after `_stdlib.js` by `engine/input.c`
(`kernel_load`, from next to the stdlib) on every host. It is not widget API:
widgets keep calling `env.*` and returning `true` / `claimed()`, and the engine
calls the kernel underneath.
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
  env.navigate / env.back / link  --->  navRequest(op,spec,params)
  safe point, stack depth         --->  navNext(depth): apply it, or refused
  instance created / rendered     --->  instance(id,service,t): new? (+LRU)
  table full                      --->  victim(protect): who is evicted
  screen covered / popped         --->  screenLeave(id,how,hasParams): destroy?
  env.close                       --->  close(id): destroy? (drops the save)
  env.state may have changed      --->  stateDirty(id,t)
  idle tick / destroy             --->  stateDue(t) / stateFlush(id): write?
```

The full entry-point list, the per-host threshold table and every place the
two engines used to disagree about input: [input-event-system.md](input-event-system.md#the-input-kernel-lib_runtimejs-architecture-step-2-done).

### Navigation, instances and state saves (step 2b)

The same file decides three more things C used to decide on its own, and
decided differently in each engine (QuickJS and the since-removed Android
JSC runtime). C still owns the storage: the engine's `RouteStack` and child
stores, and every file write.

```
  policy                       kernel answer                  C applies it in
  ---------------------------  -----------------------------  -------------------------
  how deep                     navMax 8 screens, root         widgets.c handle_pending_
                               included; a push at 8 is       navigation
                               refused ('full')
  back at the root             refused ('root'): a no-op,     same; still prints
                               reported per request           back_empty=1
  order of requests            FIFO, every request counts     drained after the dispatch
                                                              or frame
  push of the spec on top      pushed again (one instance     widgets.c
                               per spec+params, as before)
  init                         once per instance lifetime     instance()/instInited()
  covered screen               kept alive (no destroy, no     screenLeave('cover')
                               re-init on return)
  popped screen                destroyed if parameterized,    screenLeave('pop')
                               a singleton stays alive
  fallback swap                the failed screen is destroyed screenLeave('replace')
  pool full                    least recently rendered, never victim(); the engine
                               a service, a pinned boot       has no table limit (the
                                                              JSC runtime had 32)
                               widget, a nav-stack entry or
                               the running widget
  env.close                    destroy if alive, drop the     close(); state file
                               pending save, then delete      unlinked after destroy
  when state is written        saveDebounceMs (2000) after    persist_state_if_due
                               the first change; at destroy   (host loop / tick, every
                               or screen switch if dirty;     frame)
                               everything at teardown/exit
```

Ids the engine hands the kernel (the JSC runtime used its widget id, `spec`
or `spec/HASH`): it uses `spec|paramsJSON` for a screen, `screen>spec|params`
for a child (a child's state lives in its screen's file, so it is scoped under
it) and `rt>spec|params` for a runtime-only child (the overlay keyboard).
Nothing expires by idleness: [instance-keys.md](instance-keys.md) is still a
proposal.

**Where the engines disagreed, and what won.** The rule was: the documented
behavior where there was one, else the stricter one.

```
  question                Android before          QuickJS before            now
  ----------------------  ----------------------  ------------------------  -----------------------
  depth cap               8 screens (nav_depth    16 frames + the active    8, refused at the cap
                          < 7, root not on the    one; overflow dropped
                          stack)                  the OLDEST frame
  nav request order       applied at the call     deferred; last navigate   FIFO, every request;
                                                  in a frame won; a pop     Android still applies
                                                  left a pending navigate   at the call
                                                  for the next frame
  covered screen          kept alive              destroy() on every cover  kept alive
  return to a screen      no init                 init() on every return    no init; its timer
                                                  (and every child re-      comes back (QuickJS
                                                  inited: _embeddedInited   parks one interval per
                                                  was reset)                screen)
  popped singleton        stays in the pool       destroyed                 stays alive
  child destroy()         on eviction / close     never called; env.close   on env.close (both)
                                                  only dropped the state
  pool eviction victim    oldest stamp (stamped   no limit                  least recently
                          at creation and child                             rendered; never a nav
                          render, not top-level                             entry, service, boot
                          render); only the                                 widget or the caller
                          active one protected
  env.close               unlinked the file, then destroy dropped state     drop the save, destroy,
                          destroy saved the dirty                           unlink: the file stays
                          state back (file reborn)                          gone
  env.back() from the     destroyed its own slot  -                         destroy deferred until
  popped param screen     mid-call                                          the call returns
  state write timing      2s after first change,  every frame one-shot;     Android unchanged;
                          on destroy, teardown    interactive Kindle only   QuickJS one-shot every
                                                  at switch/reload/exit;    frame (saveDebounceMs 0:
                                                  iOS every frame (ran as   the file is the result);
                                                  non-interactive)          Kindle + iOS debounce
                                                                            2s, plus switch/exit/
                                                                            background
  deep link (iOS)         Android: reset to home, pushed on top             reset to the root, then
                          then push                                         push (as Android)
```

The "Android before" column is the removed JSC runtime; the Android host now
follows the QuickJS rules, as an interactive session (2s save debounce).

Kept as they are, and why: child state is stored per screen
(`<state>.json` child map) where the JSC runtime stored it per spec
(`state/<spec>.json`); that is a storage layout, not a policy. The engine has
one env.timer slot (the visible screen's) where JSC had one per widget, so a
covered screen's timer is parked, not run.

## Our QuickJS patches

Every build extracts QuickJS 2026-06-04 into `hosts/kindle/artifacts/` and
runs `hosts/kindle/patch-quickjs.sh`, which applies `hosts/kindle/quickjs-*.patch`
in name order, once each (a `.applied-<name>` stamp in the tree). Each patch
explains itself in its header:

```
  quickjs-own-exception.patch      backtrace OOM no longer frees the error it decorates
  quickjs-x87-nan-safe.patch       NaN compares on a broken x87 (-DCONFIG_X87_NAN_SAFE only)
  quickjs-zz-compile-lookups.patch compiler: line/col checkpoints + name hash indexes;
                                   Claude Code's 55 MB bundle compiles in 4 s instead of
                                   59 s, byte-identical bytecode
```

A new patch is made against the tree with the earlier ones applied and named
to sort last. Check a compiler change by compiling `cli.chunks` (`claude-qjs
--compile`, `--strip 1` and `--strip 2`) and `jb.cjs` before and after and
`cmp`ing the `.qbc` files.

## The Android host (step 6)

`make ndk` builds `libvibe.so` from `engine/*.c`, QuickJS (fetched once into
`hosts/kindle/artifacts/`) and the Android host. There is no `ENGINE=`
switch any more: the JavaScriptCore build (`main.c`, `jsc_bridge.c`,
`renderer.c`, ...) was deleted, and APKs no longer ship `libjsc.so` or
`libc++_shared.so` (`APP_STL := none`). The library exports the same symbols
the JSC one did (`vibe_get_api`, `android_main`, `ANativeActivity_onCreate`,
`vibe_handle_new_intent`) and registers the same JNI natives, so the loader
APK, `make loader-push-so`, `make apk` and the Java side did not change.
Objects go to `build/obj-quickjs`, not `build/obj`, so a tree with leftover
JSC objects never ships a stale link.

What stays host-side, in `hosts/android/jni`:

```
  host_android.c       BerrryHost; the VibeAPI loop (startup/tick/render/
                       handle_cmd/handle_input/shutdown); ANativeWindow
                       present; touch -> kernel phases; launch intents and
                       berrry:// links; env.web (WebView overlay), env.clipboard
                       (ClipboardManager), env.http (net.c), env.cache and
                       cacheShared (KVCache), one-shot env.timeout,
                       env.invalidate, env.consumeAlarmFire, env.ui; services/*;
                       claude-query.json, testbed.json, term_dump_req;
                       inotify hot reload; stdout/stderr -> logcat (VibeQJS)
  host_android_keys.c  hardware keys + IME commits through input.c's resolver
                       (Alt layer, Sym/Ctrl latches); its own TU because
                       input.h and engine.h define the same names
  jni_bridge_qjs.c     env.jni on QuickJS: the same GC-wrapper handles,
                       pin/release, proxies and async callbacks as the old
                       jni_bridge.c, and the same native-method table for the
                       Java side
  pty_android.c        the shell spawn (bootstrap prefix, rcfile, codex
                       proxy env)
  layer_gpu.c, webview.c, net.c, hotreload.c, kvcache.c, input.c
                       carried over from the JSC runtime unchanged
```

Parity with the removed JSC runtime, feature by feature (the checklist the
switch was made against):

```
  feature                               QuickJS host
  ------------------------------------  ----------------------------------------
  drawing, text, images, fonts          engine (same widgets, same pixels as
                                        Kindle/iOS; JSC used renderer.c)
  touch: tap/hold/swipe/drag/cancel     done (kernel, JSC thresholds)
  hardware keys, Alt/Sym/Ctrl           done (input.c resolver, per key)
  IME text, backspace, keyboard inset   done (jni_bridge_qjs.c, latch/rearm)
  env.jni (pin/release, proxies, async) done (port of jni_bridge.c)
  env.web (WebView overlay, tabs)       done
  env.http                              done (net.c)
  env.clipboard                         done (ClipboardManager)
  env.cache / cacheShared               done (KVCache; survives hot + .so reload)
  env.state paths                       done (STATE_DIR/{spec}[/hash].json)
  env.fs path rule                      done (absolute as-is, relative in data/)
  env.timer / timeout / cancelTimers    done (timeout is a true one-shot)
  services/* (init, tick, state)        done
  claude-query.json bridge              done (vibe-data)
  terminals, bell, term_dump_req        done; PTYs survive a .so swap
  env.layers, GL worker, CPU fallback   done; INK auto on 600x800
  hot reload of JS                      done, but a FULL context reload on any
                                        .js change (JSC reloads one widget);
                                        state, routes, PTYs, cache survive
  loader .so swap                       done (own block magic "BQJS": a swap
                                        between engines cold-starts)
  launch intents, berrry:// links       done
  testbed.json (in-app render to PNG)   done
  _tb* primitives (testbed_runner)      done (bound in host_android.c, not
                                        engine/; test-gestures.sh passes)
  env.capabilities                      unset, as on JSC
```

Known differences: a hot reload re-evaluates the stdlib, kernel and every
widget (scratch state and focus reset). A cold start opens at the root like
JSC; a reload restores the route stack from the route-session sidecar.
Keyboard focus, bubbling and claims come from the same `lib/_runtime.js`
the JSC runtime already ran.

Offscreen renders use the same engine code `libvibe.so` runs:
`berrry-js-runner-host` on the Mac (`hosts/kindle/render-app-host.sh`, any
geometry via `BERRRY_RENDER_W/H`, fixture-backed `env.jni` through `--fakes`)
and `vibe-testbed` on the phone (`scripts/build-testbed.sh` compiles the same
runner with the bootstrap clang, sandboxed state in `vibe/state-testbed`, PNG
via `--out-png`; or cross-build it with
`sh hosts/kindle/build-berrry-js-runner.sh android`). The in-app
`testbed.json` trigger and the `_tb*` primitives live in `host_android.c`.

Tests without a device: `bash scripts/test-android-host.sh` builds
`host_android.c` on the Mac under ASan + UBSan, with the real engine,
QuickJS, input.c, kvcache.c and pty_android.c, and stand-ins for JNI, the
WebView, net and inotify (`tools/android-host-harness/`). It drives the
VibeAPI like the loader and checks: boot paints, a tap opens Todo, a
hardware key plus an IME commit save exactly "ahi", Back pops, the
claude-query bridge answers, testbed.json writes a PNG, dev/testbed_runner
plays the test-gestures.sh timeline through the `_tb*` primitives and gets
the same pages, a hot reload and a
.so swap keep the routes, window loss stops presents, and exit frees the
block. `HARNESS_W=1084 HARNESS_H=2412 HARNESS_DPI=420` runs the A142
geometry. Device checks (GL, IME, WebView, e-ink): the checklist in the
step 6 merge notes.

### Home button: one activity, one engine

Berrry can be the Android default Home (Settings > Default Home opens
`android.settings.HOME_SETTINGS`; the role also gives the process launcher
oom priority, `oom_score_adj` 600 in the background). The HOME intent filter
is on `HomeActivity`, not on `VibeNativeActivity`:

- Android 10+ starts a HOME intent in the home-type root task and does not
  reuse a singleTask instance that lives in a standard task (opened from
  another launcher, `am start -n`, `make loader-push-so`). With the filter on
  `VibeNativeActivity`, a Home press made a second one in the same process,
  a second `android_main`, and a second engine over the first one's globals
  (`host_android.c`): two JS threads, a black screen, or a SIGSEGV.
- `HomeActivity` (`Theme.NoDisplay`, own `taskAffinity`, excluded from
  Recents) starts `VibeNativeActivity` with `FLAG_ACTIVITY_NEW_TASK` and the
  `com.vibe.os.HOME` extra and finishes in `onCreate`. The one
  `VibeNativeActivity` task comes forward (`onNewIntent`), and
  `apply_launch_intent` treats the extra like the HOME category: back to
  `app.home.launcher` at the root of the nav stack. A bare HOME intent still
  counts, for an older manifest.
- Backstop: `hosts/android/jni/glue_guard.h`, used by both `android_main`
  loops (loader.c, and the direct build in host_android.c). A second activity
  that reaches `android_main` while the engine runs for another never loads
  or starts it: `VibeNativeActivity.yieldToLiveInstance` makes it a dormant
  activity that only moves the live task to the front (`REORDER_TASKS`), and
  its glue thread serves the looper with no handlers until its destroy. It
  does not finish and does not forward with `startActivity`: on MP01 with
  HOME on `VibeNativeActivity` both looped (a finished home-task activity
  makes the system start Home again at once; a singleTask forward comes back
  to the duplicate's own `onNewIntent`). An older instance that is finishing
  or being recreated is waited for instead. A `.so` swap does not go through
  the guard. `a_startup` also refuses a second activity and `a_shutdown`
  ignores one, for an older loader without the guard.

Check on a phone: `dumpsys activity activities | grep -c 'Hist.*VibeNativeActivity'`
is 1, and `/proc/<pid>/task/*/comm` has one `berrry.js` (the JNI workers are
`berrry.jni`, the GL render thread `berrry.gl`).

### Accessibility (screen readers, Switch Access, UI automation)

The canvas is one native surface, so the host has to tell the platform what is
on it. The contract is the same on iOS and Android:

- **What is exposed:** every tap target, from `runner_tap_targets()`
  (`engine/input.c`): the zone table, then the layer targets of a retained tree
  (`layer_engine_hit_layers`), clipped to the screen. Later = on top, so a point
  resolves to the LAST target containing it, as `hit_zone_at()` does.
- **What it reads as:** `tap_target_label()`: `app:N` is the label of
  `env.state.apps[N]` (launcher tiles), `back_btn`/`_page_next`/`_page_prev`
  get words, `kbd:x` reads as `x`, anything else as its id. A widget gets a
  good label by giving its zone a readable id. Labels need JS, so a host
  recomputes them only when the list changed.
- **Activating one:** a tap at the target's center through the same path a
  finger takes (layer engine first, then the gesture kernel), so a widget
  cannot tell the difference.

iOS: `Runtime.m publish()` snapshots the list after every JS job; `Main.m
accessibilityElements` makes UIAccessibilityElements (id, label, frame in view
points) and `accessibilityHitTest` picks the last match; VoiceOver activates by
tapping.

Android: only while a service is on (TalkBack, Switch Access, a uiautomator
connection: `AccessibilityManager.isEnabled()`, read once by `jni_bridge_init`
and then pushed by a state listener). The JS thread checks the list after each
frame (`host_android.c a11y_publish`) and, when it changed, hands ids, labels
and framebuffer rects to `VibeNativeActivity.setAccessibilityTargets` ->
`AccessibilityView`: a transparent, non-focusable full-window view on the decor
whose hand-written `AccessibilityNodeProvider` exposes one virtual Button per
target (virtual id = index, content description = label, view id resource name
= zone id) and sends `TYPE_WINDOW_CONTENT_CHANGED`. It takes no touches or keys
(the native input queue answers them first), so the IME editor and the
hardware-key path are unchanged. Explore-by-touch arrives as hover events,
which the native side passes on (returns 0) while a service is on, so they
reach the view. `ACTION_CLICK` calls `nativeOnAccessibilityClick(x, y)` ->
`vibe_a11y_tap`: a DOWN and an UP queued for the JS thread like a real finger.
With no service on, the cost is one atomic load per frame. Check it with
`adb shell uiautomator dump`; the harness (`scripts/test-android-host.sh`)
checks the published list on home and that a click pages and opens an app.

QuickJS became the default in October 2026 after the A142 device pass (boot,
gestures, Gboard IME, JNI providers, http, WebView, PTY, layers, JS hot
reload with route restore, .so swap). After the MP01 pass (hardware keys,
e-ink refresh) the JSC stack was deleted from the tree.

## Adding a host

1. Write `hosts/<name>.c` (or an ObjC/Swift file in the app, as iOS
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
     hosts/kindle/berrry-js-runner.c (11,960 lines) -> engine/*.c +
     hosts/kindle/kindle.c; iOS uses the host table instead of
     #include-ing the runner. No behavior change: Kindle renders are
     byte-identical at 1236x1648 and 600x800, the iOS host sweep is
     byte-identical across ~80 apps.
  2  JS kernel                                                   DONE
     lib/_runtime.js, one file in both engines (QuickJS and Android
     JSC), owns gesture recognition, keyboard focus, event addressing
     + bubbling, the onInput return contract and default Back. Gone
     from C: the classifiers in hosts/android/jni/input.c, hosts/kindle/kindle.c
     and hosts/ios/Runtime.m; focus/bubble/claim/consume state in
     jsc_bridge.c, main.c, engine/input.c and widgets.c. C keeps raw
     capture, the zone table + lookup, the nav stack, widget calls.
     2b: nav policy (depth cap, request order, Back at the root),
     instance lifetime (init once, cover/pop/replace, LRU victim,
     env.close) and state-save scheduling (debounce, flush at
     destroy) moved too, see "Navigation, instances and state saves".
     Gone from C: the depth checks and pop-destroy rule in
     jsc_bridge.c, its LRU scan and 2000ms flush rule; widgets.c's
     drop-oldest overflow, lastNavigation/lastBack, destroy-on-every-
     switch and _embeddedInited; runtime.c's per-frame save rule.
     Tests: node tools/test-kernel-policy.js, hosts/kindle/nav-policy-
     test.sh (QuickJS, dev/navtest@full fixture).
  3  env.jni out of widgets                                      DONE
     every JNI call moved into a layer-4 provider; widgets call the
     provider API, which iOS backs with its env.* native objects and
     Kindle omits (available() false -> drawUnavailable or a notice).
     No app, widget, control or service calls env.jni any more
     (rg 'env\.jni' outside lib/ and providers/ finds comments
     only). Providers:
       lib/_intents.js       openUrl, openLink, dial, composeSms
       lib/_android.js       activity hooks: keepalive, hardware-key
                             bridge, input debug, EGL test, download
       lib/_volume.js        stream volumes + ringer (iOS: read-only)
       lib/_connectivity.js  wifi/bluetooth state, scan, toggles
                             (iOS: path status only)
       lib/_player.js        + available, scanLibrary
       lib/_camera.js        photo + QR sessions (Camera2 / env.camera)
       lib/_light.js         torch + screen brightness
       lib/_mic.js           recorder + pitch listener
       lib/_tone.js          PCM stream (AudioTrack / env.pcm)
       providers/{contacts,calendar,sms}  + access, timezone,
                             compose
     Generic env.jni stays for those libs.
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
     scripts/test-layer-model.sh (C), hosts/kindle/layer-test.sh
     (QuickJS binding + frame loop, via dev/layertest@full).
  6  Android on QuickJS                                    DONE (switch)
     hosts/android/jni/host_android.c is one more host of engine/, built with
     make ndk (the default since October 2026; the JSC stack,
     main.c + jsc_bridge.c, was deleted after the MP01 pass). env.jni ported to
     QuickJS (jni_bridge_qjs.c), PTY spawn shared (pty_android.c).
     Engine hooks added: layers_native, fs_resolve, state_file,
     js_memory_limit, omit_capabilities, runner_set_key_event. Kindle
     and iOS unchanged (sweep byte-identical, iOS tests pass). Tests:
     scripts/test-android-host.sh. See "The Android host (step 6)".
```
