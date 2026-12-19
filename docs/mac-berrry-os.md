# Berrry OS on macOS (design)

Status: M0, M1 (2026-11-29), M2, M3 `--dev` and M4a unsigned (2026-12-11)
built. M4 (Developer ID) and M5 onward are design. Written 2026-11-29.

**Built so far:**

- **M0.** `hosts/ios/LayerPresenter.h` no longer imports UIKit: it typedefs
  `BerrryLayerHostView` to UIView or NSView. `tools/ios/app-sweep.sh` and
  `tools/ios/test-http.mjs` build and run on the Mac again. They link the
  engine from `hosts/mac/build-engine.sh` plus the weak stubs in
  `hosts/mac/AppleHostStubs.m`, and run with `BERRRY_JS_THREAD=0`.
  - Known: `test-http` still stops at its pager-dot pixel assertion. The
    assertion predates the `drawPageIndicator` redesign. HTTP and fonts pass.
- **M1.** `scripts/build-mac.sh` builds `build/mac/Berrry.app` with plain
  clang, no Xcode project. The engine is the static lib from
  `hosts/mac/build-engine.sh`, and the Apple runtime is `hosts/ios/Runtime.m`
  itself, compiled with `-DBERRRY_MAC=1`.
  - **Why `BERRRY_MAC`, not `TARGET_OS_OSX`:** the macOS-built tools still run
    the iOS flavor.
  - **Shell files:** `hosts/mac/{MacMain,BerrryMacView,MacServices,MacDriver,AppleHostStubs}.m`.
  - **Display and input:** the view shows the committed frame as its layer's
    contents and ticks from `NSView.displayLink` (plus a 10 Hz stand-in timer
    while the link is quiet: window hidden, display asleep). Mouse is one
    finger, keys go through `berrry_key`, Retina comes from
    `backingScaleFactor`, and live resize goes through `berrry_resize`.
  - **Paths:** widgets run in place from the repo's `os` with hot reload.
    Data, state and the private files (boot guard, bridge token) live in
    `build/mac/home/` (`private/` there, not `~/Library`).
    `BERRRY_WIDGET_ROOT`, `BERRRY_DOCUMENTS` and `BERRRY_WINDOW=WxH` override
    them.
- **M2 (2026-12-11).**
  - **Layers on Core Animation:** `.layers_present` is on for the Mac too:
    `hosts/ios/LayerPresenter.m` (now AppKit or UIKit) puts one CALayer per
    layer in a sublayer of the view's layer, scaled by `pixelsPerPoint`, at
    VSYNC. Nav push/pop slides and page swipes run off the JS thread;
    `env.layers.stats().compositor` is `"host"`.
  - **Pointer:** trackpad magnify is `berrry_pinch`. A two-finger scroll
    (or a mouse wheel, 40 pt a line, ended after 150 ms idle) is a
    synthesized one-finger drag at the pointer; momentum is ignored and a
    scroll that moved under 6 pt is cancelled, so it never taps.
  - **Terminal:** `hosts/pty_posix.c` (forkpty, alive/stop/write/resize,
    lifted out of `hosts/kindle/kindle.c`, which now uses it too) backs the
    Mac term hooks in `Runtime.m`: the login shell (`$SHELL`, else the
    passwd entry, else `/bin/zsh`, argv0 `-zsh`), `TERM=xterm-256color`,
    `COLORTERM=truecolor`, real `HOME`, started in the checkout the widgets
    run from. `env.system.shell` tells `terminal@full` to start it instead of
    the Android bootstrap bash. `terminal.run` (`vibe-data run`) uses
    `engine/posix_run.h` with `/bin/sh` in the same directory.
  - **Services (`MacServices.m`):** clipboard, `openUrl` (web and mail
    schemes only), `share` (NSSharingServicePicker), `apps.list` /
    `apps.open` (the `.app` bundles in `/Applications`,
    `/System/Applications`, their `Utilities`, `~/Applications`; open only
    takes a path from those), battery (IOKit), `terminal.directory`.
  - **Background:** `BerrryHost.background` paints the window and the view's
    layer in THEME.bg (paper on this LCD) before the first frame and under a
    live resize.
  - **Develop menu:** Reload JS (Cmd-R, `berrry_request_reload`), Show
    Widget Root, Choose Widget Root... (stored in the user defaults, used
    from the next launch; a checkout root is taken as its `os/`), Use
    Built-in Widget Root, Show Data Folder. Not in an exported app.
  - **Capabilities:** `mac`, `framebuffer`, `hardwareKeyboard`, `network`,
    `maps`, `openUrl`, `share`, `appList`, `appLaunch`, `pty`, `terminal`,
    clipboard, and `appGl` since M5. Still no `audio`, `camera`, `gps`, `webview`.
  - **Test driver:** `BERRRY_MAC_DRIVE=<file>` (`hosts/mac/MacDriver.m`)
    plays click/drag/type/key/scroll/pinch/resize/fullscreen/open, `keydown`/`keyup`/
    `keyhold NAME MS` (letters, digits, Space, arrows, F1-F12), `move X Y`
    (hover), `rclick X Y`, and `source PATH` (splices in a file's lines,
    waiting up to 30 s for it: look at a shot, then decide the next input),
    and takes
    `layershot`s: the view's layer tree rendered in process (sublayers put
    in z order first, since `renderInContext` ignores `zPosition`). A shell
    without the Screen Recording grant gets no window pixels from
    `screencapture` or `CGWindowListCreateImage`, so this is the proof
    path. `BERRRY_BOOT_GUARD=0` keeps repeated short runs out of rescue.
  - **Verified on this Mac (macOS 14.8, Retina 2x):** launcher, Calculator
    `12*3` Enter = 36, Back, resize to 1000x640, relaunch keeps state and
    route; push and pop slide (mid-slide frames captured, no sliver left at
    the edge); Terminal runs zsh in the checkout, `git status`, and finds
    `claude` and `codex`; `app.map@full` pinch zooms out and in and a
    scroll pans it; Agent and Terminal tiles show on the launcher; the
    Kindle host runner still builds and renders with the shared
    `pty_posix.c`; the app drawer lists `/Applications`.
  - **Not yet:** app icons in the drawer (it lists the apps as lettered
    tiles; `apps.open` was not exercised by the tests), hover cursor,
    AV and location services, WKWebView.
    `term_paste`/`term_control`/`term_execute` and the agent hand-off into a
    new tab came with M4a (below).
- **M3 `--dev` (2026-12-11).** `scripts/export-mac-app.sh <spec> --dev`
  makes one app a Mac app: the `build-mac.sh` binary, renamed, plus
  `Resources/{widgets,fonts}` from `tools/export/app-closure.mjs --strict`,
  `AppIcon.icns` from `render-icon.sh`, `berrry-app.json` (root, entry,
  name, window), an Info.plist from the closure (name, bundle id, version,
  category), ad-hoc signed. `MacMain.m` reads `berrry-app.json`: the root is
  that entry (`berrry_set_root_widget`), the menu and window take its name
  and size, there is no Develop menu, and data lives in
  `~/Library/Application Support/<bundle id>`. `export-mac-app.sh
  'app.orrery@full()'` gives `build/export/Orrery.app`, 7.4 MB, which opens
  straight into Orrery (no ANGLE: Orrery sees `appGl` false and uses its
  software path). Still open from section 3: the Back chevron at the root
  (`env.system.standalone` + nav depth), a universal binary, `Assets.car`.
