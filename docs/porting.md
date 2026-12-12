# Porting Berrry OS to a New Device

How a second device came to run the same ~150 apps, and what it would take for
a third. Written from the Kindle port, which is finished enough to generalize
from — see `kindle-berrry-os.md` for that port's blow-by-blow log.

Kindle, iOS and Android are three hosts of one shared QuickJS engine
(`engine/`); Android's older JavaScriptCore stack has been deleted. The layer picture, the native-vs-JS rule
and the engine/host contract: [architecture.md](architecture.md). iOS details:
[iOS port](ios-berrry-os.md).

## The one fact that determines everything

**The portable layer is the JS widget contract, not the C host.**

```
  engine/*.c                     ~10,500 lines   QuickJS engine core
    hosts/kindle/kindle.c          ~2,650 lines    Kindle host (+ macOS smoke)
    hosts/ios/Runtime.m                ~750 lines    iOS host (UIKit, ObjC)
    hosts/android/jni/host_android.c         ~2,150 lines    Android host
      + jni_bridge_qjs.c           ~4,500 lines      env.jni on QuickJS

  shared JS: os/**   ~150 apps, verbatim
```

The original plan (`kindle-berrry-os.md`, "Port Design") was to split
`renderer.c` into `renderer_core` + `platform_android` + `platform_kindle` and
share the C. That is not what happened. The Kindle runner was written
from scratch as a single standalone file (`hosts/kindle/berrry-js-runner.c`);
when iOS arrived it first `#include`d that file, and then the file was split into
`engine/` plus per-device hosts behind `engine/berrry_host.h` (architecture.md,
step 1). Kindle and iOS shared the engine C first; Android became a host of it
in step 6 (architecture.md), and its JavaScriptCore stack (`main.c`,
`jsc_bridge.c`, `renderer.c`, ...) was then deleted.

This is worth stating plainly because it is both the good news and the debt:

- **Good news:** a port does not need to understand, build, or refactor the
  Android host. It fills the `BerrryHost` table (display, input, terminals,
  http, capabilities) and inherits the whole engine and every app.
- **Former debt, now paid:** while Android ran its own JSC runtime, a `ctx` or
  `env` method added there was silently missing from `engine/` (and vice
  versa). With one engine on every host that drift is gone; a `ctx`/`env`
  method goes into `engine/` once, and a host-only feature goes behind a
  `BerrryHost` hook or a capability. Input *policy* lives in one JS file,
  `lib/_runtime.js`, that the engine loads (architecture.md, step 2).

So: porting is not "make the C compile elsewhere". It is "write a host that
satisfies the contract below, then run the existing apps against it."

## What a host has to do

