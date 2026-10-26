# Berrry OS

A hobby computer whose entire UI is a folder of JavaScript files you can edit
while it's running — and the coding agent lives on the device.

Berrry OS is a canvas-based widget OS for small e-ink devices. There is no
Android UI toolkit, no HTML, no React. A C core owns a pixel framebuffer, a JS
engine runs each widget, and every app is one `index.js` exporting
`render(ctx, env)`. Save the file and the screen changes — inotify hot reload,
no build step, no restart.

That property is the point. You can sit in a terminal *on the phone*, with
Claude Code or Codex running *on the phone*, and ask it to build you an app.
It writes a file; the app appears.

```
+-------------------+     write index.js      +-------------------+
|  agent (on-device |  -------------------->  |  inotify watcher  |
|  or over adb/ssh) |                         |  reloads widget   |
+-------------------+                         +---------+---------+
                                                        |
                                                        v
                                              +-------------------+
                                              |  600x800 e-ink    |
                                              |  screen changes   |
                                              +-------------------+
```

Roughly 150 widgets ship in-tree: launcher, terminal, phone, SMS, contacts,
calendar, notes, files, browser, weather, maps, camera, music, plus a pile of
games (chess, solitaire, minesweeper, roguelike, SimCity-alike).

| | | | |
| --- | --- | --- | --- |
| ![Home launcher](docs/images/home.png) | ![Chess](docs/images/chess.png) | ![Chords](docs/images/chords.png) | ![SimCity-alike](docs/images/simcity.png) |
| Launcher | Chess | Chords | City builder |

<sub>Rendered at 600x800 from the actual in-tree widget JS via the offscreen
host runner (`tools/kindle/build-berrry-js-runner.sh host`) — same files the
device runs.</sub>

**Status:** a personal project, used daily on real hardware, being opened up.
Expect sharp edges and expect to read code. Issues and PRs welcome.

---

An initial native **iPad / iPhone port** shares the Kindle engine and widget JS.
Build and capability details: [iOS port](docs/ios-berrry-os.md).

## Two hardware targets

Both are real and both run the same widget JS from
`vibe/android/eink/minimal_phone/`.

| | **Minimal Phone** (primary) | **Kindle** (port) |
| --- | --- | --- |
| Device | Minimal Phone MP series | Paperwhite 5 / KT5 / KT4 / PW4 |
| OS | Android 9+ (minSdk 28) | Lab126 Linux, jailbroken |
| Runtime | C NativeActivity + JavaScriptCore | Static ARM binary + QuickJS |
| Display | `ANativeWindow`, 600x800 | `/dev/fb0` + `eips`, 1236x1648 |
| Input | Physical QWERTY + touch | evdev touch + on-screen keyboard |
| Install | APK (can be the launcher) | KUAL extension under `/mnt/us` |
| Coverage | everything | ~34 apps; capability-gated |

The Kindle port is genuinely working — persistent launcher, real touch, state
persistence, a PTY terminal, and an Alpine userland that can host Codex and
Claude Code. What it does not have: telephony, SMS, camera, GPS, audio,
WebView/browser, maps, or any Android content provider. HTTP works only where
`curl` is available. Apps declare what they need and the launcher hides the
rest via `env.capabilities`. Details and the full milestone log:
[`docs/kindle-berrry-os.md`](docs/kindle-berrry-os.md).

Widgets are written once. If yours only uses `ctx` drawing, `env.state`,
`env.hitZone`, and timers, it already runs on both. Adding a third device means
writing a host that satisfies the widget contract — not porting the C, which
the two existing hosts don't share anyway. See
[`docs/porting.md`](docs/porting.md).

## Install on a phone without building

```sh
curl -fsSL https://github.com/Strawberry-Computer/berrry-os/releases/latest/download/install-berrry.sh -o install-berrry.sh
sh install-berrry.sh                    # APK + all the apps
sh install-berrry.sh --with-bootstrap   # + the userland Terminal/agents need
```

Needs `adb` and USB debugging; no SDK, no NDK. Note that an APK on its own is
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
git clone git@github.com:Strawberry-Computer/berrry-os.git && cd berrry-os
sh tools/kindle/build-berrry-js-runner.sh host     # needs cc + curl (fetches QuickJS)