- **M5 GL app layers (2026-12-11).** `scripts/build-angle.sh` builds ANGLE
  from source at the revision Chromium 156.0.8078.129 pins
  (`71dd013cb359`, Metal backend only, no Vulkan/SwiftShader/tests) into
  `build/angle/<rev12>/{arm64,x86_64,universal}/lib{EGL,GLESv2}.dylib`
  (`build/angle/current` links the last one; sources and depot_tools in
  `build/angle-src/`, about 13 GB after `gclient sync`, none of it in git).
  `build-mac.sh` compiles `hosts/mac/LayerGLAngle.m` and
  `engine/layers/gles/layer_app_gl.c` when that exists, weak-links the two
  dylibs and copies them into `Contents/Frameworks` (`BERRRY_ANGLE=0` builds
  without). `LayerGLAngle.m` is `LayerGL.h`'s contract on EGL: its own
  `berrry.gl` thread, a 3-buffer ring of IOSurface CVPixelBuffers per GL
  surface bound as pbuffers (`EGL_ANGLE_iosurface_client_buffer`) and
  through `eglBindTexImage` to the executor's texture, ticked by an
  `NSScreen` display link; the unchanged `LayerPresenter.m` shows the
  IOSurface as layer contents. `appGl` is true only when the EGL display,
  the iosurface extension and an ES3 context all come up; an app bundle
  without the dylibs logs `ANGLE not in this bundle` and draws its
  fallback (`BERRRY_APP_GL=0` forces that). `export-mac-app.sh` copies the
  dylibs only when `caps-scan` says the closure uses `env.layers.gl`:
  `Orrery.app` 12 MB with ANGLE (arm64 dylibs 4.5 MB: libGLESv2 4.4 MB,
  libEGL 0.1 MB), `Stopwatch.app` 7.3 MB without. Only arm64 is built so
  far (`build-mac.sh` is arm64); `build-angle.sh` with no args also builds
  x86_64 and the universal pair, for M4's universal binary.
  The driver's `shot` (this process's own window) includes the GL
  IOSurfaces; `layershot` swaps them for CGImage copies while it renders,
  since `renderInContext` skips IOSurface contents.
  **Verified (M1 Mac, macOS 14.8):** Orrery's shader sun (differs from the
  `BERRRY_APP_GL=0` software sun), Synthwave's sky and sun, Tide Pool's
  water, Lava Lamp's blobs, in the dev app and in the exported Orrery.app.
  `BERRRY_GL_STATS=1`: 56-61 fps, GL thread frame avg 0.7-3.6 ms (Lava
  Lamp 0.7 ms steady; the first 2 s of a page include shader compile, max
  360 ms). Test gotcha: the GL thread ticks on the screen's display link,
  which stops while the display sleeps (and window captures come back
  blank then); run drives under `caffeinate -d -u`.
- **M4a unsigned (2026-12-11).** `scripts/export-mac-app.sh
  'app.claude@full()'` gives `Berrry Agent.app` (`export.json` has
  `"projects": true`, copied into `berrry-app.json`). `hosts/mac/MacAgents.m`:
  the login-shell probe (`$SHELL -l -i -c`, sentinel, `env -0`,
  `command -v claude codex`, 5 s cap, known paths as fallback; about 1 s
  here), whose environment every PTY and `terminal.run` child gets;
  `term_paste` (3 s write budget), `term_control` (a signal to the
  foreground group when the byte cannot get in), `term_execute` (`$SHELL -l
  -i -c '<argv>; exec $SHELL -l'` in the project); the project of the window
  (`--project`, Dock drop, `open -a`, File > Open Folder, recents in
  NSUserDefaults + NSDocumentController), one process per project with a
  `flock` in `Application Support/com.berrry.agent/projects/<slug>.lock`
  (a second launch on the same folder activates the first and exits) and
  per-project data under `projects/<slug>/`; Codex threads from
  `state_5.sqlite` (read only, `immutable=1` without a WAL); login state from
  `claude auth status --json` / `codex login status` (one boolean each).
  JS: `env.agentHost` / `env.projects` (Mac only), the `mac` descriptor in
  `lib/_agents.js` (`~/.claude/projects/<slug>`, `$CODEX_HOME`),
  `agentArgv` (`--append-system-prompt` / `-c developer_instructions=` with
  the box contract; `"inlineWidgets": false` in settings turns it off), and
  in `app.claude` the project header, the projects panel, the missing-CLI
  screen and a not-signed-in line. Verified on this Mac: the browser lists
  this repo's Claude and Codex sessions; New Claude runs the user's own
  `claude --session-id ... --append-system-prompt ...` in a new tab in the
  project, and Claude answers with a berrry box that renders inline; an
  `app.ask` box printed in a shell tab, tapped, writes `yes` into the PTY
  (`read -r R; echo GOT=$R` printed `GOT=yes`); a second launch on an open
  project exits and activates the first. Not done: signing (M4), the Back chevron
  at the root, real drawer icons, a "Set path" field per provider.
- **M4 Developer ID, signed (2026-12-14).** `scripts/release-mac.sh <id|os>`:
  - Covers any `release/apps/<id>.json` (`docs/standalone-apps.md`), e.g.
    Berrry Wine, as well as `os`, the whole OS with its widgets bundled.
  - Signs with Developer ID: hardened runtime, timestamp, empty
    entitlements (no JIT).
  - Checks with `codesign --verify --deep --strict` and `spctl -a -vv`;
    both pass (`accepted, source=Developer ID`).
  - Writes a zip and a DMG under `build/release/`.
  - Notarization and stapling run only when `BERRRY_NOTARY_PROFILE` is set.
    The profile is not set up yet.
  - Still arm64 only (no universal binary).
- **M4/M6 need the owner's accounts** (not done): a Developer ID
  Application certificate in the keychain and `APPLE_TEAM`; notarytool
  credentials (`xcrun notarytool store-credentials`, an app-specific
  password or an App Store Connect API key); for the Store, an App Store
  Connect app record per bundle id, a Mac App Distribution + Mac Installer
  Distribution certificate, a provisioning profile, and the sandboxed
  (`BERRRY_STORE`) runtime flavor.

Two goals:

1. **Berrry on the Mac.** The whole OS (launcher, terminal, agents, ~150 apps)
   runs in a Mac window as a fourth host of the shared engine.
2. **One app, exported.** `app.orrery@full` becomes `Orrery.app`: it opens
   straight into Orrery, with no launcher. You can drop it in `/Applications`
   (Developer ID + notarization) or ship it on the Mac App Store (sandbox).

Each claim below is marked **[verified]** (run or read during this design) or
**[inferred]** (from docs or experience, not checked here). Experiments ran in
the session scratchpad. None of them touched the repo, a device or `~`.

The Web port is being designed at the same time (`docs/web-berrry-os.md`).
Both ports need the same three tools: the app file closure, the icon
renderer and the export manifest. See "Shared with the Web port" at the end.

---

## TL;DR

```
 Berrry.app (whole OS in a window)          export-mac-app.sh <spec> --dev|--devid|--appstore
 +---------------------------+              +---------------------------------------------+
 | hosts/mac  AppKit shell     |              | prebuilt universal player binary            |
 |  +- hosts/ios/Runtime.m     |   same  ->   | + app JS closure + lib + fonts              |
 |     (Foundation only)     |   engine     | + icon.js -> .icns + berrry-app.json        |
 |  +- engine/*.c + QuickJS  |              | -> sign -> notarize | App Store build        |
 | real PTY: git claude codex|              +---------------------------------------------+
 | GL shaders via ANGLE (M5) |                       |
 +---------------------------+                       v
                                   Orrery.app -> /Applications   or   Mac App Store

 Berrry Agent.app (Developer ID only)
   sessions (app.claude@full, no Back) -> terminal (real PTY) -> the user's own claude / codex
   real ~/.claude and CODEX_HOME, project picker, one process per project window

 M0 fix   M1 window  M2 term  M3 Orrery.app  M4 notarize  M4a Agent.app  M5 GL   M6 Store
 1/2 d    2-3 d      2-3 d    2-3 d          1-2 d        3-4 d          3-5 d   2-3 d + review
```


```
Host          native AppKit shell (hosts/mac/) around the existing iOS
              runtime adapter (hosts/ios/Runtime.m). It is Foundation-only and
              already compiles for macOS. No Catalyst, no SwiftUI.
Display       NSView + CGImage of the committed frame (as iOS), Core
              Animation layer presenter, VSYNC cadence, Retina via
              backingScaleFactor, live window resize (berrry_resize exists)
Input         mouse = one finger, trackpad pinch = berrry_pinch,
              scroll = synthesized drag (then a real 'wheel' kind), keys = berrry_key
GL            app shaders (env.layers.gl) via ANGLE (GLES3 on Metal).
              Ship M1-M4 without it: appGl=false, apps draw their fallback
Terminal      real forkpty + /bin/zsh, git, claude, codex (lift from kindle.c)
Export        one prebuilt runtime binary + staged JS closure + icon + plist,
              signed. Seconds per app, no Xcode project per app.
Distribution  --dev (ad-hoc, your Mac) | --devid (notarized) | --appstore
              (sandbox, BERRRY_STORE=1 runtime). Universal arm64+x86_64.
Floor         macOS 14 (NSView.displayLink, the same CADisplayLink API as iOS)
Agent app     Berrry Agent.app (§6): session browser + terminal exported like
              any app, running the user's own claude/codex with their real
              ~/.claude and ~/.codex. Developer ID only.
```

