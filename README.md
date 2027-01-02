# Berrry OS

[Set up Berrry OS or plan a custom install with an agent](https://berrry-computer.github.io/berrry-os/)

**Ask on your screen. Your agent builds the screen you need.**

Berrry OS is a hobby computer with the coding agent on the device. Open the
terminal on an e-ink phone or an iPad and ask for a map, a checklist, a form
or a game. The agent writes a JavaScript file and the app appears: no build
step, no restart. For a quick question it can put a
[widget right in the conversation](docs/inline-widgets.md) and read your
answer back.

```
  you ask ----> agent writes index.js ----> the screen changes
     ^                                             |
     +-------- you tap, the agent reads it <-------+
```

Building with agents usually means copying between an agent app, a terminal
and GitHub. Here Claude Code or Codex, the shell, git, `gh` and the app being
built share one screen. Antigravity and Fx run on Android too; see
[Agents on the device](#agents-on-the-device) for what runs where.

It started on a 600x800 e-ink phone and now runs the same apps on Android
phones, iPad and iPhone, a jailbroken Kindle, the Mac, a PC with no OS, and
(early) the browser.

**How it works.** The entire UI is a folder of JavaScript files you can edit
while it's running. There is no Android UI toolkit, no HTML, no React. A C
core owns a pixel framebuffer, a JS engine runs each widget, and every app is
one `index.js` exporting `render(ctx, env)`. Save the file and the screen
changes.

About 100 apps and 30 widgets ship in-tree: launcher, terminal, phone, SMS,
contacts, calendar, notes, files, browser, weather, vector maps, camera, music,
office documents (docx/xlsx/pptx), and 14 games (chess, solitaire, a roguelike,
two strategy games, a city builder, a typing RPG). And a Windows 98 desktop
that runs real Windows programs, because why not.

| | | | |
| --- | --- | --- | --- |
| ![Home launcher](docs/images/home.png) | ![Map](docs/images/map.png) | ![Berrry Wine](docs/images/wine.png) | ![Paper City](docs/images/papercity.png) |
| Launcher | Vector map (OpenStreetMap) | Berrry Wine: Windows programs | City builder |
| ![Orrery](docs/images/orrery.png) | ![Diorama](docs/images/diorama.png) | ![Neon Vice](docs/images/neonvice.png) | ![Inkas](docs/images/inkas.png) |
| Orrery (drag through time) | Diorama: 148 layers, time of day | Neon Vice | Inkas (hex strategy) |
| ![Chess](docs/images/chess.png) | ![Chords](docs/images/chords.png) | ![Synthwave](docs/images/synthwave.png) | |
| Chess | Chords | Synthwave | |

<sub>Rendered as a regular Android phone (1084x2412, 420 dpi, LCD, shown at
half size) from the actual in-tree widget JS via the offscreen host runner
(`scripts/vibe-testbed SPEC --panel lcd --color --w 1084 --h 2412`) — same
files the device runs. On the e-ink Minimal Phone the same apps draw in black
and white. The Wine shot uses the runner built with `BERRRY_WINE=1`; its
program icons are downloaded from the berrry-wine site at run time and
belong to their programs' owners (see NOTICE.md); none are in this repo.</sub>

**Status:** a personal project, used daily on real hardware, being opened up.
Expect sharp edges and expect to read code. Issues and PRs welcome.

**Where this is going:** Ben Thompson's essay
["AI Computers"](https://stratechery.com/2026/ai-computers/) puts it as one
AI with many devices, instead of one device with many apps. We like that idea.
The apps already run on many devices; the agent does not follow you yet. Today
each device has its own agent sessions. Next is one session you can pick up
from any of them, then a board showing what the agent is doing and what needs
you, and hardware keys for photo, talk and next step.

---

## Targets

One C engine (`engine/`, QuickJS) and one widget tree (`os/`) on every
target. A host is a thin layer for display, input and platform services
(`BerrryHost`); the apps are the same files everywhere.

| Target | State (December 2026) | Get it | Doc |
| --- | --- | --- | --- |
| **Minimal Phone** (600x800 e-ink, QWERTY) | Primary, daily driver. Everything: phone, SMS, camera, terminal, agents | [installer](#install-on-a-phone-without-building) or [`make run`](#build-for-the-phone) | [`docs/minimal-phone-hw.md`](docs/minimal-phone-hw.md) |
| **Android touch phones** (LCD) | Same APK. Soft keyboard, pinch, 60 Hz animation, color. Tested on a Nothing A142 (1084x2412) | same APK | [`docs/input-event-system.md`](docs/input-event-system.md) |
| **iPad / iPhone** (iOS 16+) | Native app, JS off the main thread, terminal with in-app git, Claude Code re-hosted, rescue mode. Developer builds, not in the App Store | [build](#build-for-ipad--iphone) | [`docs/ios-berrry-os.md`](docs/ios-berrry-os.md) |
| **Kindle** (PW5/KT5/KT4/PW4, jailbroken) | Daily use: launcher, touch, PTY terminal, Alpine userland for Codex and Claude Code. ~34 apps; no telephony, camera, audio or browser | [build](#build-for-the-kindle) | [`docs/kindle-berrry-os.md`](docs/kindle-berrry-os.md) |
| **Bare-metal PC** (x86, no OS; also x86_64, aarch64) | Boots in QEMU, DOSBox-X or on a PC BIOS: Zig kernel, own drivers, FAT32, SB16/AC'97, NE2000 + TLS 1.3. Launcher, apps, Windows programs, Claude Code. Same tree builds x86_64 (UEFI/BIOS) and aarch64 (QEMU `virt` under hvf, Raspberry Pi 3/4 `kernel8.img`, QEMU-verified only) | [build](#boot-on-a-pc-with-no-os) | [`docs/baremetal-berrry-os.md`](docs/baremetal-berrry-os.md) |
| **Mac** | `Berrry.app`, widgets run in place from the repo with hot reload, resizable window, Core Animation layers, trackpad pinch/scroll, a real zsh terminal; one app exports as its own `.app` (`scripts/export-mac-app.sh --dev`) | [build](#run-on-the-mac) | [`docs/mac-berrry-os.md`](docs/mac-berrry-os.md) |
| **Web** | Early: the widget contract in browser JS, checked call-for-call against the C engine (35 conformance timelines pass, incl. 10 ordinary apps with input and nav). No layers, HTTP or PTY yet | [serve](#in-the-browser) | [`docs/web-berrry-os.md`](docs/web-berrry-os.md) |

Not every app makes sense everywhere. Apps declare what they need
(`requires: ['telephony']`), each host reports what it has in
`env.capabilities`, and the launcher hides the rest. Screens are sized from
`env.w`/`env.h` and type metrics, and the layer engine runs the same scene at
e-ink cadence (one frame per gesture) or at 60 Hz on an LCD.

Widgets are written once. If yours only uses `ctx` drawing, `env.state`,
`env.hitZone`, and timers, it already runs everywhere. Adding a device means
writing a host (display, input, a `BerrryHost` table), not porting the engine.
See [`docs/porting.md`](docs/porting.md) and
[`docs/architecture.md`](docs/architecture.md).

## Fun stuff

**Berrry Wine** (`app.wine@full`) is a Windows 98 style desktop that runs
32-bit Windows programs: Solitaire, Minesweeper, Notepad, SkiFree, Pinball,
DirectDraw and Direct3D games, Glide demos. The x86 emulator and Win32 layer
are [berrry-wine](https://github.com/vgrichina/berrry-wine) (wine-assembly), written in
WebAssembly text and compiled ahead of time to C with wasm2c, so it runs on
iOS (where JIT isn't allowed) the same as anywhere else. Guest threads are
real threads, MIDI plays through the engine's SoundFont synth, and Glide/GL
calls go to the host GPU when there is one. Runs on the Mac, an iPad and the
bare-metal PC; Android and Kindle builds link but are untested. It is opt-in
(`BERRRY_WINE=1`), and no Windows program is in this repo or any build: they
are fetched at run time and checked against a sha256 catalog.
[`docs/berrry-wine.md`](docs/berrry-wine.md)

**Claude Code on a PC with no OS.** The bare-metal kernel has no processes, no
Node and no PTY, but Claude Code's JS bundle runs there anyway, on the same
`Bun.*` shim the iPad uses, over the kernel's own TCP/IP and TLS 1.3. In QEMU
it boots to the `❯` prompt in about 25 seconds.
[`docs/baremetal-claude.md`](docs/baremetal-claude.md)

**One app, two clocks.** The layer engine runs the same scene at e-ink
cadence (one frame per gesture, no animation) or at 60 Hz on an LCD (pages
follow the finger, screens slide). On Android the scene is composited by
GLES on its own render thread, which animates while JS sleeps; iOS hands it
to Core Animation. Games like Paper Civ glide units on an iPad and cut
straight to the result on e-ink, from the same JS.
[`docs/gpu-layer-engine.md`](docs/gpu-layer-engine.md)

**Ask the user from a shell script.** A program in the terminal prints a
small ASCII box and the terminal draws a real widget in its place, then
types the user's answer back into the program's stdin
([`docs/inline-widgets.md`](docs/inline-widgets.md)). Agents use it to show a
map, a picker or a form mid-conversation.

## Install on a phone without building

```sh
curl -fsSLO https://github.com/Berrry-Computer/berrry-os/releases/latest/download/install-berrry.sh
curl -fsSLO https://github.com/Berrry-Computer/berrry-os/releases/latest/download/SHA256SUMS.txt
grep ' install-berrry.sh$' SHA256SUMS.txt | shasum -a 256 -c -   # or sha256sum -c -
sh install-berrry.sh                    # APK + all the apps
sh install-berrry.sh --with-bootstrap   # + the userland Terminal/agents need
```

Download, check, then run: don't pipe it into `sh`. The installer checks the
APK, the widget payload and (with `--with-bootstrap`) the userland against the
release's SHA256 sums before it touches the phone, and stops on a mismatch or
a missing sum. Needs `adb` and USB debugging; no SDK, no NDK. Note that an APK on its own is
not an install here — the entire UI lives outside it, as JS on the SD card, so
the installer always ships the APK and the widget payload together. The
`--with-bootstrap` extra is a ~600 MB `$PREFIX` (bash, git, node, clang) that
only Terminal and the on-device agents need; finish it in the app under
Terminal -> Install from SD card. Full picture: [`docs/releases.md`](docs/releases.md).

## Try it without any hardware

The fastest way to see whether you care, on macOS or Linux, with nothing
plugged in. The Kindle host runner also builds for your laptop and renders any
widget offscreen to a PGM — real widget JS, real renderer, no device.

```sh
git clone https://github.com/Berrry-Computer/berrry-os.git && cd berrry-os
sh hosts/kindle/build-berrry-js-runner.sh host     # needs cc + curl (fetches QuickJS)

P=os
./hosts/kindle/artifacts/berrry-js-runner-host \
  --stdlib $P/lib/_stdlib.js --module-root $P --data-root vibe/data \
  --w 600 --h 800 --out-pgm chess.pgm \
  $P/apps/games/board/chess@full/index.js
```

Now edit `$P/apps/games/board/chess@full/index.js`, re-run, diff the image.
That is the whole authoring loop. The screenshots above were made this way.

Caveats: this runner is the Kindle host built for your laptop, so
Android-only APIs (JNI, WebView, telephony, content providers) are absent.
Text is UTF-8: the UI face (Inter, committed under `testbed/fonts/`) covers
Latin and more, and symbols and emoji come from the Noto fallback chain, which
`bash scripts/fetch-fonts.sh` downloads; without it those glyphs are missing
here but render on device. It also gets you `--tap`, `--swipe`, `--drag`, and
`--dump-zones` for driving input headlessly. `scripts/vibe-testbed SPEC --out
x.png` wraps all of this (builds the runner, sandboxes state, writes a PNG).

On the phone itself there is `vibe-testbed`, the same engine runner built
on-device with the bootstrap clang (or on an ARM Linux box), with a sandboxed
state dir so it never touches the running app:

```sh
bash scripts/fetch-fonts.sh        # fonts
bash scripts/build-testbed.sh
vibe-testbed 'app.clock@full()' --out clock.png
```

## Build for the phone

Needs the Android SDK, NDK `28.0.13004108`, build-tools `35.0.1`, and platform
`android-34`. The SDK is found via `$ANDROID_HOME` / `$ANDROID_SDK_ROOT`, or the
platform default (`~/Library/Android/sdk` on macOS, `~/Android/Sdk` on Linux);
override anything on the command line, e.g. `make apk SDK=/opt/android-sdk
NDK_VERSION=28.1.13356709`.

```sh
bash scripts/fetch-fonts.sh    # vibe/fonts/    (gitignored)
make doctor                    # check every prerequisite before building
make run                       # build + install + push widgets + launch
```

Day to day you rarely rebuild the native side:

```sh
make push                      # push widget JS to the device
make ndk                       # rebuild the .so only
make install                   # rebuild + install APK
bash scripts/logs.sh 120       # recent app/crash logs
bash scripts/screenshot.sh     # pull a screenshot
```

There is a loader APK (`make loader-run`) that `dlopen`s the native library
from `/sdcard`, so you can iterate on C code from the device itself. See
[`docs/on-device-native-build.md`](docs/on-device-native-build.md).

## Build for the Kindle

Requires a jailbroken device (SpringBreak) with KUAL and USBNetLite. The repo
drives the community tooling; it does not bundle it.

```sh
hosts/kindle/prepare-springbreak.sh        # stage jailbreak + hello-world
hosts/kindle/prepare-community-tools.sh    # KUAL/PEKI, MRPI, KTerm, USBNetLite
hosts/kindle/build-berrry-js-runner.sh     # QuickJS + renderer -> ARM binary
hosts/kindle/install-berrry-os-usbnet.sh   # install the extension over USBNet
```

`build-berrry-js-runner.sh host` renders on your Mac/Linux box instead, for
smoke tests. Start with [`hosts/kindle/README.md`](hosts/kindle/README.md).

## Build for iPad / iPhone

Needs Xcode and XcodeGen; the project is generated from
`hosts/ios/project.yml`.

```sh
bash scripts/build-ios.sh iphonesimulator CODE_SIGN_IDENTITY=- ARCHS=arm64
bash scripts/build-ios.sh iphoneos -allowProvisioningUpdates   # a device, your team
```

Signing, installing on a device and the remote-control bridge:
[`docs/ios-berrry-os.md`](docs/ios-berrry-os.md).

## Run on the Mac

```sh
bash scripts/build-mac.sh          # build/mac/Berrry.app, plain clang, no Xcode project
open build/mac/Berrry.app
```

Widgets load straight from `os/`, so editing a file in the repo changes the
open window (Develop > Reload JS forces it). State lives in `build/mac/home/`.
The Terminal app runs your login shell in the checkout. One app as its own
Mac app, ad-hoc signed for this Mac:

```sh
bash scripts/export-mac-app.sh 'app.orrery@full()'   # build/export/Orrery.app
```

## Boot on a PC with no OS

Needs qemu (`qemu-system-i386`), mtools, curl and cc; Zig 0.17.0 is
downloaded and checked on first use.

```sh
sh tools/baremetal/run-qemu.sh                          # build + boot in a window
sh tools/baremetal/mk-image.sh --boot 'app.clock@full()' # a disk image that boots into one app
sh tools/baremetal/run-qemu.sh --arch x86_64 --uefi     # x86_64, QEMU's UEFI firmware
sh tools/baremetal/run-qemu-aarch64.sh                  # aarch64 on QEMU virt (hvf on Apple Silicon)
sh tools/baremetal/run-qemu-aarch64.sh --board raspi4   # Raspberry Pi 4 kernel8.img on QEMU raspi4b
```

DOSBox-X, x86_64, aarch64 / Raspberry Pi, real hardware, audio and networking:
[`docs/baremetal-berrry-os.md`](docs/baremetal-berrry-os.md).

## In the browser

```sh
node tools/web/serve.mjs     # no dependencies
open 'http://127.0.0.1:8080/?spec=app.clock@full()&w=600&h=800'
```

## Writing a widget

One file, CommonJS, three optional lifecycle functions:

```js
module.exports = {
  init(env) { initState(env, { count: 0 }); },

  onInput(events, env) {
    for (var i = 0; i < events.length; i++) {
      if (events[i].hit === 'bump') { env.state.count++; return true; }
    }
    return false;                       // decline -> event bubbles
  },

  render(ctx, env) {
    ctx.clear('#ffffff');
    var y = drawHeader(ctx, env, 'Counter');
    ctx.setFont(FONT.title);
    centerText(ctx, String(env.state.count), y + 60, 600);
    drawButton(ctx, env, 'Bump', 20, y + 160, 560, 72, 'bump');
  },
};
```

Drop it at `os/apps/tools/counter@full/index.js`
and it becomes the spec `app.counter@full()`. `env.state` persists to disk.
`drawHeader`, `drawButton`, `centerText`, `initState`, `FONT` come from an
auto-loaded standard library.

Widgets compose: a parent calls `env.render(spec, {x, y, w, h, params})` to
draw a child inline, each instance with its own state.

Start here:

- [`CLAUDE.md`](CLAUDE.md) — the full runtime reference. Written for a coding
  agent; also the best human document in the repo. Point your agent at it.
- [`docs/design-system.md`](docs/design-system.md) — the visual language (e-ink first, paper palette on LCD).
- [`docs/apps-and-documents.md`](docs/apps-and-documents.md) — composition model.
- [`docs/input-event-system.md`](docs/input-event-system.md) — input, gestures,
  keyboard focus.
- [`docs/inline-widgets.md`](docs/inline-widgets.md) — how a program in the
  terminal pops up a real widget and reads the answer back.

## How it fits together

A C host owns pixels, input, and the JS engine. Everything above that line is
JavaScript you can edit while it runs.

```
   widgets/apps  (JS)   ~130 of them, one index.js each
   _stdlib.js    (JS)   auto-loaded helpers: FONT, drawHeader, pageList
  --------------------  ctx (drawing) + env (state, input, system)
   JS engine     (C)    QuickJS (shared engine/) on every host
   framebuffer   (C)    software raster, stb_truetype for text
   presentation  (C)    ANativeWindow    / /dev/fb0 + eips   (per host)
   input         (C)    Android keycodes / evdev            (per host)
   main loop     (C)    ALooper          / poll(), dirty-render only
```

Nothing re-renders unless something marks the screen dirty — required on a
panel with a ~200ms refresh, and the reason a static widget costs nothing.
Above the framebuffer sits a retained layer engine: GLES on its own render
thread on Android, Core Animation on iOS, CPU elsewhere
([`docs/gpu-layer-engine.md`](docs/gpu-layer-engine.md)).

What transfers between devices is the widget contract, which is why the
Kindle port inherited the whole app catalog by reimplementing ~11k lines of
host rather than porting the Android one. That QuickJS engine now lives in
`engine/` and is shared by the Kindle, iOS and Android hosts; Android's old
JavaScriptCore stack has been removed ([`docs/architecture.md`](docs/architecture.md)).
Widgets ask `env.capabilities` what exists and degrade when something is
missing. [`docs/porting.md`](docs/porting.md) is the architecture and
capability reference; [`docs/native-vs-js-split.md`](docs/native-vs-js-split.md)
covers what stayed in C and why.

## E-ink and LCD

The same widget JS runs on both kinds of panel. The host reports which one
it has (`env.layers.cadence()` is `"ink"` or `"vsync"`, stdlib
`layersAnimate(env)`, `env.screen.eink`), and the layer engine changes
behavior at that one switch.

| | E-ink: Minimal Phone, Kindle (INK) | LCD: Android touch phones, iPad/iPhone, Mac (VSYNC) |
| --- | --- | --- |
| Gets | Grayscale, ~200ms full refresh, one frame per gesture, nav is a cut | Color (black/white drawn as the warm paper palette; `ctx.setPaper(false)` opts out), frames at vsync, pages follow the finger, nav slides |
| Compositing | Android: GLES; Kindle: CPU | Android: GLES on its own render thread; iOS and Mac: Core Animation |
| Avoid | Gray as information, 1px lines (use 2px rules, 3px icon strokes), scrolling (it smears: page instead), animation, gradients, shadows | Nothing panel-specific; keep the e-ink rules if the app should also look right on e-ink |

Both: 72px minimum touch targets, 14px minimum text. Widgets write
`#000000`/`#ffffff`; other hues show on LCD only, so color must not be the
only carrier of meaning.

Lists page on both panels. `pageList` pages slide with the finger on LCD
(`pageSwipeInput`, moved by the compositor). `scrollList` does not follow
the finger on any panel: a fast swipe (70px in under 300ms) moves it one
row and JS redraws the list; there is no compositor-driven scroll.

[`docs/gpu-layer-engine.md`](docs/gpu-layer-engine.md) covers the layer
engine and both cadences; [`docs/design-system.md`](docs/design-system.md)
the visual language.

## Agents on the device

This is the part that makes it a hobby *computer* rather than a gadget. The
terminal app runs a real PTY into a Termux-style Linux userland at
`/data/data/com.vibe.os/files/usr/`, with bash, git, clang, node, ripgrep, jq,
tmux, and gh. Claude Code, Codex CLI, Google's Antigravity CLI (`agy`) and
Vercel Fx run there, against this repo, editing the UI of the device they're
running on. The Agent app lists past sessions and resumes them in a terminal
tab; Settings > Agent picks which CLI "New" starts.

Grok Build (experimental on Android arm64) uses xAI's static Linux binary.
Run `bash scripts/install-grok.sh` in Berrry Terminal. Choose Settings >
Sign in to Grok (or run `grok login --device-auth`), tap Open, and approve
the matching code in your browser. Return to Terminal to finish sign-in.
If a Grok tab already shows a code, tap Open there instead. Each login
request has its own code.
Select Grok under Settings > Agent. The script installs the tested release
(1.0.116) and checks its pinned sha256 before running it; xAI publishes no
checksums, so any other release needs `--unverified [VERSION]` (no version =
xAI's current stable). The wrapper keeps `GROK_HOME` on private
ext4 storage and uses the same loopback HTTPS proxy as Codex. On Mac,
install [Grok](https://x.ai/cli) in your login shell and re-detect agents.
The Agent app lists Grok sessions for the current project on both hosts.
Android forwards taps to Grok's mouse-enabled controls. Type `/privacy`
to review coding data sharing.

Antigravity ships an Android arm64 build, so its official installer just
works. It is closed source and only built for 64-bit x86/arm64 (no armv7,
i386, iOS or wasm), and its terms forbid modifying it, so Berrry OS offers it
only where that binary runs unmodified: Android arm64. Not on the Kindle
(armv7), iOS or bare metal (i386). `bash scripts/install-agy.sh` runs that
installer into `$PREFIX/bin` with `HOME` on the ext4 home (agy's update lock
needs `flock()`, which `/sdcard` lacks), then `agy update`; sign in by running
`agy`. The other three ship no Android binary, so each needed work:

- **Claude Code** — its JS bundle is unpacked from the official `linux-arm64`
  ELF and re-hosted on bionic Node with a pure-JS `Bun.*` shim.
  [`docs/claude-code-on-device.md`](docs/claude-code-on-device.md)
- **Codex** — a static musl binary, wrapped to work around `flock()` on FUSE,
  musl's missing DNS, and CA discovery.
  [`docs/codex-on-device.md`](docs/codex-on-device.md)
- **Fx** — cross-built from source for aarch64 musl, with a Zig std patch so it
  tunnels through the same loopback proxy.
  [`docs/fx-on-device.md`](docs/fx-on-device.md)

Agents can also drive the running app from the shell without writing a widget:

```sh
node scripts/vibe-data location get
node scripts/vibe-data contacts list --search alice --limit 20
```

Claude Code, Codex, Grok Build, Antigravity and Fx are third-party tools under their own
terms; this repo contains only the hosting shims. See [NOTICE.md](NOTICE.md).

**Tokens** (Work & tools) shows what those agents have used: live quotas
(Claude OAuth, Codex rate limits, `agy usage`), local token counts from their
session logs, OpenRouter spend and DeepSeek balance, plus manual budgets.
Open Discover to connect a service; API keys stay in memory only. Local counts
cover this device, not the whole account.

### Driving a device from your Mac

The same control protocol works over USB, so a coding agent on your laptop
can test on real hardware without screen-scraping:

```sh
node scripts/vibe-data --dev mp01 hello                 # who's there, which build
node scripts/vibe-data --dev mp01 run -- git status     # a shell command as the app (Dev mode)
node scripts/vibe-data --dev mp01 terminal dump         # what the terminal shows
node scripts/vibe-data --dev mp01 logs -n 200 --grep VibeQJS
make loader-push-so DEV=mp01    # new native code: push, restart, wait until it answers
make sync-device DEV=mp01       # git pull on the device (refuses if it has local work)
```

Device names come from `tools/devices.env` (`--dev mp01|a142|kindle|ipad`).
`vibe-data` warns when the device runs a different build than your checkout.

## Security, honestly

Read this before installing it on a phone with your real SIM in it.

- **Widget JS is not sandboxed.** It gets filesystem access, HTTP, a PTY, and
  JNI. Installing a widget is running arbitrary code as the app.
- **The app requests a lot.** SMS (read/write/send), contacts, calendar, call
  log, fine location, camera, microphone, and `MANAGE_EXTERNAL_STORAGE`. It is
  designed to be your launcher and phone app, so it asks for what those do.
- **`targetSdk` is 28**, deliberately, to keep older platform behavior. That
  means it opts out of newer Android storage and permission hardening, and
  any app with storage permission can write `/sdcard`.
- **So where the code lives is your choice** ([docs/security-modes.md](docs/security-modes.md)).
  **Normal mode**, which a fresh install recommends at its first-run chooser, keeps the code tree, `$HOME` and state in
  app-private storage that other apps can't write. Dev tools are off, the
  `/sdcard` trigger files are ignored and the network bridge stays on loopback.
  **Dev mode** keeps everything on `/sdcard/berry-os` for `make push`, adb
  and hot reload from a Mac, and trusts whatever is written there. Installs from
  before modes existed stay in Dev. iOS and Kindle always run as Dev: on iOS
  the app container is already private.
- **Control channel** ([docs/control-protocol.md](docs/control-protocol.md)).
  `scripts/vibe-data` and agents talk to the app over a local socket. The
  kernel tells the app which user is calling, and only the app itself, `adb shell` and root get
  in. There is no token and no file. `terminal.run` (a shell command as the
  app) answers only in Dev mode and never over the LAN. The TCP bridge is off by default,
  loopback-only when on, and LAN only if you ask for it (it uses a token, and the
  traffic is plain text).
- **Rescue.** A recovery screen is compiled into the app binary, so nothing on
  disk can break it. It opens after 3 failed starts in 2 minutes, or from
  `berrry://rescue`. It offers roll back to the last good commit, reset to the shipped
  code, a plain shell, and saving the logs.
- **The terminal asks before opening links.** A program that sends an
  open-url escape sequence gets a banner with the full URL, and nothing opens until
  you tap.
- **Windows programs are not in this repo or any build.** `app.wine` fetches
  them at run time and checks each file's sha256 against the catalog
  ([docs/berrry-wine.md](docs/berrry-wine.md), "Windows content: what Berrry OS ships").

None of this is accidental. Normal mode closes the shared-storage holes, but a
widget or an agent you run still has the app's full power. Treat a device
running Berrry OS as a device you have handed the keys to.

## Repo layout

```
engine/               shared C engine (QuickJS): raster, env/ctx, layers
engine/wine/          Berrry Wine glue: wasm2c guest, threads, GPU path
hosts/                one host per target, each a BerrryHost over engine/
  android/jni/        Android: host_android.c, JNI bridge, input, PTY
  android/java/       the few Java shims Android forces (WebView, camera, SMS)
  ios/                iPad / iPhone (Runtime.m) and its native tests
  mac/                Mac app shell around the iOS runtime
  kindle/             Kindle: QuickJS runner, installers, host smokes
  baremetal/          bare-metal kernel (Zig, i386/x86_64/aarch64) with its own drivers
  web/                the widget contract in browser JS
os/                   the widget tree every host runs
  apps/               ~100 apps by category (games under apps/games/)
  widgets/ controls/  composable pieces
  lib/_stdlib.js      auto-loaded standard library
  services/           background services (agent bridge)
  providers/          location, contacts, sms, calendar providers
agents/               on-device Claude Code, Codex and Fx wrappers
testbed/              offscreen render harness + fonts
scripts/ tools/       build, deploy, debug, data tooling
docs/                 design notes and porting logs
```

## Contributing

Small and pragmatic: no CLA, no template. Useful things to send are new
widgets, Kindle capability parity, and Linux build fixes for the `Makefile`.

There is no test suite, but there are a handful of scripted regression
tests, all listed in [`CLAUDE.md`](CLAUDE.md): `bash scripts/test-android-host.sh`
(the Android host on your Mac under ASan + UBSan, with stand-ins for JNI),
`bash scripts/test-layer-model.sh` and `bash hosts/kindle/layer-test.sh` (the
layer compositor), `bash scripts/test-gestures.sh` (one finger, one page turn)
and `bash scripts/test-hotreload.sh` (needs a Linux kernel). Before sending a
widget, run `bash tools/lint-render-input.sh`. Everything else is manual:
deploy, screenshot, read logcat. `vibe-testbed` is the fast path for anything
visual.

## Naming

The product is **Berrry OS** — three r's. You will also run into `vibe` and
`berry` (two r's) in places where the name is baked into an identifier that
can't be changed without breaking installed devices:

| You'll see | Where | Why it stays |
| --- | --- | --- |
| `com.vibe.os` | Android package, `/data/data/…` | Renaming orphans app data on every device |
| `/sdcard/berry-os` | on-device repo + `VIBE_ROOT` | Hardcoded in `hosts/android/jni/paths.h`; a rename needs a migration |
| `vibe/` | widget tree, scripts, `vibe-data`, `vibe-testbed` | Path-level churn across the whole tree |
| `vibe://` | terminal widget DSL | Compat alias; **`berrry://` is the preferred scheme** |

Prose, docs, and anything user-visible say Berrry OS. Identifiers are being
left alone until there's a reason worth a migration for.

## License

MIT — see [LICENSE](LICENSE). Third-party components, including
QuickJS, stb, and the fonts, keep their own licenses; see
[NOTICE.md](NOTICE.md).

One exception, opt-in and off by default: the iOS GPL flavor
(`BERRRY_LINUXKIT=1 scripts/build-ios.sh`) links ios-linuxkit (an AArch64
Linux guest, GPLv3) into the app, so that build as a whole is GPL-3.0. The
default build fetches and contains none of it. Our patches and glue for it live
in `tools/ios/patches/linuxkit/`, the repo's only GPL directory (see its
`LICENSE.md`).