P=vibe/android/eink/minimal_phone
./tools/kindle/artifacts/berrry-js-runner-host \
  --stdlib $P/lib/_stdlib.js --module-root $P --data-root vibe/data \
  --w 600 --h 800 --out-pgm chess.pgm \
  $P/apps/games/board/chess@full/index.js
```

Now edit `$P/apps/games/board/chess@full/index.js`, re-run, diff the image.
That is the whole authoring loop. The screenshots above were made this way.

Caveats: this is the QuickJS host, so Android-only APIs (JNI, WebView,
telephony, content providers) are absent, and the bundled font is ASCII-only,
so a widget leaning on Unicode glyphs will show `?` here and render fine on
device. It also gets you `--tap`, `--swipe`, `--drag`, and `--dump-zones` for
driving input headlessly.

For an Android-exact render there is `vibe-testbed`, which runs the real C
renderer against JavaScriptCore — but JSC is a prebuilt Android `.so`, so that
one builds on the device (or an ARM Linux box), not on your laptop:

```sh
bash scripts/setup-jsc.sh          # JavaScriptCore (npm)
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
bash scripts/setup-jsc.sh      # third_party/jsc/ (gitignored)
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
[`vibe/docs/on-device-native-build.md`](vibe/docs/on-device-native-build.md).

## Build for the Kindle

Requires a jailbroken device (SpringBreak) with KUAL and USBNetLite. The repo
drives the community tooling; it does not bundle it.

```sh
tools/kindle/prepare-springbreak.sh        # stage jailbreak + hello-world
tools/kindle/prepare-community-tools.sh    # KUAL/PEKI, MRPI, KTerm, USBNetLite
tools/kindle/build-berrry-js-runner.sh     # QuickJS + renderer -> ARM binary
tools/kindle/install-berrry-os-usbnet.sh   # install the extension over USBNet
```

`build-berrry-js-runner.sh host` renders on your Mac/Linux box instead, for
smoke tests. Start with [`tools/kindle/README.md`](tools/kindle/README.md).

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

Drop it at `vibe/android/eink/minimal_phone/apps/tools/counter@full/index.js`
and it becomes the spec `app.counter@full()`. `env.state` persists to disk.
`drawHeader`, `drawButton`, `centerText`, `initState`, `FONT` come from an
auto-loaded standard library.

Widgets compose: a parent calls `env.render(spec, {x, y, w, h, params})` to
draw a child inline, each instance with its own state.

Start here:

- [`CLAUDE.md`](CLAUDE.md) — the full runtime reference. Written for a coding
  agent; also the best human document in the repo. Point your agent at it.
- [`docs/design-system.md`](docs/design-system.md) — the e-ink visual language.
- [`docs/apps-and-documents.md`](docs/apps-and-documents.md) — composition model.
- [`docs/input-event-system.md`](docs/input-event-system.md) — input, gestures,
  keyboard focus.
- [`docs/inline-widgets.md`](docs/inline-widgets.md) — how a program in the
  terminal pops up a real widget and reads the answer back.

## How it fits together

A C host owns pixels, input, and the JS engine. Everything above that line is
JavaScript you can edit while it runs.

```
   widgets/apps  (JS)   ~150 files, one index.js each
   _stdlib.js    (JS)   auto-loaded helpers: FONT, drawHeader, pageList
  --------------------  ctx (drawing) + env (state, input, system)
   JS engine     (C)    JavaScriptCore on Android / QuickJS on Kindle
   framebuffer   (C)    software raster, stb_truetype for text
   presentation  (C)    ANativeWindow    / /dev/fb0 + eips
   input         (C)    Android keycodes / evdev
   main loop     (C)    ALooper          / poll(), dirty-render only
```

Nothing re-renders unless something marks the screen dirty — required on a
panel with a ~200ms refresh, and the reason a static widget costs nothing.

What transfers between devices is the widget contract, which is why the
Kindle port inherited the whole app catalog by reimplementing ~11k lines of
host rather than porting the Android one. That QuickJS engine now lives in
`engine/` and is shared by the Kindle and iOS hosts, and by Android when it is
on Android, where it is the default build; the older JavaScriptCore stack is
still available as `make ndk ENGINE=jsc` ([`docs/architecture.md`](docs/architecture.md)).
Widgets ask `env.capabilities` what exists and degrade when something is
missing. [`docs/porting.md`](docs/porting.md) is the architecture and
capability reference; [`docs/native-vs-js-split.md`](docs/native-vs-js-split.md)
covers what stayed in C and why.