On the QuickJS engine, a host fills the `BerrryHost` table in
`engine/berrry_host.h`; [architecture.md](architecture.md#the-host-contract)
lists every hook and what Kindle and iOS do with it. The engine already
provides the framebuffer, the JS engine and the dispatch; a host supplies
presentation, raw input, the loop, terminals, http and capabilities.

Viewed independently of any shared C, a host owns five things. Everything else
is JS.

```
   +---------------------------------------------------+
   |  HOST (per platform, C)                           |
   |                                                   |
   |  1. framebuffer      pixels + draw primitives     |
   |  2. presentation     get pixels onto the panel    |
   |  3. input            raw touch/keys -> kernel     |
   |  4. JS engine        eval widgets, build ctx/env  |
   |  5. main loop        dirty-render, timers, reload |
   +---------------------------------------------------+
                          |
                          |  ctx + env
                          v
   +---------------------------------------------------+
   |  WIDGETS (portable JS, unchanged)                  |
   |  os/**                |
   +---------------------------------------------------+
```

| # | Android host | Kindle host |
| --- | --- | --- |
| framebuffer | `engine/raster.c`, RGBA 8888 | `engine/raster.c`, reduced to 8-bit gray |
| presentation | `ANativeWindow` (or the GLES worker) | `/dev/fb0` + `eips` refresh |
| input | `input.c` + `host_android_keys.c`, Android keycodes | evdev `/dev/input/event*` |
| JS engine | QuickJS (`engine/`) | QuickJS (`engine/`) |
| main loop | `ALooper` (`host_android.c`) | POSIX `poll()` |
| hot reload | inotify (`hotreload.c`) | inotify, same model |

Text rasterization is `stb_truetype` on both. That is the one piece worth
copying rather than rewriting.

**Input is raw capture plus the kernel.** A host does not classify gestures or
route keys. It evaluates `lib/_runtime.js` right after `_stdlib.js` (the
QuickJS engine does this for you in `load_js_app`), reports each finger as
`__runtime.touch(phase, x, y, ms, zoneAtDown)` -- DOWN / MOVE / UP / CANCEL --
and delivers what the answer says (tap, hold, drag, dragend, swipe). Its only
input decisions are numbers: the thresholds in its own units, set through
`configure` (QuickJS hosts: `BerrryHost.gestures`, defaults are e-ink panel
pixels). Keys go through the same kernel for focus and Back. Kernel API and
threshold table: [input-event-system.md](input-event-system.md#the-input-kernel-lib_runtimejs-architecture-step-2-done).

## Minimum viable host

You do not need most of the API to see something real on screen. The Kindle
port rendered the actual `app.clock@full` — tabs, live time, city list — with
only this much implemented:

```
  ctx:  clear setColor setFont fillText measureText
        fillRect strokeRect drawLine fillCircle clip unclip
  env:  state  system.time  log
        hitZone (record rects; no dispatch yet)
```

That is the whole bring-up target. A widget that draws is a widget you can
debug; everything after is additive. Add, roughly in this order:

```
  tier 1  input dispatch      hitZone hit-testing -> taps work
  tier 2  timers              env.timer / env.timeout
  tier 3  persistence         env.state to disk
  tier 4  composition         env.render(child), route stack, env.back
  tier 5  fs                  env.fs.read/write/readDir/stat
  tier 6  keyboard            hardware or an on-screen JS keyboard
  tier 7  pty                 env.termStart and friends
```

`env.cache` / `env.scratch` are cheap (in-memory tables) and can land anywhere
after tier 3.

## The capability contract

A host advertises what it has via `env.capabilities`. Apps feature-detect
against it instead of sniffing the platform.

**The rule: `env.capabilities` absent means "assume the Android reference
runtime".** Android deliberately does not set it. Any new host must set it.

Canonical keys, as defaulted by the engine (`engine/env.c`, `make_env`) and
flipped by each host's `describe` hook (`hosts/kindle/kindle.c`,
`hosts/ios/Runtime.m`):

```
  identity      android  kindle
  core          fsRead  fsWrite  timers  childRender  routeStack
  display       framebuffer  eink  opengl  layers  appGl
  input         touch  hardwareKeyboard  overlayKeyboard  haptics
  android-only  androidJni  contentProvider  contactsProvider
                calendarProvider  localContentDb
  comms         network  webview  browser  maps  telephony  sms
                emailAccount  wifiControl  bluetoothControl
  media         audio  audioCapture  bluetoothAudio  camera
                flashlight  gps
  shell         pty  terminal
  ios-reduced   callHandoff  messageHandoff  networkStatus  volumeStatus
                localCommands  ios
  handoff       share  openUrl  appLaunch  appList  deepLink
  files         photoLibrary  folderAccess  openIn
```

The `files` keys: iOS sets all three; Android has `photoLibrary` and
`openIn` (its `describe` sets them, but Android drops the caps object, so a
widget sees them as absent = true and the libs check their backend too);
Kindle and the Mac host have none. `photoLibrary` is lib/_photos.js over
`env.photos` (iOS) or MediaStore through `com.vibe.os.PhotosBridge` and
`env.jni` (Android); `folderAccess` is `env.folders` folder links
(lib/_folders.js, iOS only: Android's all-files access already reaches
shared storage); `openIn` is the Open in Berrry / share-sheet inbox
(lib/_inbox.js, app.openin@full; Android: `InboxIntake.java` from
ACTION_SEND / SEND_MULTIPLE / VIEW). docs/ios-berrry-os.md, "Photos, folders
and Open in Berrry".

`layers` means `env.layers` exists (the retained-layer engine, the same API on
Android and on the QuickJS engine; Android leaves the key unset like every
other). A widget checks `env.layers` itself and draws an immediate-mode
fallback without it; `env.layers.stats().cadence` says whether moves animate
(`vsync`) or land in one frame (`ink`). `appGl` means `env.layers.gl` (app
shader layers) really executes: a GLES 3 context came up (Android's GLES
worker, iOS's `berrry.gl` thread; BerrryHost `app_gl_ready`). Without it
`env.layers.gl` still records commands but nothing draws them, so check the
key and say so (Present Lab's Portal page). Color is not a capability: the raster
is RGBA32 everywhere, and an e-ink host reduces colors to gray (BerrryHost
`raster_color = 0`), so widgets keep black-on-white for information either way.

The `handoff` keys cover moving between Berrry and other apps. `share` is the
system share target (Android ACTION_SEND via `_android.shareText`, iOS
`env.share` share sheet). `openUrl` opens a URL in another app. `appLaunch`
means the app drawer can open other apps; `appList` means it can enumerate
them (Android only: iOS offers a fixed URL-scheme catalog, filtered by
`canOpenURL`). `deepLink` means `berrry://app.foo@full` opens that app from
outside (Android intent filter, iOS URL scheme, both parsed by
`hosts/android/jni/deeplink.h`: `app.*` specs only, unknown apps ignored, and `?query`
params only for the names an app lists in a `link-params` file next to its
`index.js`, as strings).
The Kindle sets all five false; iOS sets all but `appList`.

The `ios-reduced` keys describe a smaller version of an Android feature that
iOS permits: `callHandoff` / `messageHandoff` hand a dialled number or a
composed message to the system (no call log, no message store), and
`networkStatus` / `volumeStatus` report the network path and output volume
read-only (no radio, volume or ringer control). The launcher gates Phone, SMS,
WiFi/BT and Sound on these, so those tiles appear on iOS in reduced form and
stay hidden on hosts that set none of them. Android leaves capabilities unset,
so it keeps the full apps.

Two of these are computed at runtime rather than hardcoded, which is the
pattern to follow: `network` is true only if a usable `curl` is on `PATH`, and
`framebuffer` is true only if `/dev/fb0` actually opened. Advertise what you
verified, not what you intended.

The home launcher gates tiles on this. Each entry in its `s.apps` array carries
an optional `requires: ['telephony']`, and apps whose requirements aren't met
are hidden from the grid — direct launches still route to a placeholder for
debugging. Flipping one capability to `true` is meant to be the only change
needed to light an app back up.

## Writing portable widgets

Most of this is free if you stay inside the core API. The rules:

- **Size from `env.w` / `env.h` and from text metrics.** Never from 600x800.
  The Kindle panel is 1236x1648 at a different DPI, and it is the *same JS*.
- **Feature-detect, don't platform-sniff.** `env.capabilities.sms`, not
  `env.system.platform === 'android'`.
- **Degrade, don't crash.** The chords app is the model: on Kindle it keeps
  working as a visual chord-diagram tool and shows a short notice where the
  Android build would have started audio.
- **Depend on domain providers, not raw platform shapes.** An app that wants
  contacts should ask a provider for contacts, not build an Android
  ContentResolver URI + projection + selection. Provider internals are
  per-platform; the domain call is portable.
- **Never call `env.jni` (or an iOS native object) from a widget.** Since
  architecture step 3 every app, widget, control and service goes through a
  layer-4 lib: `lib/_camera.js`, `_light.js`, `_mic.js`, `_tone.js`,
  `_player.js`, `_volume.js`, `_connectivity.js`, `_intents.js`, the activity
  hooks in `_android.js`, and `providers/{contacts,calendar,sms}`. Each
  has an `available(env)` (or `control`/`statusOnly`) check: Android backs it
  with `env.jni`, iOS with the `env.*` object its host installs, and on a host
  with neither it answers false so the app shows `drawUnavailable` or a
  notice. A new port gets every app's degrade path by making those checks
  honest; a new platform service is a new lib, not a new `env.jni` call site.
  The table of providers and backings: [architecture.md](architecture.md#migration-steps).
- **Navigation and lifetime are the same on every host.** 8 screens deep
  including the root (a 9th push is refused), Back at the root does nothing,
  `init` runs once per instance, a covered screen is not destroyed, a popped
  parameterized screen is. A host does not re-implement this: it asks
  `lib/_runtime.js` ([architecture.md](architecture.md#navigation-instances-and-state-saves-step-2b)).

## The ladder

The Kindle port ran M0–M21. Collapsed to the sequence that actually mattered,
each step ending in a checkable artifact:

```
   0  hello world          run ANY code you wrote on the device
   1  native binary        cross-compile, launch it, write a file
   2  framebuffer          your pixels on the panel (or a PNG + refresh cmd)
   3  input probe          dump a stable key/touch event log
   4  one widget renders   stdlib + one CommonJS app -> a frame
   5  synthetic input      inject a tap by hitZone id, assert state changed
   6  real touch           evdev -> hit zones, live
   7  persistent launcher  home grid, capability-gated, state survives restart
   8  parity sweep         every visible app has a smoke test, or is hidden
```

Steps 4 and 5 are the leverage. Once one real app renders from real repo JS,
you are no longer porting an OS — you are widening an API, and every widening
is independently testable. Step 5 in particular buys you a headless test loop
before you have working hardware input, which is what makes the rest tractable.

Getting stuck before step 2 usually means the port is not viable on that
device. Reassess rather than pushing.

## Practical advice

- **Build a host-side smoke path first.** `build-berrry-js-runner.sh host`
  renders on macOS/Linux to a PGM instead of a framebuffer. Nearly every Kindle
  milestone was debugged on a laptop and only then confirmed on device. Do this
  before you need it.
- **Get a shell on the device early.** Most of the Kindle work happened over
  USBNet with the panel unreadable. A port without a shell is a port debugged
  by screenshot.
- **Pick the JS engine by toolchain, not preference.** JavaScriptCore was a
  prebuilt Android `.so`; it would not follow us off Android. QuickJS is one C
  file, cross-compiles anywhere, and was correct for a 2017 ARMv7 e-reader;
  Android ended up on it too.
- **Expect the state directory to move.** Android uses `/sdcard/berry-os/vibe`;
  Kindle uses `/mnt/us/extensions/berrry-os`. Anything that hardcodes the
  former is a portability bug.

## Reality check

Do not read the capability table as "the Kindle is 80% there". Confirmed absent
on that device: telephony, SMS, camera, GPS, audio, WebView/browser, maps,
haptics, OpenGL, hardware keyboard, and every Android content provider. About
34 of ~78 apps are enabled.

That is the honest shape of a port: the drawing and interaction model
transfers completely, and the platform integrations do not transfer at all.
Budget accordingly — the renderer is the easy half.