---

## 1. Host approach

### What is already there

```
engine/*.c + QuickJS          portable C, builds for macOS today
hosts/kindle/kindle.c         builds as berrry-js-runner-host on the Mac:
                              headless, RAM raster -> PGM/PNG, forkpty, curl.
                              No window, no AppKit.                  [verified]
hosts/ios/Runtime.m             the iOS host table + JS thread + frame commit +
                              resize + touch/pinch + NSURLSession http +
                              vibe-data bridge. Imports Foundation only.
hosts/ios/Main.m                UIKit shell: UIView, CADisplayLink, touches,
                              UIKeyCommand, app delegate
hosts/ios/LayerPresenter.m      Core Animation presenter for env.layers
hosts/ios/LayerGL.m             env.layers.gl on OpenGL ES 3 (EAGL)
hosts/ios/Command*.m, ios_system  in-process shells and tools (iOS has no fork)
```

Experiments, macOS 15.2 SDK, `clang -fsyntax-only -target arm64-apple-macos13`:

| File | Result on macOS |
| --- | --- |
| `Runtime.m` | compiles once `LayerPresenter.h` stops importing UIKit **[verified]** |
| `ContactsProvider.m`, `NetworkStatus.m` | compile as they are **[verified]** |
| `LayerPresenter.m` | 2 errors: `contentScaleFactor` on the view **[verified]** |
| `PCMPlayer.m`, `AudioCapture.m`, `AudioPlayer.m` | `AVAudioSession` and `UIApplication...Notification` need guards **[verified]** |
| `LocationProvider.m` | `UIApplication` state, `AuthorizedWhenInUse` **[verified]** |
| `CalendarProvider.m` | one `UIColor` call **[verified]** |
| `Main.m`, `KeyboardInput.m`, `NativeServices.m` | UIKit through and through (78 / 137 / 55 `UI*` refs) **[verified]** |

There is also bit rot. `tools/ios/app-sweep.m` and `tools/ios/http-smoke.m`
compile `Runtime.m` for the Mac to sweep apps under the iOS capability set.
Both no longer build. `LayerPresenter.h` (included by `Runtime.m`) pulls in
`<UIKit/UIKit.h>` **[verified]**. Fixing that header (forward-declare the
view, or take a `CALayer`) restores them. It is also step one of the Mac host.

### Options weighed

**Mac Catalyst of the iOS target.** Rejected.
- None of the embedded command frameworks has a Catalyst slice. That covers
  ios_system, fx, codex, rg, gh and lg2. `build/ios-system-products/` holds
  only `Debug-iphoneos` and `Debug-iphonesimulator` **[verified]**. Every one
  would need a third build. On the Mac they are not needed anyway: the real
  `git`, `rg` and `claude` are right there.
- OpenGL ES (EAGL) is not available under Catalyst **[inferred]**, so
  `LayerGL.m` does not build there either. GL needs a new backend whichever
  shell we pick.
- On a Mac you want a real PTY and real subprocesses. Catalyst would keep the
  iOS in-process shell model.
- Catalyst windows, menus and pointer handling feel like a stretched iPad.
  An exported single app should feel like a Mac app.
- What it would buy is `Main.m`/`KeyboardInput.m`/`NativeServices.m` reused
  nearly unchanged. That is about 1,800 lines of shell. The native shell
  below is smaller than that.

**"Designed for iPad" on Apple Silicon.** This is a free baseline, not a plan.
The existing iOS build can be offered on Apple Silicon Macs through App Store
Connect with zero code **[inferred]**. It is App Store/TestFlight only, has no
Intel build, no PTY, and is not an exportable `.app`. Turn it on for the iOS
app if you like. It does not meet either goal.

**SwiftUI shell.** Rejected. The UI is one custom view showing a raster. SwiftUI
would add a Swift toolchain and bridging to an ObjC/C codebase and gain
nothing. AppKit's `NSMenu` covers the menu bar.

**Native AppKit host (recommended).** A thin `hosts/mac/` shell (about 800-1,200
lines of ObjC) around the shared Apple runtime:

```
  +-------------------------- hosts/mac (new, AppKit) ---------------------------+
  | MacMain.m      NSApplication, NSWindow, menu bar, app delegate             |
  | BerrryMacView  NSView: draws the committed frame, mouse/trackpad/keys,     |
  |                displayLink tick, backingScaleFactor, live resize           |
  | MacServices.m  native_handler ops: clipboard, openUrl, share, apps.list,   |
  |                apps.open, battery, documents import/export (NSOpenPanel)   |
  | LayerGLAngle.m env.layers.gl on ANGLE (M5)                                 |
  +----------------------------------------------------------------------------+
  | hosts/ios/Runtime.m        shared as is: JS thread, frame commit, resize,    |
  |                          touch/pinch/keys, http, bridge, services          |
  | hosts/ios/LayerPresenter.m shared after a 2-line fix (CALayer, not UIView)   |
  | hosts/ios/{Contacts,Calendar,Location,PCM,Audio*}  shared with small guards  |
  +----------------------------------------------------------------------------+
  | hosts/pty_posix.c  forkpty term_* hooks, moved out of kindle.c and  |
  |                           shared by Kindle and Mac                         |
  +----------------------------------------------------------------------------+
  | engine/*.c + engine/layers/*  unchanged; no #ifdef                         |
  +----------------------------------------------------------------------------+
```

The platform split inside `Runtime.m` is small: `describe` (capabilities),
the terminal hooks (ios_system pipes vs forkpty), keepalive, and
`set_widget_root` (which hardcodes the launcher as the root). Use
`#if TARGET_OS_OSX` for those few spots. `CLAUDE.md` bans host `#ifdef`s in
`engine/*.c`, and `hosts/ios/` is host code, so this is allowed. Do not rename
`hosts/ios/` to `app/apple/` in the same change. Move it later if the shared
part keeps growing.

### Topics

**Window resizing.** Supported now. `berrry_resize(w, h, scale)` →
`resize_impl` reallocates the raster, rebuilds screen metrics and gesture
thresholds, updates `env.w`/`env.h`, cancels a live touch and repaints
**[verified, read]**. iOS uses it on rotation and split view. On the Mac,
call it from `viewDidEndLiveResize` and also, at most once per display-link
tick, during the live resize, so the content reflows as you drag. Apps are
meant to size from `env.w/env.h` already. Orrery rendered fine at a landscape
1200x800 in the host runner **[verified]**. Set a minimum content size per
app (export manifest, `window.minW/minH`, default 480x600 points).

**Multiple windows.** One engine per process. `Runtime.m` holds a single
`static Runner engine` and `JSContext` **[verified]**. The Mac app has one
window. A second Berrry window means a second process (`open -n`), with its
own state dir if both would write. Exported apps are single-window and quit
when it closes (`applicationShouldTerminateAfterLastWindowClosed: YES`).
Making the engine multi-instance is out of scope.

**Menu bar.** Built in `MacMain.m`, no JS API at first:

```
 Orrery   About, Settings… (OS app only), Hide, Quit ⌘Q
 File     Close Window ⌘W
 Edit     Copy ⌘C / Paste ⌘V / Select All -> keys into the focused field
 View     Actual Size ⌘0, Zoom In ⌘+, Zoom Out ⌘-   (ui scale: berrry_resize
          with scale_override; same pixels, bigger UI)
          Enter Full Screen
 Go       Back ⌘[  (also Esc, as on every host), Home ⇧⌘H (OS app only)
 Develop  Reload JS ⌘R, Show Data Folder  (DIY builds only)
 Window   Minimize, Zoom
```

A widget-defined menu (`env.menu`) can come later if an exported app needs
one. Most do not.

**Mouse and keyboard.** All raw capture. Gesture policy stays in
`lib/_runtime.js`.

| Mac event | Goes to | Notes |
| --- | --- | --- |
| left down/drag/up | `berrry_touch(0/1/2)` one finger | as iOS |
| right click / ctrl-click | hold at that point | small kernel entry (synthesized hold) |
| trackpad pinch (`magnifyWithEvent:`) | `berrry_pinch(phase, scale, x, y)` | exists in `Runtime.h`; Map is the reference app |
| two-finger scroll, wheel | **step 1:** kernel synthesizes a drag (DOWN at pointer, MOVE by accumulated delta, UP at gesture end / 150 ms idle). Every list, pager and map scrolls with zero app changes. **step 2:** a real `wheel` event kind `{dx, dy, x, y, precise}` that `pageListInput`/`scrollListInput` and Map read directly (ctrl+wheel = zoom). | `wheel` is new; the kernel has no wheel or hover kind today **[verified]** |
| keyDown | `berrry_key(name, text)` | names as `KeyboardInput.m` sends; Esc = Back |
| ⌘ shortcuts | menu first, never into JS | |
| hover | `NSCursor.pointingHandCursor` over a hit zone (`berrry_zone`) | a cheap touch that makes it feel native |