## Designing for e-ink

The screen is 600x800 grayscale with a ~200ms full refresh. This shapes
everything:

- Black on white. Gray is decoration, never information.
- Page, don't scroll — continuous scrolling smears.
- No animation, no gradients, no shadows.
- 2px rules, 3px icon strokes; 1px lines vanish.
- 72px minimum touch targets, 14px minimum text.

## Agents on the device

This is the part that makes it a hobby *computer* rather than a gadget. The
terminal app runs a real PTY into a Termux-style Linux userland at
`/data/data/com.vibe.os/files/usr/`, with bash, git, clang, node, ripgrep, jq,
tmux, and gh. Claude Code, Codex CLI and Vercel Fx run there, against this repo,
editing the UI of the device they're running on.

None ships an Android binary, so each needed work:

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
python3 scripts/vibe-data location get
python3 scripts/vibe-data contacts list --search alice --limit 20
```

Claude Code and Codex are third-party tools under their own terms; this repo
contains only the hosting shims. See [NOTICE.md](NOTICE.md).

## Security, honestly

Read this before installing it on a phone with your real SIM in it.

- **Widget JS is not sandboxed.** It gets filesystem access, HTTP, a PTY, and
  JNI. Installing a widget is running arbitrary code as the app.
- **The app requests a lot.** SMS (read/write/send), contacts, calendar, call
  log, fine location, camera, microphone, and `MANAGE_EXTERNAL_STORAGE`. It is
  designed to be your launcher and phone app, so it asks for what those do.
- **The CLI bridge is a file trigger on shared storage.** `scripts/vibe-data`
  works by writing `/sdcard/berry-os/vibe/claude-query.json`. Any app with
  storage access can write that file and drive the same providers.
- **`targetSdk` is 28**, deliberately, to keep older platform behavior. That
  means it opts out of newer Android storage and permission hardening.

None of this is accidental, but none of it is hardened either. Treat a device
running Berrry OS as a device you have handed the keys to.

## Repo layout

```
app/jni/            C core: renderer, JSC bridge, input, terminal, JNI
app/java/           the few Java shims Android forces (WebView, camera, SMS)
vibe/android/eink/minimal_phone/
  apps/             ~78 apps, by category
  widgets/ controls/  composable pieces
  lib/_stdlib.js    auto-loaded standard library
  services/         background services (agent bridge)
  data/providers/   location, contacts, sms, calendar providers
tools/kindle/       Kindle port: QuickJS runner, installers, host smokes
testbed/            offscreen render harness + fonts
scripts/            build, deploy, debug, data tooling
docs/               design notes and porting logs
```

## Contributing

Small and pragmatic: no CLA, no template. Useful things to send are new
widgets, Kindle capability parity, and Linux build fixes for the `Makefile`.

The one scripted regression test is `bash scripts/test-gestures.sh` (it guards
a one-finger-one-page-turn bug that shipped twice). Everything else is manual:
deploy, screenshot, read logcat. `vibe-testbed` is the fast path for anything
visual.

## Naming

The product is **Berrry OS** — three r's. You will also run into `vibe` and
`berry` (two r's) in places where the name is baked into an identifier that
can't be changed without breaking installed devices:

| You'll see | Where | Why it stays |
| --- | --- | --- |
| `com.vibe.os` | Android package, `/data/data/…` | Renaming orphans app data on every device |
| `/sdcard/berry-os` | on-device repo + `VIBE_ROOT` | Hardcoded in `app/jni/paths.h`; a rename needs a migration |
| `vibe/` | widget tree, scripts, `vibe-data`, `vibe-testbed` | Path-level churn across the whole tree |
| `vibe://` | terminal widget DSL | Compat alias; **`berrry://` is the preferred scheme** |

Prose, docs, and anything user-visible say Berrry OS. Identifiers are being
left alone until there's a reason worth a migration for.

## License

MIT — see [LICENSE](LICENSE). Third-party components, including
JavaScriptCore, QuickJS, stb, and the fonts, keep their own licenses; see
[NOTICE.md](NOTICE.md).