The `gestures` hook sets mouse thresholds: `tapSlop`/`dragStart` about 4 px ×
scale, not iOS's 24 (a mouse does not wobble). Capabilities: `touch: true`
(the kernel's pointer model) and `hardwareKeyboard: true`. The keyboard
inset is 0 and `keyboard_request` is a no-op, so the overlay keyboard is
never drawn and `drawTextField` gets real keys.

**Retina.** The raster is in device pixels: points × `backingScaleFactor`,
which becomes `scale_override`/`ui_scale`, exactly as iOS does with
`contentScaleFactor`. `viewDidChangeBackingProperties` (the window moved to
another display) calls `berrry_resize`. Draw with nearest-neighbour
interpolation, like `Main.m`'s `drawRect`.

**Cadence.** `LAYER_CADENCE_VSYNC`, like iOS. Tick from
`-[NSView displayLinkWithTarget:selector:]` (macOS 14+). It is the same
`CADisplayLink` class as iOS, so `Main.m`'s tick logic (30 fps at rest, full
rate while layers animate or a finger is down) ports line for line. That is
the reason for the macOS 14 floor. `CVDisplayLink` would allow 13 but needs a
thread hop. The paper palette (`ctx.setPaper`) is on by default for LCD
hosts. Keep it.

**GL app layers (`env.layers.gl`).** The executor
(`engine/layers/gles/layer_app_gl.c`) speaks OpenGL ES 3, and app shaders
are GLSL ES 1.00 (`precision highp float`, `varying`, `gl_FragColor`)
**[verified in orrery, synthwave]**.

| Backend | Verdict |
| --- | --- |
| CGL desktop GL 4.1 core | deprecated; rejects `varying`/`gl_FragColor`. Shaders would need rewriting per host. `gl_worker_cgl.c` exists for the wine GPU tests only. No. |
| Metal port of the executor | right in the long run, but it means a second shader language. No. |
| **ANGLE (GLES3 over Metal)** | **Yes.** Same API and the same shader dialect as Android, iOS and WebGL (the Web port gets this for free from the browser). `layer_gles.h` already picks headers with `__has_include`, so add an `<GLES3/gl3.h>` path. `LayerGLAngle.m` mirrors `LayerGL.m`: EGL context on its own `berrry.gl` thread, one IOSurface per GL surface bound as an EGL pbuffer (`EGL_ANGLE_iosurface_client_buffer`), handed to the CA presenter as layer contents. No pixel crosses the CPU, as on iOS. [inferred: API details] |

ANGLE ships as `libEGL.dylib` + `libGLESv2.dylib` in `Contents/Frameworks`.
That is roughly 10-20 MB universal **[inferred]**. Build it once (or take a
pinned prebuilt) and record it in `NOTICE.md`. The exporter adds it only when
the closure uses `env.layers.gl`. Until M5, `appGl` is false and both demo
apps draw their non-GL fallback. Orrery checks `hostSupports(env, 'appGl')`
and Synthwave's `glLive()` does too **[verified]**.

**Wine.** `BERRRY_WINE=1 bash scripts/build-mac.sh` links the wasm2c guest
(AOT C, no JIT) into Berrry.app: `tools/wine/build-wine-mac.sh` builds
`build/wine/mac-arm64[-angle]/libberrry_wine.a` (guard pages, not bounds
checks: the Mac has no competing SIGSEGV handler), force-loaded so its
`berrry_wine_install` replaces Runtime.m's weak no-op. Guest threads are
`wine_threads.c` pthreads; sound goes through `hosts/mac/MacPCM.m` (the iOS
native PCM sink without AVAudioSession, an AVAudioSourceNode on an
AVAudioEngine; `BERRRY_MUTE=1` keeps it closed; `BERRRY_PCM_CAPTURE=<path>`
runs it at mixer volume 0 and writes, at exit, `<path>.wav` (what CoreAudio
pulled) and `<path>.json` (frames, underruns, peak, RMS): DX-Ball 34 s and
StarCraft 48 s through the briefing, 0 underrun frames); Glide/OpenGL/D3D programs
draw through the GPU stream on ANGLE's worker (the app's own EGL context).
Without a GL context (`BERRRY_APP_GL=0`, or no ANGLE) the CPU executor
`gps_soft` runs the same stream, now the default wherever GL is missing
(`gps_service.c`). The Windows tile opens the wine desktop; Back quits the
running program.

The keyboard and mouse reach a program whole through `env.desktopInput()`
(capability `desktopInput`, the Mac only, `Runtime.m`): BerrryMacView queues
key down/up with auto-repeat and DOM `code`, modifier keys alone, pointer
moves with no button, and right/middle buttons, which the tap model
(`berrry_key`, `berrry_touch`) cannot say. Nothing is queued unless a widget
drained within the last second. `wine@full` drains it each render
(`deskPump`): keys become WM_KEYDOWN/UP/CHAR (Escape goes to the program;
the Back button still quits), hover becomes WM_MOUSEMOVE, the right button
WM_RBUTTON*. A program that hides the Windows pointer (ShowCursor(FALSE),
SetCursor(NULL), or the catalog's `hideCursor`) gets no Mac pointer over its
picture either: `deskCursor` calls `env.hideCursorIn(x, y, w, h)` each frame,
an AppKit cursor rect that goes away when the widget stops. The left button keeps the touch path (drags, Mouse.js).
Verified with the driver: SkiFree held Down accelerates, F3 pauses, the
mouse steers; Solitaire card drags to the foundations; Notepad types; DONUT,
BOIDS and FLIP3DTL animate (ANGLE, and FLIP3DTL on `gps_soft`); DX-Ball's
paddle follows hover; StarCraft Demo boots to the mission briefing.

A program holding a display mode larger than the guest screen it booted
with (Blobby Volley's 800x600 on a portrait window's 640x772) is shown
whole: while the mode is held, `_wine.js` `screenExtent()` is the larger
of the two, so its window is not clamped to the boot screen. Verified at
600x800, 1000x640, 700x700, after a live resize and in macOS full screen
(driver `fullscreen`), letterboxed and centred; clicks land on the menu
items ("English Please", "Start Game"). Minesweeper is in colour again
(the profile-read fix, docs/berrry-wine.md item 8).

Bigger games (2026-12-13, M1, 1000x750, `stats=1` fps = changed guest
frames/s): Diablo menu -> Single Player -> class select (20-24 fps);
Quake II menu -> Escape -> console (22-27); Half-Life intro -> New game
difficulty menu (22-24); Heroes II menu -> New Game panel (7-8, a mostly
still menu); SimCity 2000 splash -> city, arrows scroll (21-24 splash,
5-10 in the city); Solitaire, FreeCell, SkiFree in colour. Open: NFS II
SE races (clock runs) but a held Up never moves the car, and fps falls
from ~25 to ~5 about 30 s in.

---

## 2. Capabilities on the Mac

`describe` sets `mac: true` (new identity key, like `ios`/`kindle`) and
`env.system.platform = "mac"`. Store = the `BERRRY_STORE=1` build.

| Key | DIY | Store | Backing / new code |
| --- | --- | --- | --- |
| fsRead fsWrite timers childRender routeStack | ✓ | ✓ | engine |
| framebuffer layers | ✓ | ✓ | NSView + CA presenter |
| appGl | M5 | M5 | ANGLE |
| eink opengl | ✗ | ✗ | |
| touch hardwareKeyboard | ✓ | ✓ | mouse/trackpad, NSEvent |
| overlayKeyboard haptics | ✗ | ✗ | (Force Touch haptics: not worth it) |
| network | ✓ | ✓ | NSURLSession in `Runtime.m` (shared) |
| networkStatus | ✓ | ✓ | `NetworkStatus.m` (compiles as is) |
| webview browser | M7 | M7 | WKWebView child NSView, port the `web.*` ops |
| maps | ✓ | ✓ | tile app over http, as iOS |
| telephony sms emailAccount wifiControl bluetoothControl | ✗ | ✗ | |
| callHandoff messageHandoff | ✓ | ✓ | `tel:` / `sms:` via NSWorkspace (FaceTime/Messages, Continuity) |
| audio | ✓ | ✓ | `PCMPlayer.m` / `AudioPlayer.m` with AVAudioSession guarded out |
| audioCapture | ✓ | ✓ | `AudioCapture.m`, mic entitlement |
| camera | M7 | M7 | AVCapture exists; `CameraController.m` is UIKit-heavy |
| gps | ✓ | ✓ | CoreLocation (Wi-Fi fixes), `LocationProvider.m` guarded |
| contactsProvider calendarProvider | ✓ | ✓ | `ContactsProvider.m` as is, `CalendarProvider.m` one-line fix |
| flashlight bluetoothAudio | ✗ | ✗ | |
| **pty terminal** | **✓** | ✗ | **new on Mac:** forkpty + login shell (`$SHELL -l`). Real `git`, `make`, `claude`, `codex`, `node`. Lifted from `kindle.c` |
| localCommands | ✗ | ✗ | an iOS-only idea; the Mac has real commands |
| share openUrl appLaunch deepLink | ✓ | ✓ | NSSharingServicePicker, NSWorkspace, `berrry://` (OS app only) |
| appList | ✓ | ✗ | enumerate `/Applications` + icons (NSWorkspace). This is the first non-Android host that can list apps. Store: no reason to ship it |
| bgAgent bgDownload bgTimer | ✓ | ✓ | Mac apps keep running in the background; keepalive just holds an `NSProcessInfo` activity |
| androidJni contentProvider localContentDb | ✗ | ✗ | |

New native code, in order of value: forkpty terminal (DIY), AppKit shell and
input, `MacServices.m`, the guards in the shared providers, ANGLE GL, and
later WKWebView and camera.

The DIY OS app has a better dev loop than any device. In the Develop menu,
point the widget root at the repo checkout
(`os`). `Runtime.m` already polls the tree for
hot reload (1 s mtime stamp) **[verified, read]**, so editing in your editor
redraws the window. The terminal runs your real shell in the repo. The
vibe-data bridge (`engine/bridge_net.c`) works over localhost.

---

## 3. Single-app export

### One runtime binary, many apps

The exporter does not compile anything per app. It copies one prebuilt
universal runtime ("BerrryPlayer") and stages files next to it:

```
Orrery.app/Contents/
  Info.plist                 CFBundleIdentifier com.berrry.app.orrery,
                             CFBundleName Orrery, CFBundleExecutable Orrery,
                             CFBundleShortVersionString, CFBundleVersion,
                             LSMinimumSystemVersion 14.0,
                             LSApplicationCategoryType, CFBundleIconFile/Name,
                             NS*UsageDescription only for caps the app uses
  MacOS/Orrery               the BerrryPlayer runtime (universal), renamed
  Frameworks/                libEGL/libGLESv2 (only if the closure uses env.layers.gl)
  Resources/
    berrry-app.json          {root:"app.orrery@full()", standalone:true,
                              name, window:{w,h,minW,minH}, caps:{...}}
    AppIcon.icns, Assets.car
    fonts/                   Inter-Regular/Bold, NotoSansSymbols(2), NotoEmoji,
                             fallback.conf; Hack only if mono is used; CJK opt-in
    widgets/
      lib/_stdlib.js  lib/_runtime.js         always
      lib/_tone.js                           closure (synthwave)
      apps/time/orrery@full/index.js icon.js all files in the app dir
  embedded.provisionprofile  (App Store only)
  _CodeSignature/
```

At startup the runtime reads `Resources/berrry-app.json`. If it is missing,
the runtime is the full OS: launcher root, the whole widget tree, services,
terminal. If it is present, the runtime is that one app. The DIY and Store
flavors are two builds of the same runtime (`BERRRY_STORE` reused, see §4).
So there are two binaries in total, built once per release and reused for
every app.

Sizes: the arm64 host runner (engine + QuickJS + HarfBuzz) is 1.8 MB
**[verified]**, so about 4 MB universal. The default fonts are about 4.4 MB.
The JS is about 0.3 MB (`_stdlib.js` 198 KB, `_runtime.js` 28 KB, the app).
**Orrery.app is about 9 MB without GL and 25-30 MB with ANGLE**
[inferred]. CJK (16.4 MB **[verified]**) is opt-in through the manifest.

### Launch straight into the app

- `berrry_start` gets the root spec as a parameter. Today `set_widget_root`
  hardcodes the launcher **[verified]**. The host runner already opens any
  widget as root: `app.orrery@full` rendered with no launcher **[verified]**.
- No services. `services_start` loads whatever is under `services/`
  **[verified, read]**, so the exporter simply does not copy that directory.
  No updater, no claude_bridge, no jobs, unless the manifest asks for
  `alarms`.
- **Back at the root.** The kernel already ignores Back at the root. But
  `drawHeader` always draws the Back chevron **[verified: Orrery at root
  shows "Back"]**. Proposal: `env.system.standalone = true` plus a nav depth
  readable from JS (the kernel knows it in `navNext(depth)`, and C stores the
  stack). Then `drawHeader` and the `layout()` header drop the chevron when
  `standalone && depth === 1`. This is a small engine + stdlib change. The
  Web port needs the same thing.
- No deep links and no URL scheme for exported apps (avoids clashes between
  exports). `berrry://` belongs to the OS app.
- `env.navigate` to a spec outside the closure is refused and logged. The
  exporter warns about any navigate/render literal it could not include.

### State and data

`NSFileManager URLForDirectory:NSApplicationSupportDirectory` +
`/<bundle id>/{state,data}`. The same call gives
`~/Library/Application Support/com.berrry.app.orrery/` for Developer ID and
`~/Library/Containers/com.berrry.app.orrery/Data/Library/Application Support/…`
under the sandbox, with no code difference. `data_root_for_writes = 1` (as
iOS): the bundle is read-only and signed. Each export has its own bundle id,
so exports never share state with each other or with the OS app.

Bundle id: `com.berrry.app.<name>` by default (`--bundle-id` overrides).
Name: the launcher label (`{spec:'app.orrery@full()', label:'Orrery'}` in
`home_launcher`) or `--name`. Version: manifest or `--version`, build number
from `git rev-list --count HEAD` (as `build-ios.sh`).

### The app file closure (shared with Web)

`tools/export/app-closure.mjs <spec>` → JSON `{root, files[], fonts[],
uses:{http, gl, mic, location, …}, warnings[]}`.

1. **Resolve the spec in C, not in a second reimplementation.** Add
   `--resolve-spec <spec>` to the host runner, so `engine/modules.c` (fixup
   table, `__params`, `_` names) stays the only resolver.
   `render-app-host.sh` has a shell copy of it that is already approximate.
2. **Seed:** `lib/_stdlib.js`, `lib/_runtime.js` (neither calls `require`
   **[verified]**), and every file in the app's directory (`index.js`,
   `icon.js`, `_*.js`, `link-params`, assets).
3. **Static scan, recursive:** `require('x')` literals, resolved by the
   engine's rules (relative to the file; bare → `lib/x.js`, then
   `providers/x/index.js`). For a conditional
   `require(c ? '_docx' : '_doc')`, take every string literal inside the
   parens. There are 5 non-literal require sites in the whole tree, 4 of them
   this shape **[verified]**. Spec literals in `env.render` / `env.navigate`
   / `renderIcon` / `ui.widget` (`'x.y@size…'`) are added as widgets, with a
   warning for navigates to other apps.
4. **Dynamic check:** render the staged copy (not the repo) with the host
   runner for a few frames. The engine logs `required X -> path` for every
   module load **[verified: synthwave → `lib/_tone.js`,
   `./_music.js`]** and `require missing:` for misses. Any miss, or any path
   outside the staged tree, fails the export.
5. **Escape hatch:** `export.json` next to `index.js` with `include[]`,
   `fonts[]`, `data[]` (seed files under `data/`), `window`, `name`,
   `bundleId`, `category`, `services[]`. Most apps need none.
6. **Capability use** is read from the closure (`env.http(`,
   `env.layers.gl`, `require('_mic')`, `require('location')` …) and from the
   launcher's `requires` entry. It drives entitlements, usage strings and
   whether ANGLE is bundled. Export fails if the app `requires` a
   capability the chosen flavor lacks.

### Icon (shared with Web)

`icon.js` renders through the real engine. A 6-line scratch widget that calls
`env.renderIcon('app.orrery@full()', {x:0,y:0,w:env.w,h:env.h})` under
`berrry-js-runner-host --color --w 512 --h 512 --out-png` produced the
Synthwave and Orrery icons cleanly **[verified]**. Note: the spec needs the
`()`. A bare `app.orrery@full` falls back to the lettered tile **[verified]**.

`tools/export/render-icon.sh <spec> <px> <out.png>` (shared). Then for the
Mac: render at 1024 → put it on the macOS icon grid (an 824 px white
rounded-rect body, ~185 px radius, centred, transparent margin; black line
art on white matches the system look) → `sips -z` the 16…1024 sizes →
`iconutil -c icns`. Also compile `Assets.car` with `xcrun actool`, since App
Store validation prefers the asset-catalog icon [inferred].

### The CLI

```
scripts/export-mac-app.sh <spec> [--dev | --devid | --appstore]
        [--name N] [--bundle-id ID] [--version V] [--out DIR] [--dmg]

  --dev       ad-hoc sign (codesign -s -), for your own /Applications.  default
  --devid     DIY runtime, hardened runtime, Developer ID, notarize, staple, .dmg/.zip
  --appstore  Store runtime, sandbox entitlements, provisioning profile,
              productbuild .pkg, ready to upload

steps: build or reuse BerrryPlayer (DIY|Store) -> app-closure.mjs ->
       stage Resources/widgets + fonts -> render-icon.sh -> .icns/Assets.car ->
       Info.plist + entitlements from the closure's uses -> sign -> (notarize|pkg)
```

---

## 4. Signing and distribution

### Developer ID ("put it in your Applications folder", or give it to a friend)

```
codesign --force --timestamp --options runtime --sign "Developer ID Application: … ($APPLE_TEAM)" \
         Contents/Frameworks/*.dylib
codesign --force --timestamp --options runtime --entitlements devid.entitlements \
         --sign "Developer ID Application: … ($APPLE_TEAM)" Orrery.app
ditto -c -k --keepParent Orrery.app Orrery.zip
xcrun notarytool submit Orrery.zip --keychain-profile berrry-notary --wait
xcrun stapler staple Orrery.app      # then ship a .dmg (hdiutil) or re-zip
```

- Hardened runtime. **No JIT entitlement:** QuickJS is an interpreter, and
  ANGLE on Metal and wasm2c generate no code at runtime. Add only the
  resource entitlements the app uses (`device.audio-input`, `device.camera`,
  `personal-information.location/addressbook/calendars`), each with its
  usage string.
- `--dev` needs no Apple account: an ad-hoc signature runs on your own Apple
  Silicon Mac, and locally built files are not quarantined [inferred].
- One-time setup, outside this repo: a Developer ID Application cert and
  `notarytool store-credentials`. I did not check whether a Developer ID
  certificate exists on this Mac, since that would mean reading the keychain
  under `~`. The team id is `$APPLE_TEAM` (tools/devices.env), the same one `hosts/ios/project.yml` signs with.
- The full DIY OS app ships this way too. Real shell and agents rule out the
  App Store for it.

### Mac App Store (one exported app)

Built from the **Store runtime**, `BERRRY_STORE=1`, the same flag
`build-ios.sh` uses. It compiles out:

| Compiled out | Why (App Review guideline) [inferred] |
| --- | --- |
| hot reload from a checkout, Develop menu | 2.5.2: no code that changes features after review |
| `services/updater`, any JS/wasm download | 2.5.2, 2.4.5(iv)/(vii): no downloading code; updates only through the store |
| PTY / terminal / agents | sandboxed shells cannot reach the user's tools; review risk under 2.5.2 |
| vibe-data bridge listener | would need `network.server`; a debug feature |
| appList | not needed; avoids enumerating other apps |

Running JS that ships inside the signed bundle is fine. It is the same as any
app with bundled JS and an interpreter.

Entitlements: `com.apple.security.app-sandbox` always. Add
`network.client` if the closure uses `env.http`, `device.audio-input` /
`device.camera` / `personal-information.*` per use, and
`files.user-selected.read-write` if it imports or exports documents. Add a
`PrivacyInfo.xcprivacy` declaring the required-reason APIs the engine
touches: file timestamps (`env.fs.stat` mtime) and system boot time (the
monotonic clock) [inferred: exact reason codes to confirm].

```
codesign … --entitlements store.entitlements --sign "Apple Distribution: … ($APPLE_TEAM)" Orrery.app
  (embedded.provisionprofile for com.berrry.app.orrery copied in first)
productbuild --component Orrery.app /Applications \
  --sign "3rd Party Mac Developer Installer: … ($APPLE_TEAM)" Orrery.pkg
xcrun altool --upload-app -t macos -f Orrery.pkg …   # or Transporter
```

Per app, once and by hand: register the App ID and create the app record in
App Store Connect, with screenshots and a privacy label. The App Store
Connect API can register bundle ids, but app records are, as far as I know,
created in the web UI [inferred].

**A review risk to plan around:** 4.2 (minimum functionality) and 4.3
(spam). Twenty thin exports from one template invite rejection. Publish a
few substantial apps (Orrery qualifies with its time travel and planet
details), not every shader toy. Mac-specific checks reviewers apply: a real
menu bar with About/Quit, a resizable window that works at its minimum
size, Quit actually quits.

### Universal binary

Everything is plain C/ObjC: engine, QuickJS, HarfBuzz amalgamation, TinySoundFont.
Build with `ARCHS="arm64 x86_64"` and `lipo -info` checks it. ANGLE needs both
slices. No command frameworks are needed on the Mac, which removes the hard
part of iOS's build. `x86_64` is tested under Rosetta (`arch -x86_64`) on
this Mac [inferred].

---

## 5. Effort ladder

Each step ends in something you can check. Sizes assume someone who knows
this codebase.

```
M0  Unbreak the Apple runtime on the Mac                          ~0.5 day
    LayerPresenter.h: no UIKit (CALayer/forward decl). The other UIKit-ish
    headers get guards. tools/ios/app-sweep.sh and test-http.mjs build again.
    Proves: Runtime.m is Apple-portable; the iOS app sweep runs on the Mac again.

M1  Berrry in a Mac window                                          2-3 days
    hosts/mac/project.yml (xcodegen, macOS 14), MacMain.m, BerrryMacView:
    CGImage draw, displayLink tick, mouse -> touch, keys, resize, Retina,
    menu bar skeleton. Layers composite in software (no presenter).
    describe: mac identity + honest caps. Widgets from Resources or a checkout.
    Proves: launcher, apps, resize, typing, Back, state across relaunch.

M2  A Mac-class host                                                2-3 days
    CA layer presenter on NSView, VSYNC slides; pinch; scroll -> synthesized
    drag; pty_posix.c shared with Kindle -> terminal with real zsh/git/claude;
    MacServices (clipboard, openUrl, share, apps.list/open, battery, panels);
    Develop menu: widget root = repo checkout, Reload.
    Proves: daily-driver dev loop; agents/terminal at full speed.

M3  orrery.app on this Mac                                          2-3 days
    BerrryPlayer reads berrry-app.json; root spec param; standalone + nav
    depth -> no Back chevron at root; tools/export/{app-closure.mjs,
    render-icon.sh} (shared with Web); host runner --resolve-spec;
    scripts/export-mac-app.sh --dev; per-app Application Support dir.
    Proves: drag Orrery.app to /Applications, it opens into Orrery, keeps state.

M4  Shareable: Developer ID + universal                             1-2 days (+ Apple's queue)
    ARCHS arm64 x86_64, hardened runtime, entitlements from the closure,
    notarytool + staple, .dmg.
    Proves: Orrery.app opens on another Mac (Intel too) with no Gatekeeper warning.

M4a Berrry Agent.app (§6)                                           3-4 days
    Needs M2 (pty) + M3 (export) + M4 (Developer ID). Login-shell env probe,
    term_execute on the Mac, _agents.js mac descriptor, project picker +
    one-process-per-project windows, export.json nav/inline lists,
    --append-system-prompt for berrry boxes, missing-CLI screen.
    Proves: double-click Berrry Agent, pick a folder, resume a Claude or Codex
    session, answer an inline app.ask box.

M5  GL app layers via ANGLE                                         3-5 days
    Build/pin ANGLE (NOTICE.md), layer_gles.h path, LayerGLAngle.m (EGL thread,
    IOSurface pbuffers -> CA contents), app_gl_ready/kick/read, exporter bundles
    ANGLE only when env.layers.gl is used.
    Proves: Orrery's shader sun, the Synthwave sky; Tide Pool, Lava Lamp, ...

M6  Orrery on the Mac App Store                                     2-3 days (+ review)
    Store runtime (BERRRY_STORE), sandbox entitlements, PrivacyInfo,
    provisioning profile, productbuild, upload; App Store Connect record.
    Proves: the end-to-end store path; reusable for the next app.

M7  Parity (as needed)                                              open-ended
    WKWebView browser, camera, wheel event kind in the kernel + stdlib lists,
    right-click hold, hover cursor, env.menu, the full OS app as a notarized DIY build.
```

M0-M3 (about 7-10 days) give both goals in their dev form. M4 makes them
shareable. M4a (the Agent app) comes right after M4 and needs no GL. M5 and
M6 are independent of each other. If Orrery is the first store app, do M5
first: without the shader it shows its plain fallback sun.

---

## 6. Berrry Agent.app: Claude Code and Codex as a Mac app

The user's ask: "just running a coding agent as another Mac app". So:
`Berrry Agent.app` is exported with the same player and the same exporter as
Orrery (§3). It uses the DIY runtime, because it needs the PTY. It opens on
the agent session browser for one project folder. Tapping a session (or
"+ New") hands off to the terminal, which runs the user's own `claude` or
`codex` in a real PTY. Inline and modal berrry boxes work inside it.

```
 Berrry Agent  (one window = one project = one process)
 +-------------------------------------------------------------+
 | minimal-phone  ~/Documents/projects/phone/minimal-phone   v |  <- project picker
 |  [ Claude ]  [ Codex ]                        [ + New ]     |
 |  ---------------------------------------------------------- |
 |  Fix gesture double page        2h ago   Claude   * live    |  <- real ~/.claude
 |  Mac host design                1d ago   Codex              |     and ~/.codex
 |  ...                                                        |
 +-------------------------------------------------------------+
        | tap / + New  -> .agent-handoff.json
        v
 app.terminal@full  tabs: [Claude: Fix gesture...] [Codex: Mac host] [zsh]
        | inline box  -> app.ask@full / app.pick@full rendered over rows
        | modal box   -> app.modal_host@full (nav push)
```

### Closure, root and nav targets

- **Root:** `app.claude@full()` (the session browser; the spec stays
  `app.claude` for compatibility, as `CLAUDE.md` describes). It is
  `standalone`, so it has no Back chevron. Terminal, modal host and the
  pickers are pushed above it as usual, and Back returns to the browser.
- **Nav targets are listed, not guessed.** The static scan finds
  `env.navigate('app.terminal@full()')` in the browser and
  `env.navigate('app.modal_host@full()', ...)` in the terminal **[verified]**.
  The inline widget scanner, however, renders whatever spec the agent prints
  (`_inline_widgets.js` → `env.render(spec, {embedded:true})` **[verified]**),
  so no scan can find those. `export.json` gets two lists:

  ```json
  { "root": "app.claude@full()",
    "name": "Berrry Agent", "bundleId": "com.berrry.agent",
    "nav":    ["app.terminal@full()", "app.modal_host@full()"],
    "inline": ["app.ask@full", "app.pick@full", "app.citypick@full"],
    "exclude": ["providers/contacts", "lib/_android.js"],
    "runtime": "diy", "fonts": ["mono", "symbols", "cjk-subset"] }
  ```

  `nav` and `inline` are added to the closure with their own dependencies.
  At runtime, a navigate to a spec outside `root ∪ nav ∪ inline` is refused
  and logged. An inline box naming an unknown spec shows the box's labelled
  text (the documented fallback when "the spec is bad"; I have not checked
  that path). `exclude` removes the browser's search-the-phone extras:
  `_search.js` pulls in `contacts` and `_android.js` **[verified]**.
  Otherwise the closure would wrongly ask for Contacts access. The
  browser's "search apps" result would navigate outside the closure, so it
  is hidden when `standalone` (a small JS change).
- The closure also shows why resolution must stay in C: the terminal does
  `require('./_intents.js')` and `require('./_jobs.js')`, and neither file is
  in its directory. They live in `lib/` **[verified]**. A naive relative
  resolver would miss them.
- Estimated closure: `_stdlib`, `_runtime`, `_agents`, `_codex_titles`,
  `_intents`, `_jobs`, the five app dirs. That is about 0.4 MB of JS. Fonts:
  Hack (mono), Symbols2 (Claude's TUI glyphs) and the small CJK subset for
  U+23BF that the terminal relies on, not the 16 MB CJK font.

### Which CLI: the user's own

Claude Code is not redistributable (`NOTICE.md`: "Anthropic commercial terms
— not open source, not redistributable" **[verified]**). The app never
bundles it. Codex is Apache-2.0 and could be bundled, but use the installed
one too: the user's version and auth, updates by their package manager,
one rule for both.

**Finding them.** A GUI app launched from Finder gets launchd's minimal
`PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`), not the shell's [inferred, well
known]. Resolve in this order and cache the result per launch:

1. **Settings field** per provider (absolute path). If it is set, it wins.
2. **Login-shell environment probe**, once at startup and on Settings →
   "Re-detect". Run `$SHELL -l -i -c` with a script that prints a sentinel,
   then `env -0`, then `command -v claude codex`. Use a 5 s timeout and parse
   only after the sentinel, because `.zshrc` banners and prompts print junk
   (VS Code resolves the shell env the same way). The captured
   environment (`PATH`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, proxies,
   `ANTHROPIC_*`/`OPENAI_*` the user set) becomes the env of every PTY. The
   shell is `getpwuid(getuid())->pw_shell`, not `$SHELL` (unset for GUI apps).
3. **Known paths** if the probe fails: `~/.local/bin/claude` (native
   installer), `~/.claude/local/claude`, `/opt/homebrew/bin/{claude,codex}`,
   `/usr/local/bin/{claude,codex}`, npm global bins (`~/.npm-global/bin`,
   the probed `npm prefix -g`). These are inferred: confirm against the
   current installers.

**Missing CLI.** The provider tab stays visible with a short empty state
(`drawEmptyState`):

```
  Claude Code is not installed
  Berrry Agent runs the claude command you install yourself.
  [ Copy install command ]     curl -fsSL https://claude.ai/install.sh | bash
  [ Open install page ]        https://docs.claude.com/claude-code
  [ I installed it: re-detect ]   [ Set path… ]
```

Codex gets the same screen (`brew install codex` / `npm i -g @openai/codex`).
Check the commands against the current docs when building. One more button
can type the install command into a terminal tab. Ask first, never run it
silently.

### Config and home: the real ones

On the Mac it is the user's own login, so use the user's own files:
`env.system.homeDirectory` = the real `NSHomeDirectory()` (Developer ID, no
sandbox). `_agents.js` gets a `mac` descriptor:

```
claude  sessionsDir = $CLAUDE_CONFIG_DIR || ~/.claude  + /projects/<slug(cwd)>
        slug = cwd with every non-alphanumeric char -> '-'
        (/Users/me/src/minimal-phone ->
         -Users-me-src-minimal-phone, which matches the
         dir Claude Code itself uses here)
        cwd = the window's project
codex   sessionsDir = ($CODEX_HOME || ~/.codex) + /sessions  (y/m/d walk, as now),
        filtered to this project by the rollout's session_meta cwd;
        state_5.sqlite threads for listing when present (CLAUDE.md plan)
```

The env vars come from the login-shell probe, so a user who moved
`CODEX_HOME` is followed. `platformOf()` must learn `'mac'` (today anything
unknown falls to Android paths **[verified]**).

Rules, to never log anyone out or fork their config:
- Never set `HOME`, `CLAUDE_CONFIG_DIR` or `CODEX_HOME` to an app-private
  dir. This differs from iOS (sandbox HOME) and Android (app-private codex
  home). On the Mac those would mean a second login and a split history.
- The app only reads session files. It never writes into `~/.claude` or
  `~/.codex`, and never runs `login`/`logout` itself (a login button types
  `claude` / `codex login` into a tab for the user to drive).
- Credentials stay where the CLIs put them: Claude Code in the macOS
  Keychain, Codex in `~/.codex/auth.json` [inferred]. The child binary reads
  them itself, so the keychain ACL sees the same binary as in Terminal.app.
- App state (recent projects, tab layout) goes in Berrry Agent's own
  Application Support dir (§3), never in the agents' dirs.

### Running a session

Today the terminal types `claude --resume <id>` into a shell after a settle
delay (`RESUME_SETTLE_MS`) **[verified]**. With a user's slow `.zshrc`
(oh-my-zsh, nvm) that races. On the Mac, implement the `term_execute` hook
(`env.termExecute`, which the terminal already prefers when present,
**[verified]** for fx). It runs:

```
forkpty -> chdir(project) -> execve(login shell, ["-l","-i","-c",
           "<resolved claude> --resume <id> [prompt]; exec <shell> -l -i"], probed env)
```

The agent starts with the user's rc applied, there is no typing race, and
when it exits the tab drops to a normal shell in the project.
`TERM=xterm-256color` and `COLORTERM=truecolor` are set; `term_resize` →
`TIOCSWINSZ` exists. The handoff file (`.agent-handoff.json`) and the
provider-scoped `sessionTabs` keys (`provider:id`) are unchanged. New Codex
sessions use the proven `codex exec --json` → `thread.started` flow from
`CLAUDE.md`.

The terminal also needs a small platform branch. On a host that reports a
native shell (`env.system.shell`, set by the Mac), skip the Android
bootstrap/`setupMode` and the `VIBE_PREFIX` bash paths **[verified: today it
checks `/data/data/com.vibe.os/files/usr/bin/bash`]**.

### Projects, tabs and windows

- **Project picker** in the browser header. It lists recent projects (app
  state, plus `NSDocumentController` recents so the Dock menu and
  File → Open Recent agree) and "Open Folder…" (⌘O). That calls a new
  `MacServices` op (`files.pickFolder` → `NSOpenPanel`,
  `canChooseDirectories`) through a small lib (`lib/_files.js`
  `pickFolder(env, cb)`), never `env.native` from the app. A folder dropped
  on the Dock icon, or `open -a "Berrry Agent" ~/code/x`, opens that project
  (`application:openURLs:`).
- **Sessions are tabs, projects are windows.** One process holds many PTYs
  without trouble: the terminal already has tabs and `sessionTabs`. The
  one-engine-per-process limit only bites for windows. So:
  - several sessions in one project = terminal tabs in one window;
  - another project = another window = another process
    (`open -n -a "Berrry Agent" --args --project <path>`), each with its own
    state subdir `state/projects/<slug>/`, so two processes never write the
    same `env.state` file.
  - Opening a project that is already open activates the existing process
    instead. The project lock is a `flock` on
    `Application Support/.../projects/<slug>.lock`, holding the pid.
- Every window sees every session, because the list reads the real dirs.
  "live" marks come from the per-process agent-track status files the
  terminal already writes (`agent-track/terminal-runner.json`), made
  per-project.

### Inline widgets (berrry boxes)

They work unchanged: the scanner reads the terminal's own screen buffer, renders the
spec embedded over the reserved rows, and replies with
`env.termWrite(answer + '\r', tab)` into that PTY. Modal boxes push
`app.modal_host@full()`. The pieces they need:

| Need | Mac status |
| --- | --- |
| scanner + render (`_inline_widgets.js`) | JS, unchanged |
| reply into the PTY | `term_write` on the forkpty master: yes |
| modal host + `cacheShared` | engine, unchanged; `modal_host` in `nav` |
| the widget specs | must be in `inline`/`nav` (closure) |
| Claude's TUI glyphs | Hack + Symbols2 + CJK subset in the bundle |
| **the agent knowing about boxes** | the berrry widget skill lives in this repo; a random project has none |

For the last row: on launch, add `--append-system-prompt "<the box
contract, ~15 lines>"` to Claude when Settings → "Inline widgets" is on
(default on). Codex gets the equivalent through a `-c` config override
[inferred: check the key]. This writes no files into the user's config.
Agent-authored new widgets ("build the widget first if it doesn't exist")
are out for v1: the bundle is read-only. Later, an optional user widget root
(`Application Support/.../widgets`, searched after the bundle) can host
them. That needs a second module root in `engine/modules.c`.

### Distribution: Developer ID only

The Mac App Store is out. A sandboxed app's children inherit its sandbox.
`claude`/`codex` could then not read `~/.claude`, the keychain item or the
project tree, and could not run the user's `git`/`npm`. Running
user-installed binaries also conflicts with 2.5.2 [inferred]. Ship it as
`scripts/export-mac-app.sh app.claude@full --devid` (export.json above):
notarized, stapled, `.dmg`.

Hardened runtime and entitlements:
- `forkpty`, `execve` and `posix_spawn` need **no entitlement** under the
  hardened runtime. The children are separate signed binaries with their
  own policies. That holds for Claude Code, a compiled Bun binary with its
  own JIT [inferred].
- No `cs.allow-jit`, no `cs.disable-library-validation` (nothing is loaded
  into Berrry's own process) and no `allow-dyld-environment-variables`.
  Pass `DYLD_*` through to children only if the probe found them, which is
  unlikely.
- TCC: when an agent touches `~/Documents`, `~/Desktop`, `~/Downloads` or
  removable volumes, macOS attributes the prompt to Berrry Agent (the
  responsible process). Include `NSDocumentsFolderUsageDescription`,
  `NSDesktopFolderUsageDescription`, `NSDownloadsFolderUsageDescription`,
  `NSRemovableVolumesUsageDescription` [inferred]. Settings can link to
  Full Disk Access for users who want no prompts.
- `NSAppleEventsUsageDescription` only if we later script Terminal.app. Not
  planned.
- Keepalive: hold an `NSProcessInfo` activity while an agent job runs
  (service.jobs → `env.keepalive`), so App Nap does not throttle a
  long session in a background window.

Effort: **3-4 days** on top of M2-M4. Rough split: login-env probe +
resolution + Settings (1 day), `term_execute` + terminal platform branch +
`_agents.js` mac (1 day), project picker + per-project processes and lock (1
day), export.json lists, `--append-system-prompt`, empty states, notarized
build (0.5-1 day). It is M4a in the ladder.

---

## Shared with the Web port (`docs/web-berrry-os.md`)

Build these once under `tools/export/` and have both packagers call them:

| Piece | Mac uses it for | Web uses it for |
| --- | --- | --- |
| `app-closure.mjs` (+ runner `--resolve-spec`, dynamic `required` check) | Resources/widgets | the files to bundle/fetch |
| `export.json` manifest schema | name, bundle id, window, fonts, data, services | name, start URL, fonts, data |
| `render-icon.sh` (icon.js → PNG via the host runner) | .icns / Assets.car | favicon, PWA manifest icons (192/512) |
| capability use from the closure | entitlements, ANGLE yes/no | feature gating, WebGL yes/no |
| `env.system.standalone` + nav depth → no Back at root | exported app | single-app page |
| GLSL ES 1.00 app shaders | ANGLE | WebGL (native) |

Platform-specific: `scripts/export-mac-app.sh` (sign, notarize, pkg) and the
Web packager.

---

## Files this design touches (when implemented)

```
new     hosts/mac/{MacMain.m, BerrryMacView.m, MacServices.m, AppleHostStubs.m,
                 build-engine.sh}                                   (M1, built)
new     hosts/mac/{LayerGLAngle.m, devid.entitlements, store.entitlements} (later)
new     hosts/pty_posix.c        (forkpty hooks out of kindle.c)
new     tools/export/{app-closure.mjs, render-icon.sh}
new     scripts/export-mac-app.sh, scripts/build-mac.sh
edit    hosts/ios/LayerPresenter.{h,m}    (CALayer, not UIView)
edit    hosts/ios/Runtime.m               (M1: BERRRY_MAC describe/caps/gestures, no term;
                                         berrry_set_widget_root. Later: root spec param)
edit    hosts/ios/{PCMPlayer,AudioCapture,AudioPlayer,LocationProvider,CalendarProvider}.m (guards)
edit    engine/layers/gles/layer_gles.h (ANGLE header path)
edit    lib/_runtime.js                 (scroll -> drag, later 'wheel'; right-click hold)
edit    lib/_stdlib.js                  (drawHeader: hide Back when standalone at root)
edit    engine/env.c                    (mac identity key; nav depth to JS)
edit    hosts/kindle/berrry-js-runner   (--resolve-spec)
edit    NOTICE.md                       (ANGLE)
agent   lib/_agents.js (mac descriptor), lib/_files.js (new, pickFolder),
        apps/system/terminal@full (native-shell branch, termExecute for claude/codex),
        apps/system/claude@full (project picker, hide app search when standalone),
        apps/system/claude@full/export.json (new), MacServices files.pickFolder,
        Mac host term_execute + login-shell env probe
```
