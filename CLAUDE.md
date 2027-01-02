# CLAUDE.md

This file is the source of truth for every coding agent working in this repository (Claude Code, Codex, Antigravity, ...). `AGENTS.md` only points here: add rules to this file, not to that one.

## Response Style

Default to **ASCII TL;DR**: short, plain-text, no headers or emoji unless asked. Lead with the answer or the diff; skip preamble and trailing summaries. For comparisons/layouts, inline ASCII mockups beat structured selectors (the on-device preview pane is tiny).

## What This Is

Berrry OS — a native canvas-based widget OS. Primary target: the Minimal Phone (600×800 e-ink, QWERTY keyboard, touchscreen). The same widget tree also runs on Android touch phones (LCD, e.g. the 1084×2412 A142, same APK), iPad/iPhone, a jailbroken Kindle (e-ink), the Mac, a bare-metal PC and (early) the browser; README.md "Targets" has the table. One C engine with QuickJS for JS widget execution, stb_truetype for fonts, direct pixel buffer rendering; on Android it is a C NativeActivity with a thin Java layer (`hosts/android/java/`: WebView, services, receivers). No Gradle. E-ink and LCD panels behave differently: see "Panel Design Guidelines" below.

## Building Berrry OS apps

When the user asks to build an app in this repository, they mean a **Berrry OS QuickJS canvas widget** — **never** a standalone web app, Node/Python server, or SQLite database app. Personal apps go under `os/apps/user/<name>@full/index.js`; apps that ship with Berrry OS go in their category under `os/apps/`. Read `.agents/skills/berrry-app/SKILL.md` before writing a new app.

## Two Hardware Targets

Everything below this section describes the **Android / Minimal Phone** runtime, which is the primary target and the one you're almost always working on. But there is a second working target, and it runs the same widget JS:

| | Minimal Phone (primary) | Kindle (port) |
| --- | --- | --- |
| OS | Android 8.1+, minSdk 27, targetSdk 28 | Lab126 Linux, jailbroken (SpringBreak) |
| Runtime | C NativeActivity + QuickJS | static ARM binary + QuickJS |
| Display | `ANativeWindow`, 600×800 | `/dev/fb0` + `eips`, 1236×1648 |
| Input | physical QWERTY + touch | evdev touch + Berrry-owned JS keyboard |
| Install | APK | KUAL extension under `/mnt/us` |
| Coverage | everything | ~34 apps, capability-gated |

Consequences when writing or changing a widget:

- **Don't assume 600×800.** Size layouts from `env.w`/`env.h` and from type metrics, not from screen constants. The Kindle runner is 1236×1648 at a different DPI.
- **Don't assume Android.** The Kindle runner has no `env.jni`, no WebView, no network/`env.http`, no audio, no content providers, no telephony. It does have `ctx` drawing, `env.state`, `env.hitZone`, timers, fs read/write, child composition, route/back, and a PTY.
- **Feature-detect via `env.capabilities`.** The Kindle runner sets it; Android does not, so `env.capabilities` being absent means "assume the Android reference runtime". Check the capability, don't sniff the platform.
- A widget that only uses `ctx`, `env.state`, `env.hitZone`, and timers is portable for free. Reach for Android-only APIs deliberately, and degrade rather than crash when they're missing.

The Kindle port has its own toolchain under `hosts/kindle/` (host-side smoke renders, USBNet installers, `build-berrry-js-runner.sh`, which builds the QuickJS runner from `engine/`). Full status, capability matrix, and milestone log: `docs/kindle-berrry-os.md`. Design gaps still open: `docs/kindle-design-needed.md`.

**One engine everywhere.** `engine/*.c` (~10k lines, QuickJS) is the shared engine core that Kindle (`hosts/kindle/kindle.c`), iOS (`hosts/ios/Runtime.m`) and Android (`hosts/android/jni/host_android.c`, with `jni_bridge_qjs.c` for `env.jni`) each host through the `BerrryHost` table in `engine/berrry_host.h`. The old Android-only JavaScriptCore stack (`main.c` + `jsc_bridge.c` + `renderer.c`) was deleted in October 2026; `scripts/setup-jsc.sh` survives only for the JS benchmarks (`tools/android/js-bench-android.sh`, `hosts/ios/JSBench`). Adding a `ctx` or `env` method in `engine/` adds it on every host; a host-only method (in `host_android.c`, `Runtime.m`, `kindle.c`) must be gated behind a capability. Input policy lives in the JS kernel `lib/_runtime.js`. Never add `#ifdef <host>` to `engine/*.c`: add a `BerrryHost` hook with a NULL default instead. JS on a host's main thread is caught by `berrry_check_off_main` (`BerrryHost.on_main_thread`; aborts with `BERRRY_ASSERT_OFF_MAIN=1`, on in iOS Debug and the Android harness). Layers, the native-vs-JS rule, the host contract and the file map: `docs/architecture.md`. Capability vocabulary and the porting ladder: `docs/porting.md`.

## iOS port

`hosts/ios/` is a host of the shared engine (`engine/`, listed in
`hosts/ios/project.yml` at -O2): `Runtime.m` fills the `BerrryHost` table; it
does not implement another widget contract. Build with
`scripts/build-ios.sh iphonesimulator CODE_SIGN_IDENTITY=-`. UIKit supplies
display/input and NSURLSession supplies HTTP. The generated Xcode project comes
from `hosts/ios/project.yml`. iOS has no PTY/Android providers; gate apps using
`env.capabilities`. Widget JS runs on its own thread, never on main (UIKit,
the display link and the Core Animation present stay there);
`BERRRY_JS_THREAD=0` puts it back on main for A/B. That rule holds on every
host (`docs/threading.md`): Android runs JS on a thread off the
NativeActivity glue thread (`setprop debug.vibe.js_thread 0` for A/B), the
Kindle service runs its poll loop off main, and terminal work (PTY drain, iOS
`TerminalSession`) never runs on main either. Setup, limits, and test commands: `docs/ios-berrry-os.md`.

**One app as its own app (Mac + iOS).** `release/apps/<id>.json` (name, bundle id, root spec, features) makes any app a separate product, e.g. Berrry Wine (`com.berrry.wine`):
- `scripts/build-app.sh <id> mac|iphoneos|iphonesimulator` builds it. It bundles only the app's file closure, opens straight into the root, keeps its data in its own container, and never edits `hosts/ios/project.yml`.
- `scripts/release-mac.sh <id|os>` signs with Developer ID; it notarizes only when `BERRRY_NOTARY_PROFILE` is set.
- `scripts/release-ios-testflight.sh <id|os>` archives and exports, then uploads with an App Store Connect API key from `BERRRY_ASC_*`.

Format, owner actions and Store readiness: `docs/standalone-apps.md`.

## Project-Level Files

`README.md` is the human-facing entry point (both targets, testbed-first quickstart, security posture). `LICENSE` is MIT. `NOTICE.md` tracks third-party components — **when you add or upgrade a dependency, a vendored file, a fetched binary, or a font, add it to NOTICE.md in the same change.** One constraint worth remembering: Claude Code itself is not redistributable (only the hosting shims in `agents/claude-node/` are ours).

## Normal mode, Dev mode and Rescue (Android)

Full design: `docs/security-modes.md`.

**Where the code lives depends on the mode.** The mode is stored in `/data/data/com.vibe.os/files/mode`.

- **Dev**: `/sdcard/berry-os`. Everything in this file that says `/sdcard/berry-os` assumes Dev.
- **Normal**: the app-private copy `/data/data/com.vibe.os/files/berry-os`. That copy holds the repo, `$HOME`, the terminal cwd, the code tree, state and data. No other app can write it, and adb cannot write it either.
- **Kindle and iOS** always behave as Dev.
- **Installs from before modes existed** stay Dev silently. A fresh install shows a chooser that recommends Normal.

**Gates.** Normal hides `dev/*` widgets, `env._tb*` and verbose logging. It ignores the `/sdcard` trigger files (`claude-query.json`, `testbed.json`, `term_dump_req`) and the staged loader `.so`. The LAN bridge is loopback-only.

**Checking the mode and paths:**

- C: `berrry_host_dev_mode()` and `berrry_verbose_logs()` from `engine/boot.h`.
- JS: `env.system.devMode` (absent = Dev), or the stdlib's `devMode(env)` and `verboseLogs(env)`.
- Paths: `vibe_home()`, `vibe_root()`, `PLATFORM_DIR` etc. from `hosts/android/jni/paths.h`, and `VIBE_ROOT`/`VIBE_HOME` in the stdlib. Never hardcode `/sdcard/berry-os` in new code.

**Rescue** is a ctx-only JS app compiled into the binary, so nothing on disk can break it. It is `engine/rescue/rescue.js`, turned into `engine/rescue_js.h` by `sh scripts/gen-rescue.sh`: rerun the script after editing it, and after big `_runtime.js` changes.

It opens in four ways:
- after 3 unhealthy starts within 2 minutes (a start counts as healthy after 60 s with no top-level JS error)
- when the code tree fails to load
- from `am start ... --ez rescue true` or `berrry://rescue`
- from Settings > "Mode · Rescue"

Its actions are: start, roll back to the last-good commit (stashing first), reset to the shipped `assets/payload.tar`, switch mode (copies the home across), a plain `/system/bin/sh` terminal, and save logs. To review the screens, render them with `berrry-js-runner --rescue rescue|choose [--rescue-info JSON]`.

## Development Flows

There are two distinct development environments:

### Desktop (Mac via adb)

Build the native C app, push widget JS files, and debug via adb. Used for C code changes, full rebuilds, and bulk widget pushes.

**On-device (Claude Code running on the Minimal Phone itself):**
Widget JS files live under `/sdcard/berry-os/os/`. Writing/editing files there is instant — hot reload picks up changes automatically via inotify. No build step needed for JS widget changes. Do NOT run `make push` or adb commands when on-device.

**From a dev machine (macOS/Linux with adb):**
```bash
make ndk                    # Build native .so via ndk-build (shared engine/ + hosts/android/jni/host_android.c on QuickJS)
make apk                    # Package APK (includes ndk step)
make install                # Build + install on device
make push                   # Push os/ to /sdcard/berry-os/os, Dev mode only (adb copy: leaves the device repo dirty)
make sync-device            # git way: device repo `git pull --ff-only origin main` via terminal.run (DRY=1 = checks only)
make run                    # install + push + launch app
make clean                  # Clean build artifacts
```

Every device target takes `DEV=mp01|a142` (serial from `tools/devices.env`), else `$ANDROID_SERIAL`, else the only attached device; with two or more attached and none chosen it stops and lists them. `make sync-device` refuses when this checkout's HEAD is not on `origin/main` (it prints what to push and never pushes), when the device repo has modified tracked files (prints them: `make push` leaves exactly these), or when the device repo is not on `main`; it prints `old -> new`. `DEVICE_REPO=` overrides the repo dir (default: terminal.run's cwd, the mode's home). A Normal-mode phone refuses terminal.run, so it cannot be synced this way.

Requires: Android SDK at `~/Library/Android/sdk`, NDK 28.0.13004108, build-tools 35.0.1, platform android-34.

**Loader build** (for on-device hot .so reload):
```bash
make loader-install         # Build + install loader APK (one-time)
make loader-push-so         # Build .so, stop app, push+touch staged .so, start, wait for "Copy succeeded" + BCP
make loader-run             # Full: install + push .so + push widgets + launch
```
`make loader-push-so DEV=mp01` is the whole native edit loop: it force-stops the app, clears logcat, pushes and `touch`es `/sdcard/berry-os/vibe/lib/libvibe_real.so`, starts the app, polls logcat (up to 30 s) for `VibeLoader: Copy succeeded`, then runs `vibe-data wait`. No copy line means the loader APK is not installed (it prints how to check), or the phone is in Normal mode (it says so).
The loader APK uses `libvibe_loader.so` which dlopen's `libvibe_real.so` from the app's data dir. See `docs/on-device-native-build.md` for details.

**A pushed `.so` does nothing unless the LOADER APK is the one installed.** A phone that took a release build (`make apk-release` via `scripts/release.sh --box`) is running a plain APK with `libvibe.so` baked into it: `make loader-push-so` then writes to `/sdcard/berry-os/vibe/lib/libvibe_real.so` where nothing reads it, the app keeps running the old native code, and every symptom looks like "my C change had no effect". Checks and workarounds:

```bash
adb shell dumpsys package com.vibe.os | grep versionCode   # release builds: git rev-count (e.g. 1091)
adb shell ls /data/app/*/com.vibe.os-*/lib/arm64/          # libvibe.so = plain APK, libvibe_loader.so = loader
adb logcat -d | grep VibeLoader                            # loader logs "Copying from staging" / "Loaded real .so"
```

`adb install -r build/vibe-os-loader.apk` over a release build fails with `INSTALL_FAILED_VERSION_DOWNGRADE` (the dev APKs hardcode versionCode 1). Both are signed with the same debug keystore, so the only obstacle is the number — build the loader with a higher one and it installs over the release without touching app data:

```bash
make loader-apk VERSION_CODE=1092 VERSION_NAME=dev-loader && adb install -r build/vibe-os-loader.apk
adb shell am start -n com.vibe.os/com.vibe.os.VibeNativeActivity
```

The loader manifest is **derived from the real one** by `make loader-manifest` (only `android:value="vibe"` -> `"vibe_loader"`), and the loader APK bundles the same `classes.dex`, so it runs `com.vibe.os.VibeNativeActivity` with the same permissions, services and `windowSoftInputMode="adjustResize"` as the release build. It used to ship a hand-maintained `AndroidManifest-loader.xml` with stock `android.app.NativeActivity` and `hasCode="false"`; that drifted (24 missing permissions, no services, no Java) and silently killed the soft-keyboard bridge on keyboard-less devices — don't reintroduce it. Do NOT uninstall to get around a signature/downgrade error — `/data/data/com.vibe.os/files/` holds the whole on-device userland (bootstrap `$PREFIX`, claude-node, ssh keys, `CODEX_HOME`) and it goes with it.

**Device ids live in `tools/devices.env`** (gitignored; template `tools/devices.env.example`): `MP01_SERIAL`, `A142_SERIAL`, `IPAD_UDID`, `IPHONE_UDID`, `IOS_SIM_UDID`, `APPLE_TEAM`, `KINDLE_USBNET_KINDLE_IP`. Scripts load it through `tools/devices.sh` (an exported variable wins; the file is parsed, not executed), `scripts/build-ios.sh` feeds `APPLE_TEAM` to `hosts/ios/project.yml`, and docs write `$MP01_SERIAL` etc. In a shell: `set -a; . tools/devices.env; set +a`, then `adb -s "$MP01_SERIAL" ...`.

**Multi-device desk (two Androids + a Kindle).** With more than one phone attached, every `adb` call needs `-s <serial>` (or `export ANDROID_SERIAL=...`); a bare `adb shell` errors with "more than one device". Known serials: `$MP01_SERIAL` = Minimal Phone (600×800, hardware QWERTY), `$A142_SERIAL` = Nothing A142 (1084×2412, touch-only, Gboard; first launch of each provider app shows a runtime-permission dialog — that's expected, not a bug). The Kindle is reached over USBNet (`hosts/kindle/ssh-kindle-usbnet.sh '<cmd>'`, `root@192.168.15.244`); if `ifconfig` shows the `en12` link `inactive` the Kindle is asleep — wake it, nothing on the Mac side is broken. Gotchas met in practice:

- **Stale staged `.so`:** `make loader-push-so` handles all of this; by hand: the loader copies `/sdcard/berry-os/vibe/lib/libvibe_real.so` at process start. After `make ndk` push `build/libs/arm64-v8a/libvibe.so` to that path *and* `am force-stop com.vibe.os`, then relaunch; check `logcat | grep VibeLoader` for "Copying from staging". Otherwise you test yesterday's native code. The loader only copies when the staged file is *newer* than its private copy, and `adb push` keeps the Mac file's mtime, so follow the push with `adb shell touch /sdcard/berry-os/vibe/lib/libvibe_real.so` or an A/B can silently run the old build.
- **Launching a widget directly:** `adb -s S shell "am start -n com.vibe.os/.VibeNativeActivity --es navigate 'app.foo@full()'"` — the whole remote command must be double-quoted or the `()` breaks the remote shell.
- **`adb` eats stdin in loops:** `while read spec; do adb shell ...; done < apps.txt` runs once. Use `for spec in $(cat apps.txt)` or `adb ... </dev/null`.
- **Host review of one widget:** `hosts/kindle/render-app-host.sh app.foo@full` (Kindle size; `BERRRY_RENDER_W/H` for 600×800 or 1084×2412) resolves `app.*` specs under `apps/` and `dev/`; other entities under `widgets/`/`controls/`/`dev/`. It is the fastest way to check a layout at all three geometries before touching a device.
- **Sweeping every app:** the 50-spec list plus the per-device screenshot loop and the Kindle per-app render loop (`$BIN --stdlib $ROOT/lib/_stdlib.js --module-root $ROOT --w 1236 --h 1648 --out-pgm out.pgm --state st.json <widget>/index.js`, `ROOT=/mnt/us/extensions/berrry-os`) are the fastest way to find layout regressions; build contact sheets with `magick montage` and **look at them yourself** (the model can read PNGs) before asking Gemini for pixel measurements. Game apps live one level deeper (`apps/games/<sub>/<name>@full`) — don't forget them when globbing.
- **Pinch, multi-touch and held drags: `tools/android/touch.mjs`.** `adb shell input` is one finger (`motionevent` has no POINTER_DOWN, ~100ms per call) and `sendevent` to `/dev/input/event*` is SELinux-denied on user builds. The stock `/system/bin/uinput` tool is allowed: the script registers a virtual multi-touch screen through it and plays raw evdev frames at ~120 Hz, so apps see real fingers. `touch.mjs pinch 542 1300 200 800 --vertical` (spread = zoom in), `touch.mjs drag 300 1300 700 1300 --hold-ms 1500 --shot mid.png` (screenshot while the finger is still down: the only way to see a live page slide), `--dump` prints the JSON. Device from `ANDROID_SERIAL`/`-s`, axis range from `wm size`; nothing installed. Verified on the A142 (Android 15). Devices without `/system/bin/uinput` (Android 8.1, e.g. the Nexus 5X userdebug build) fall back to writing the touchscreen's `/dev/input/event*` directly through a tiny NDK player (`tools/android/evplay.c`, built and pushed on first use; adb shell must be in the `input` group).
- **Verifying the three keyboard paths:** MP01 hardware keys = `adb shell input text foo` / `input keyevent KEYCODE_ENTER` (arrives exactly as typed). A142 Gboard = tap the app's text field first (Escape/Back with nothing focused pops the whole screen, and a stray tap can land in another app), then tap Gboard keys by position; `input text` with Gboard up delivers every character *twice* — that is an injection artifact, real Gboard taps arrive once, so judge doubled text by tapping keys, not by `input text`. Kindle overlay keyboard = host runner `--hit-seq "field_id,kbd:a,kbd:b"` (`--dump-zones` lists the `kbd:*` zones). A typing app must survive all three: managed `drawTextField` fields + `env.system.keyboardInset` for the soft-keyboard hosts, plain key events for the hardware one.
- **Storage view lost after an APK update:** after the 1240 loader install, MP01's app could no longer `lstat /storage/emulated` (ENOENT inside the app; `adb shell` still sees it), so `git` reported "dubious ownership" (`safe.directory` can't be resolved) and `claude` died in node's realpath. Restarting the app didn't fix it; toggling the grant did: `appops set com.vibe.os MANAGE_EXTERNAL_STORAGE deny`, then `allow` (package and `--uid`), then force-stop and relaunch.
- **Screenshots via Gemini:** the `gemini` CLI is dead (`IneligibleTierError`); use the OpenRouter recipe in "Image Analysis with Bounding Boxes" below.

**Helper scripts** (`scripts/`):
- `./scripts/run.sh` — build + deploy + screenshot in one step
- `./scripts/screenshot.sh [output_path]` — pull screenshot from device
- `bash scripts/logs.sh [count]` — show recent app/crash logs (Vibe/native crash filters)
- `bash scripts/crash-report.sh` — save a timestamped crash report under `vibe/data/debug/`
- `./scripts/push-widget.sh [filename]` — push one or all widget JS files
- `./scripts/build-native.sh` — compile `libvibe_real.so` on-device (needs clang in bootstrap; fetches the QuickJS tarball on first run)

**Crash/debug workflow:**
```bash
bash scripts/crash-report.sh --clear # clear main/crash/system buffers
# reproduce the crash
bash scripts/crash-report.sh         # save filtered report to vibe/data/debug/
bash scripts/logs.sh 120             # quick recent view
bash scripts/crash-report.sh --live  # stream matching logs while reproducing
```

`crash-report.sh` auto-detects on-device vs desktop adb. On-device it calls
`logcat` directly; from a dev machine it uses `adb logcat`. It reads `main`,
`crash`, and `system` buffers so native `SIGSEGV`/abort/tombstone context is not
missed. For JS/widget failures, start with `scripts/build-testbed.sh --run
<spec>` when possible: the testbed renders a widget offscreen with sandboxed
state, which is faster and safer than crashing the live app.

### On-Device (Claude Code in terminal)

Edit widget JS files directly on the phone via the terminal app. The on-device git repo lives at `/sdcard/berry-os/` with widget files in `os/`. File saves trigger hot reload via inotify. Do NOT run `make push` or adb commands when on-device.

**Key difference:** On-device, the repo root is `/sdcard/berry-os/` so paths like `os/apps/` resolve correctly. The C app reads from `/sdcard/berry-os/vibe/` (defined in `hosts/android/jni/paths.h` as `VIBE_ROOT`).

**How to check environment:** If `/sdcard/berry-os/os/` exists and `$PREFIX` (`/data/data/com.vibe.os/files/usr`) is set, you're on-device. If not, use the make/adb workflow.

**Running Claude Code on-device:** Claude Code ships no Android binary and its npm tarball no longer bundles `cli.js`. The current path, documented in `docs/claude-code-on-device.md`: unpack the JS bundle out of the official `linux-arm64` ELF (`scripts/unpack-claude.js`) and run it under bionic Node with a pure-JS `Bun.*` shim (`agents/claude-node/{cli.js,launch.cjs,bun-shim.js}`, run by the tracked wrapper `agents/claude-node/claude`). Shell policy is tracked, not native: `agents/shell/bashrc.sh` (env, prompt, `claude()`, codex proxy) is sourced by one `# berrry-rc` line Terminal adds to `~/.bashrc`, and `pty_android.c` only writes `$PREFIX/bin/{claude,codex}` stubs that exec the `agents/` wrappers; change the scripts, not the C. Bionic Node gets per-UID `SO_MARK` socket tagging, so network works — unlike the older raw-ELF-under-glibc path (still in the doc as an offline-only fallback). That route ends at 2.1.337 (2.1.339+ is Bun AOT machine code, no JS); for later versions `scripts/install-claude-musl.sh` installs the official `linux-arm64-musl` binary as `claude-musl` (`--default` makes Terminal's regenerated `claude` run it; `CLAUDE_NODE=1` = node), run through a patched musl loader and the codex loopback proxy (`docs/claude-musl-on-device.md`; verified on MP01 with 2.1.341, the default there since December 2026). The shell you land in is `/data/data/com.vibe.os/files/usr/bin/bash` — native Android with a Termux-style prefix at `/data/data/com.vibe.os/files/usr/`. `$HOME` is aliased to `/sdcard/berry-os/`; the real bionic home (writable, supports `0600` for ssh keys) is `/data/data/com.vibe.os/files/home/`. Git uses `~/.ssh/id_ed25519` there.

(The old proot/Debian fallback was removed in June 2026 — rootfs and proot binaries deleted from devices; do not reinstall. Tooling gaps are fixed by adding packages to the vibe-packages bootstrap build instead.)

**Running Codex CLI on-device:** `codex` also runs in the terminal. Unlike Claude it ships only a static `aarch64-musl` binary (no JS to re-host), so a wrapper (`agents/codex/codex` → `$PREFIX/bin/codex`) patches three Android breakages: `flock()` is ENOSYS on `/sdcard` FUSE (→ `CODEX_HOME` on ext4), musl has no DNS/fwmark (→ route through a bionic-node loopback CONNECT proxy, `agents/codex/codex-proxy.js`), and no findable CA store (→ `SSL_CERT_FILE`); it also passes `-c sandbox_mode="danger-full-access"` because Android blocks the bwrap sandbox helper (on-device only: the repo's `.codex/config.toml` no longer sets it). Install/upgrade with `scripts/install-codex.sh`; auth with `codex login --device-auth`. Full writeup: `docs/codex-on-device.md`.

**Running Fx on-device:** Vercel Fx (Zig) has no Android build. It is cross-built on the Mac with `hosts/kindle/build-fx-armv7.sh build-android`, against a copy of the Zig std patched to honor `HTTPS_PROXY` by opening a raw CONNECT tunnel under TLS (`hosts/kindle/fx-android-zig-std-proxy.patch`; Fx never reads proxy env, and std's own CONNECT path skips TLS). The binary is adb-pushed to `agents/fx/fx-aarch64` (git-ignored) and installed with `bash scripts/install-fx.sh`. The wrapper `agents/fx/fx` reuses the codex loopback proxy, sets `HOME` to the ext4 home for `~/.fx`, and turns off auto-upgrade. Writeup: `docs/fx-on-device.md`.

## Local recommendations and live music

User preference: present local recommendations in the existing full-screen widget, with a short prose answer and a terminal modal launcher. For live music, use the existing venue-fetch / build-schedule-day workflow in `data/source-registry/README.md`: fill venue data, inspect REGRESSED results, check aggregator leads, then build with `--write`. Fix missing or incorrect venue registry entries/handlers and rebuild; do not hand-patch schedule summaries. Use `app.schedule@full` with `combo=` (not `slug=`). Follow `docs/data-organization.md` for location, local date, captures, provenance, and verification. This preference applies to brief queries such as "live music today" too.

## Running inside Berrry on an iPad or iPhone

If `pwd` is under `/private/var/mobile/Containers/` you are an agent running inside the Berrry iOS app, in its checkout `Documents/berry-os`. iOS has no child processes: every command runs in-process, and most of this file's device workflow (adb, make, the testbed, `vibe-data`) does not apply.

- The app loads widgets from this checkout and reloads them the moment a file under `os/` changes, so the user sees your edit right away. Ask them to look; you cannot screenshot the screen.
- The shell is just-bash (a bash in JS): `$(...)`, `if`/`for`/`while`, functions, globs, `VAR=x cmd`, here-docs and scripts work, and it runs native commands by name with pipes. No job control (`fg`/`bg`/Ctrl-Z); `read` gets no terminal input. `BERRRY_TERMINAL_SHELL=legacy` brings back the old small parser.
- Available: `ls cat head tail wc cut grep egrep sed awk sort uniq tr diff find xargs tee cp mv rm mkdir touch stat du date env printf`, `rg`, `git` (libgit2's `lg2`: status, diff, log, add, commit, pull, `apply FILE`; no `diff --check`, no hooks), `js`, `node`, `ssh`/`scp` (libssh2; `~/.ssh/config`, `~/.ssh/known_hosts`, keys as git uses them; `ssh-keygen -t ed25519`; from an agent's Bash tool ssh is BatchMode: no prompts, so the host must be known and the key accepted), `sha256sum`/`sha1sum`/`sha512sum`/`md5sum`/`shasum -a N` (with `-c`), `sqlite3` (`sqlite3 db "SQL"`, `-json`/`-csv`/`-header`, dot commands), `patch` (`-pN -R --dry-run`), `zip -r`/`unzip` (`-l -d -o -p -t`), `nc` (connect, `-l`, `-z`, `-w`), `ping`, `dig`/`nslookup`/`host`, plus `curl`, `jaq` (a jq), `sd` and `hexyl` after `pkg install <name>`.
- Missing: `python`, and real processes (`&` jobs run inside the shell, not as processes).
- Syntax-check a widget with `js --check path/to/index.js` (QuickJS, the engine the app runs; nothing is executed). `js -e 'print(1+1)'` and `js file.js` run JavaScript.
- The checkout's deploy key is read-only: commit locally if useful, but `git push` fails. Say what changed so the user can bring it to a computer.

## First-Class Agent Support Design

For now this repo treats `CLAUDE.md` as the main agent-facing guide. The target design is one first-class Agent app with Claude Code and Codex as interchangeable providers, not two separate hardcoded apps.

```text
os/
├─ lib/
│  └─ _agents.js                  # provider descriptors: claude, codex
├─ apps/system/
│  ├─ agent@full/                 # unified session browser
│  ├─ claude@full/                # old app / compatibility alias
│  └─ terminal@full/              # consumes provider handoff
└─ services/
   └─ agent_bridge/               # future rename of claude_bridge

vibe/data/
├─ (hand-off: in memory, BCP terminal.handoff / _agents.handoff)
├─ agent-query.json               # future rename of claude-query.json
└─ agent-reply.json               # future rename of claude-reply.json
```

Handoff is JSON:

```json
{
  "provider": "codex",
  "action": "resume",
  "sessionId": "019eced9-effa-76b0-98e6-32231ec1bbf7",
  "prompt": "optional followup",
  "cwd": "/storage/emulated/0/berry-os",
  "ts": 1781580000000
}
```

Terminal live-tab tracking must be provider-scoped:

```text
old: sessionTabs[sessionId] = tab
new: sessionTabs[provider + ':' + sessionId] = tab
```

Provider behavior:

```text
Claude
  list sessions: scan .claude/projects/.../*.jsonl
  new session:   app mints uuid, runs claude --session-id <id> <prompt>
  resume:        claude --resume <id> <prompt>

Codex
  list sessions: query $CODEX_HOME/state_5.sqlite table threads
  new session:   run headless codex exec --json, parse thread.started.thread_id
  resume:        codex resume <id> <prompt>
```

Codex cannot be treated exactly like Claude because the CLI does not expose a documented `--session-id` equivalent. To create a new Codex session with a known id, use Codex itself to create a real persisted thread, then parse the generated id from JSONL:

```bash
codex exec --json --cd /storage/emulated/0/berry-os \
  "Initialize this session for later interactive resume. Do not modify files. Reply only: ready."

# first JSONL event:
# {"type":"thread.started","thread_id":"019eced9-effa-76b0-98e6-32231ec1bbf7"}

codex resume <id>
```

This has been proven by `scripts/codex-create-session-poc.sh`: it created a persisted Codex thread, parsed id `019eced9-effa-76b0-98e6-32231ec1bbf7` from `thread.started`, and confirmed the matching rollout file landed under `$CODEX_HOME/sessions/2026/06/16/`. SQLite remains useful for listing sessions and fallback lookup. Do not fake Codex DB rows for first-class support; write support code around Codex's own persisted session creation.

Migration order:

```text
1. Add lib/_agents.js with Claude + Codex descriptors.
2. Hand-off support in terminal@full (now in memory: lib/_agents.js handoff(), BCP terminal.handoff).
3. Change sessionTabs to provider:id keys.
4. Generalize app.claude UI into app.agent.
5. Implement Codex listSessions from state_5.sqlite threads.
6. Implement Codex + New using the POC flow.
7. Rename claude_bridge / vibe-data after behavior works.
```

**On-device CLI tools beyond the basics:** `jq`, `rg` (ripgrep), `fd`, `tree`, `tmux`, `make`, `gh`, `dig`/`nslookup`/`host`, `nc`/`netcat-openbsd` are all in `$PREFIX/bin/` (added June 2026). Add more by appending to `SEED_PACKAGES` in `scripts/box-bootstrap-pkgs.sh`, then rebuilding via `scripts/box-build-bootstrap.sh` (forks an Ascii Box, builds debs, repacks `bootstrap-aarch64.tar.gz`). Per-package build runs in a detached tmux session on the box so phone disconnects don't kill it. `scripts/build-bootstrap.sh` then assembles the tarball; supports both Linux (`dpkg-deb`) and macOS (`bsdtar`) hosts.

**On-device `grep`/`find` in the Bash tool (fixed in `agents/claude-node/launch.cjs`, September 2026):** Claude Code's shell snapshot shadows `grep`/`find` with functions that re-exec `$CLAUDE_CODE_EXECPATH` as the embedded `ugrep`/`bfs` applet. Under the re-hosted JS claude that path was `node`, so every bare `grep`/`find` failed with `ugrep: bad option: -G` / `bfs: bad option: -S`. `launch.cjs` now patches the bundle to export `$VIBE_CC_EXECPATH` (unset = empty) instead; the function then finds no executable (there is no `/sdcard/berry-os/.local/bin/claude`) and falls through to `command grep`/`command find`. A session started by an older launcher still has the bug: use `rg`/`fd` or `command grep`/`command find` there (`\grep` does not help; a backslash skips aliases, not functions).

No test suite. Testing is mostly manual: deploy to device, take screenshots, read logcat. Two scripted regression tests exist. `bash scripts/test-hotreload.sh` compiles `hotreload.c` into a harness and runs it on-device against real inotify (needs a Linux kernel, so not macOS; runs from `/data/local/tmp` and does not touch the installed app) — it guards new-widget-directory reload and watch-slot leaks. `bash scripts/test-gestures.sh` — it plays a drag-plus-fling timeline through `dev/testbed_runner@full` against the `app.gesturetest@full` fixture and checks that one finger causes exactly one page change (the bug that shipped twice). It needs the app running and works on-device or over adb. `bash scripts/test-layer-model.sh` builds the layer engine's portable half (`engine/layers/`: `layer_model.c` + `layer_cpu.c` + `layer_gpu_none.c` + `layer_scene.c`, no Android headers) on the Mac and checks declare / animate / hit-test / liveness / page swipe on the software compositor, the INK cadence, and a random-op fuzz asserting that the damage-limited composite is pixel-identical to a full redraw; `hosts/android/jni/layer_gpu.c` is the only part that needs Android. `bash hosts/kindle/layer-test.sh` checks the QuickJS side through the host runner (`dev/layertest@full`): API + capability, pixels, layer hit routing, stepped frame == fresh frame, damage on == off, VSYNC vs INK, partial refresh regions. `bash scripts/test-android-host.sh` runs the Android host (`hosts/android/jni/host_android.c`) on the Mac under ASan + UBSan, with stand-ins for JNI/WebView/net/inotify, and drives it like the loader (boot, tap, hardware key + IME typing, Back, claude-query bridge, testbed.json, the BCP control socket (uid check, auth, subscribe, testbed.render), hot reload, .so swap, exit); `HARNESS_W=1084 HARNESS_H=2412 HARNESS_DPI=420` for the A142 geometry. `HARNESS_PROPS='ro.product.manufacturer=Minimal'` fakes system props (here: the e-ink detection, so the run is INK). `vibe-testbed 'app.icontest@full()'` prints `icontest: translate PASS, child PASS`: `env.renderIcon` placed through `ctx.translate` and inside an embedded child must match the top-level pixels (the clip-vs-offset bug that cut search-strip icons to a sliver).

**Layer engine cadence and damage.** The engine runs one scene model at two clocks: `VSYNC` (animations interpolate, drags track the finger) and `INK` (every `to()`/patch/swipe settle lands in one frame, a drag leaves the page in place until release, GL repeat is off, C-initiated frames are throttled to `ink_frame_ms`). The host picks it from the panel, not the screen size: Kindle INK, iOS VSYNC, Android probes for e-ink once at startup (`android_panel_is_eink` in `host_android.c`: the Minimal refresh-service permission file, `/system/app/MiniEink`, or a manufacturer/brand/model/device prop containing minimal/onyx/boox) and logs `Layer cadence: ink|vsync (<why>)`; a host left at `AUTO` falls back to INK on 600x800. JS reads it with `env.layers.cadence()` (`"ink"`/`"vsync"`), the stdlib `layersAnimate(env)`, or `env.screen.eink`. What animates on VSYNC: `pageList` pages follow the finger (`pageSwipeInput` in `_stdlib.js`, used by `pageListInput`) and settle on release; nav push/pop slides (`layers_nav_transition`, from `navNext().slide` in `_runtime.js`; `BERRRY_NAV_SLIDE=0` turns it off, e.g. for one-shot screenshots). On INK the same gestures produce no frames while the finger is down and exactly one on release, and nav is a cut. `AUTO` without a host answer picks INK on a 600x800 panel. It also tracks damage: the rect the last frame changed, used by the software compositor to redraw only that rect and by INK to skip unchanged frames (and, next, to drive a partial e-ink refresh). `env.layers.stats()` reports `.cadence` and `.damage`. Debug overrides, read when the bridge is created (force-stop to apply): `setprop debug.vibe.layer_cadence ink|vsync` (wins over detection), `debug.vibe.layer_damage 0` (every frame full, for A/B), `debug.vibe.ink_frame_ms N`. The QuickJS engine (Kindle: INK + CPU compositor; iOS: VSYNC + Core Animation presenter) reads `BERRRY_LAYER_CADENCE=ink|vsync`, `BERRRY_LAYER_DAMAGE=0`, `BERRRY_INK_FRAME_MS=N` instead; `stats().compositor` is `"cpu"` or `"host"`.

## Architecture

**Rendering pipeline:** the engine (`engine/raster.c`, `engine/canvas.c`) writes pixels into the runner's RGBA framebuffer (`r->base`, sized from the window: 600×800 on the Minimal Phone) → `android_present()` in `hosts/android/jni/host_android.c` copies it to the `ANativeWindow` buffer (or the GL layer compositor presents it). Color format is ABGR (`0xFF000000 | (b<<16) | (g<<8) | r`). Event-driven: only re-renders when `pending_render` is set.

**Widget execution:** Each widget is a JS file using CommonJS: `module.exports = { init(env){}, onInput(events, env){}, render(ctx, env){}, destroy(env){} }`. The engine (`engine/modules.c`) wraps each file in `(function(module, exports, require) { ... })` before evaluating — this provides proper module scoping and enables `require()` for code sharing between widgets. The engine builds `ctx` (drawing API) and `env` (state, input, system info) objects, and calls widget functions. `render` receives `(ctx, env)`, while `init`/`destroy` receive only `(env)`. `onInput(events, env)` is optional, but preferred for ported widgets: it receives a batch of input objects, updates state/side effects, and returns `true` only when a render is needed. **`true` means "repaint", never "handled"** — an unclaimed Back/Escape pops the nav stack, so a widget that closes its own sub-view (menu, form, overlay, half-typed input) must return `claimed()` or it loses the screen along with the sub-view. A bare `true`/`false` never claims and never bubbles; return `{handled: false}` to decline explicitly so the event bubbles to the enclosing widget (and, for a key a focused child declines, to the nav top). A claim only counts when `onInput` returns it — returning `claimed()` from `render()` does nothing. When a foreground widget exports `onInput`, the native runner calls it before rendering and clears the input pulse, so `render()` should be treated as draw-only for that event path. Widgets without `onInput` keep the legacy render-time `env.input` behavior, but no shipped widget uses it any more: every app/widget/control consumes input in `onInput` (migrated September 2026 after render-time reads fired twice per tap on the Kindle runner). `tools/lint-render-input.sh` enforces this (exit 1 on any render-time `env.input.hit/key/text/swipe/drag/touch` or `handleBack(env)`; `--all` includes `dev/`, which is exempt; a deliberate draw gate is silenced with a trailing `// lint-render-input: allow`). Run it before committing a widget.

**Coordinate system:** Widgets draw in local coordinates (0,0 = top-left of their slot). The engine applies the runner's `draw_offset_x/y` (set per child in `engine/widgets.c`) to all drawing callbacks. Parent widgets call `env.render(spec, {x, y, w, h})` to compose children; coordinates are converted from parent-local to absolute automatically.

**Widget file layout:** Apps and widgets live under `os/` in a hierarchical directory tree:

```
apps/{category}/{name}@{size}[+features][__params]/index.js   → app.{name}@{size}(...)
widgets/{category}/{name}@{size}[...]/index.js                → {category}.{name}@{size}(...)
controls/{category}/{name}@{size}[...]/index.js               → {category}.{name}@{size}(...)
lib/_stdlib.js                                                 → loaded at init
dev/{name}@{size}/index.js                                     → dev tools
```

Directory names use `__` for params (converted to `()` in the spec) and `_` in multi-word names (resolved via a fixup table in `engine/modules.c`). E.g. directory `home_launcher@full+scroll__columns~int` → spec `app.home.launcher@full+scroll(columns~int)`.

**Widget spec format:** `{entity}.{name}@{size}+{features}({param~type})` — e.g. `app.weather@full()`, `display.clock@small(format~str)`. The spec is derived from the directory path by `engine/modules.c`, not from the filename. The `apps/` entity always gets the `app.` prefix; `widgets/` and `controls/` use their subcategory as prefix.

**Multi-instance widgets:** When `env.render(spec, {params: {...}})` is called with params, different params create separate widget instances, each with independent state. The instance key is `(spec, hash(params))`. No params = singleton (one per spec, the default). See `docs/apps-and-documents.md` for the full composition model. Never pass a fast-changing value (a query, a timestamp) as a param: each value mints an instance + state file (the agent-query leak). Proposal for explicit keys: `docs/instance-keys.md`.

**Research / plan data (food, map & schedule widgets):** Data-driven widgets like `app.food@full`, `app.schedule@full`, and `app.map@full` read curated JSON from `vibe/data/`, laid out in two tiers — rigid `sources/` (raw captures, keyed `date/city/hood/<full-host>/<query>.json`, never overwritten) and query-shaped `summary/<slug>/{meta,food,schedule,map,...}.json` (the human-facing answer, `meta.json` authoritative). Slugs lead with the date when day-bound, join places with `+`, append topic/audience as `__k-v`. When gathering intermediate research (venue lists, hours, event data), persist it under these paths — don't leave it only in chat. After updating local recommendation data, verify it through `scripts/vibe-data <provider> ...` when a provider exists, test-render the widget when practical, then show the user the updated full-screen widget using the terminal modal box DSL. Do not answer local food/map/schedule requests with only a prose list unless the widget/data pipeline is unavailable and you say why. Full spec: `docs/data-organization.md`. The widget path-resolution contract lives in the widget sources (`apps/internet/{food,schedule,map}@full/index.js`).

**Location for local plans:** From shell, use the running app's provider bridge: `node scripts/vibe-data location get` (or `--src gps|network|passive`). Do this before claiming only broad estimated location is available for requests like "live music today", nearby places, maps, weather, transit, or other local recommendations. Resolve "today", "tonight", and "tomorrow" in the location's local timezone, not UTC. Inside widgets, use `require('location')` from `os/providers/location/`. `get(env)` returns the freshest last-known GPS/network/passive fix; `getFresh(env)` actively requests a live GPS/network fix and upgrades when it lands. For any location-aware summary, record the origin in `meta.origin` with `lat/lon`, source/provider, accuracy, and timestamp. Follow the full capture/summary/provenance workflow in `docs/data-organization.md`.

**Showing local recommendation widgets:** For a completed local recommendation, emit a `+- berrry modal -+` box in the final answer with blank lines between every row, not a bare URL. Large/full widgets belong in the modal host. Example for a refreshed food summary:

```text
+- berrry modal ----------------+
| @ app.food@full               |
| ? date=2026-07-17             |
| ? slug=union-square__food-now |
+-------------------------------+
```

When sending this in a live agent response, omit the code fence and put a blank line between each box row so the terminal scanner sees raw column-0 rows.

**Nightlife date rule:** For bar/nightlife requests made after midnight but before local bar close (roughly 2am, with a practical buffer to 3am), treat "today", "tonight", and "now" as the still-active previous bar night. Example: 12:30am Thursday local time is operationally Wednesday night for Marina bar schedules, unless the user explicitly asks for Thursday.

**State management:** Four tiers, pick by lifetime + scope:

| API | Scope | Survives | Use for |
| --- | --- | --- | --- |
| `env.state` | per widget (auto-keyed by spec + params hash) | disk | persisted user data, app config, last-viewed item |
| `env.cache(key, [val])` | per widget (auto-namespaced) | hot reload (JS + .so); dies on process restart | mappings to live in-process resources (PTY tabs, http response caches, decoded blobs) |
| `env.scratch(key, [val])` | per widget | one render-loop pulse; dies on widget destroy / hot reload | press feedback, modal toggles, blink phase |
| local `var` in render | per call | nothing | trivial intra-frame |

`env.state` auto-saves as JSON to `state/{spec}.json` (singletons) or `state/{spec}/{params_hash}.json` (parameterized instances). When it is written is kernel policy (`lib/_runtime.js`, `stateDirty`/`stateDue`): a change marks the instance dirty and it is saved about 2s after the first unsaved change, and always before the instance is destroyed (and on iOS when the app backgrounds). `env.cache` accepts only JSON-serializable values (stringified into a C-side table); pass `null`/`undefined` as the value to delete. Both have the same call shape as `env.scratch`: `(key)` gets, `(key, val)` sets, `()` returns the whole object for the current widget. `env.cacheShared(...)` takes the same shape but reads/writes a single cross-widget namespace — use it when one widget needs to publish state another widget reads (e.g. terminal publishes `sessionTabs` for the claude session browser to consume).

**Hot reload:** inotify watches the platform directory (`/sdcard/berry-os/os/`). Editing any JS under it (a widget, `_stdlib.js`, `_runtime.js`) does one full QuickJS context reload (`reload_context` in `host_android.c`): stdlib, kernel and every widget re-evaluate; `env.state` (disk), the nav stack (route session), terminals and `env.cache` (loader-preserved block) survive, `env.scratch` and keyboard focus do not. Editing the native `.so` (via the loader) restarts the host on the preserved block, so PTYs and `env.cache` survive that too. Process restart wipes everything except `env.state`.

**New widget directories hot-reload like any other file (fixed; needs a native build).** `hotreload_check` now watches directories created or moved into a watched tree and reports the files already inside them, so `mkdir apps/tools/foo@full/` + writing `index.js` reloads immediately. Previously watches were installed only once at `hotreload_init`, so the new directory was never watched, writing `index.js` inside it fired **no inotify event at all**, and the widget stayed invisible with no error — the old workaround was to touch `lib/_stdlib.js` (any watched file would do; stdlib was convention, not mechanism). **A device running an older `.so` still has the old behavior**, so if a new widget doesn't appear, check the native build before debugging your JS. Regression test: `bash scripts/test-hotreload.sh` (runs on-device against real inotify; does not touch the installed app). `widget_rescan()` was never the problem — it already runs on every hot-reload batch. Remaining limit: the watch table grows on demand up to `HOTRELOAD_MAX_WATCHES` (16384; it was a fixed 512 until January 2027), and the kernel's `fs.inotify.max_user_watches` applies too; past either, directories get no watch and their edits are invisible. That case logs loudly — check logcat for `watch cap` before digging further.

**Icons:** Each app directory can contain an `icon.js` alongside `index.js` (e.g. `apps/internet/weather@full/icon.js`). It exports a single render function: `module.exports = function(ctx, env) { ... }`. Icons are loaded by `env.renderIcon(spec, {x, y, w, h})` and cached after first load. The home launcher calls `renderIcon` for each app tile.

**Navigation:** `env.navigate(spec)` pushes a widget spec onto the nav stack (8 screens including home; a 9th push is refused and logged). `env.back()` pops; Back at home does nothing. Requests are queued and applied in order after the current call returns. A covered screen keeps its instance (no re-init when you come back); a popped parameterized screen is destroyed. The policy lives in `lib/_runtime.js` on every host; C only stores the stack. See `docs/architecture.md`, "Navigation, instances and state saves".

**App registration:** The home launcher (`app.home.launcher@full+scroll(columns~int)`) has a hardcoded `s.apps` array of `{spec, label}` entries. Tapping a tile calls `env.navigate(spec)`. To add an app to the home screen, add an entry to this array.

**Launching other Android apps:** `app.appdrawer@full` lists and opens installed Android apps (real launcher icons, rasterized via `ctx.blitLuma`). It's backed by helpers in `lib/_android.js` — `listApps`/`launchApp` (LauncherApps + `getLaunchIntentForPackage`), `shareText` (ACTION_SEND), `appIconLuma` (Drawable→grayscale). Panel refresh-mode control is **not** reachable from an unprivileged app on the Minimal Phone — see `docs/eink-refresh-service.md`.

## Drawing Context (`ctx`) API

**Color, alpha & stroke:**
- `ctx.clear(hexColor)` — fill widget area with color
- `ctx.setColor('#RRGGBB')` — set draw color
- `ctx.setAlpha(0.0–1.0)` — set opacity
- `ctx.setLineWidth(w)` — set stroke width for `drawLine`, `strokeRect`, `drawCircle` (default 1, reset per widget render)
- `ctx.setAntialias(on)` — AA edges for polygons, lines and circles; off by default (`BERRRY_ANTIALIAS=1` / `debug.vibe.antialias` flips the default), reset each frame and restored after a child render. Leave area fills that share edges aliased: AA shows seams between them
- `ctx.setPaper(on)` — paper palette: on a color LCD (`env.screen.paper`) every neutral gray from `setColor`/`clear`/layer colors is drawn between warm ink `#2E2A25` (black) and warm paper `#F5F0E6` (white), hues pass through; e-ink panels draw as given. On by default for LCD hosts (`BERRRY_PAPER=0|1` / `debug.vibe.paper` overrides), reset per frame and per child render. Call `ctx.setPaper(false)` for a widget that owns its palette (wine's Windows desktop). Widgets keep writing `#000000`/`#ffffff`

**Shapes:**
- `ctx.fillRect(x, y, w, h)` — filled rectangle
- `ctx.clearRect(x, y, w, h)` — transparent pixels (ignores color and alpha). On Android LCD the activity window is translucent and `env.camera` puts its preview *under* the canvas (`status().behind`), so a cleared rect shows the live feed and anything drawn after it floats on top; elsewhere it reads as black
- `ctx.fillRoundRect(x, y, w, h, r)` — filled rectangle with rounded corners (radius `r`)
- `ctx.strokeRect(x, y, w, h)` — outline rectangle (uses lineWidth)
- `ctx.drawLine(x1, y1, x2, y2)` — line (uses lineWidth; thick lines rendered as filled polygon)
- `ctx.fillCircle(cx, cy, r)` — filled circle
- `ctx.drawCircle(cx, cy, r)` — circle outline (uses lineWidth)
- `ctx.fillPolygon([x1,y1, x2,y2, ...])` — filled polygon (scanline fill). Flat array of coordinate pairs, minimum 3 points. Use for diagonal shapes, rotated rects, arrows, custom silhouettes. `ctx.fillPolygon(typedArray, scale, dx, dy)` takes an Int16Array/Float32Array/Float64Array and draws `x*scale+dx, y*scale+dy` straight from the buffer, culled when off-surface (the map's tile rings); engines that have it report `ctx.fillPolygon.length >= 4`.

**Text:**
- `ctx.setFont(size, fontName)` — set font size (points), optional `"mono"` for terminal font
- `ctx.fillText(text, x, y)` — draw text (y = top of text cell, text renders downward; to vertically center in a box: `y = boxY + (boxH - fontSize) / 2`)
- `ctx.fillText(text, x, y, maxWidth)` — cut to `maxWidth` with a trailing `…`
- `ctx.setTextAlign('left'|'center'|'right')` (`start`/`end` = left/right), `ctx.setTextBaseline('top'|'middle'|'alphabetic'|'bottom')` — where `x, y` sits on the text; defaults left/top, so old code is unchanged
- `ctx.fillTextRotated(text, x, y, radians[, maxWidth])` — text rotated about `(x, y)` (honours align/baseline)
- `ctx.measureText(text)` → `{width, height, ascent, descent}` — measure without drawing

**Stroke style & paths (canvas 2D subset):**
- `ctx.setLineCap('butt'|'round'|'square')`, `ctx.setLineJoin('miter'|'round'|'bevel')`, `ctx.setMiterLimit(n)`, `ctx.setLineDash([on, off, ...])` (≤16 entries, `[]` = solid), `ctx.getLineDash()`, `ctx.setLineDashOffset(n)` — used by `stroke`, `strokePolyline` and `drawLine` (which keeps its old look while cap is butt and no dash is set)
- `ctx.strokePolyline(points, closed)` — flat Array or Int16/Float32/Float64Array of x,y pairs, joined with the current join/cap; a translucent stroke blends once (no darker joints). `ctx.strokePolyline(points, closed, scale, dx, dy, tol, cut)` strokes a raw tile ring: `x*scale+dx`, drops points within `tol` px, and with `cut > 0` skips segments along the 0..cut tile edge; round cap + join with no dash takes a fast capsule rasterizer (the map's roads). Engines that have it report `ctx.strokePolyline.length >= 7`
- `ctx.beginPath()`, `moveTo`, `lineTo`, `quadraticCurveTo`, `bezierCurveTo`, `arc(x, y, r, a0, a1, ccw)`, `ellipse(x, y, rx, ry, rotation, a0, a1, ccw)`, `rect`, `roundRect(x, y, w, h, r)`, `closePath()`, then `ctx.fill('nonzero'|'evenodd')` / `ctx.stroke()` — multiple subpaths, so holes work (ring = two arcs + evenodd, or opposite directions + nonzero). The path is captured through the transform at add time and lives until the next `beginPath`/frame
- Line width and dash lengths are device pixels and do not scale with the transform (same as `setLineWidth`)

**Images:**
- An image is `{width, height, data, format}`, `format` `'rgba'|'rgb'|'luma'` (inferred from `data.length` when absent) — the shape `env.imagePixels` returns
- `ctx.drawImage(img, x, y[, w, h])`, `ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh)` — scaled, alpha-blended, through the transform and clip; `ctx.setImageSmoothing(false)` for nearest-neighbour (pixel art), default bilinear
- `env.captureScreen()` → rgba image of the whole screen as last presented (layers included), or null; no widget is re-run. `service.shake` uses it for Shake to Edit. A screen image is 2-10 MB: hand it on and drop it, don't keep it in `cacheShared` or state
- `ctx.getImageData(x, y, w, h)` → rgba image of the widget's own pixels (widget-local, ignores the transform); `ctx.putImageData(img, x, y)` writes it back opaque (no blend, respects the clip)

**Clipping:**
- `ctx.clip(x, y, w, h)` — enable clip rect
- `ctx.unclip()` — disable clipping

**Transform & state (canvas 2D subset):**
- `ctx.save()` / `ctx.restore()` — push/pop transform, clip, color, alpha, line width, font, antialias and the stroke/text/image style above (32 deep; an unmatched `restore` is a no-op)
- `ctx.translate(x, y)`, `ctx.scale(s)` / `ctx.scale(sx, sy)` — compose with the current transform
- `ctx.setTransform(a, b, c, d, e, f)` (b and c must be 0: no rotation or skew, so rects, circles and the clip stay axis-aligned), `ctx.resetTransform()`, `ctx.getTransform()` → `{a, b, c, d, e, f}`
- Applies to every draw call, `ctx.clip`, `env.hitZone` (a tap lands on what was drawn) and `blitLuma`/`env.image`. Scale moves and sizes geometry (coords, rect sizes, radii) but not line width or font size. Each widget render starts at identity and default style with its own save stack; `env.render`/`env.layer`/`env.layers.*` rects are not transformed. Fractional args truncate as they always did under identity or a whole-pixel `translate` (so a retained canvas drawn under `translate(-x,-y)` matches the frame it replaces); under a scale or a fractional translate, edges round

All coordinates are widget-local; the bridge applies offsets automatically. `app.canvas@full` (`apps/tools/canvas@full`) demos every call above, one page per group.

## Widget Environment (`env`) API

**Timers:** `env.timer(ms)` — recurring render interval. `env.timeout(ms)` — one-shot. `env.cancelTimers()` — stop both. Both bind to the widget the runtime is *currently executing*, so call them from your own `init`/`onInput`/`render`/`tick`, never from a `__bus` or JNI callback (there the active widget is whoever emitted the event, and the timer lands on them). Services (`service.*`) get `tick(env)` called when their timer fires; a tick repaints the screen only when it returns `true` — see `docs/background-jobs.md`.

**Navigation:** `env.navigate(spec)` — push widget. `env.back()` — pop. 8 screens deep including home; a push past that is refused, Back at home is a no-op.

**Touch:** `env.hitZone(x, y, w, h, id)` — register touchable region. Max 128 per frame. On tap, `env.input.hit` equals the zone's `id`. `env.touches()` → `[{id, x, y, x0, y0}]`, every finger down now (Android, iOS; undefined elsewhere — fall back to `fingerDown(env)`); while a widget calls it, a second finger is not a pinch (wine's game pad). Every zone (and retained-tree layer target) is also an accessibility node on iOS and Android (TalkBack, uiautomator): the id is its label unless `tap_target_label` in `engine/input.c` knows better; docs/architecture.md, "Accessibility".

**Composition:** `env.render(spec, {x, y, w, h, params, embedded, focus})` — render child widget inline. Different `params` = different instance (each with own state); no params = singleton. Pass `embedded: true` to signal the child it should drop full-screen chrome (back button, titles) and use a compact layout; the child sees `env.embedded === true`. Pass `focus: true` to seed keyboard focus onto that child (only if nothing is focused yet) — for a host whose child owns the keyboard the moment it appears, like `modal_host`. Pass `retained: true` to let a `layout()` child reconcile its own tree into layers over your frame (`env.retained`; only when you draw nothing over its rect — `modal_host` does this); add `parent: '<layer key>'` (+ `parentX/parentY`, or just `parent` on a `ui.widget`) to hang its cards under one of your layers so they ride its matrix and clip (`env.layers.configure(key, {parent, parentOwner})` is the engine half). `env.renderIcon(spec, {x, y, w, h})` — render cached icon. `env.layer(key, {x, y, w, h}, version, fn, {prefetch})` — draw `fn()` into that rect once and replay its pixels + hit zones while `version` (any JSON value) is unchanged; `prefetch: true` draws it off screen so `pageSwipeInput({layerKey})` can slide it in without a render (`docs/architecture.md`, "Page layers"). `env.close(spec, params)` — destroy an instance and delete its persisted state (any pending save is dropped, so the file stays gone).

**HTTP:** `env.http(url, [opts], callback)` — async request. Options: `{method, body, headers, binary}`. Callback receives `{status, body, json, error}`. JSON is auto-parsed when possible. `binary: true` returns the response as `res.bytes` (a `Uint8Array`, gzip already decoded) with an empty `body` and null `json` (map tiles use it; `lib/_maptiles.js` is the reference).

**MIDI:** `env.midi` (engine/midi.c, TinySoundFont, every host, `capabilities.midiSynth`) — `load(sf2Path)` → id, `send(id, status, d1, d2)`, `sysex`, `reset`, `render(id, f32, offset, frames)` (adds 44.1 kHz mono into the array), `gain`, `close`, `parseFile(bytes)` → `{ms, msg, lengthMs}`; contract and level in `docs/berrry-wine.md`, "The MIDI synth".

**Filesystem:** `env.fs.read(path)` → string or null — reads from `/sdcard/berry-os/vibe/data/{path}`. `env.fs.write(path, data)` → bool — writes to same base dir. `env.fs.readDir(path)` → array of filenames or null — lists a directory; absolute path (starts with `/`) is used as-is, relative is sandboxed under `/sdcard/berry-os/vibe/data/`. Excludes `.` and `..`. `env.fs.readAbs(absolutePath)` → string or null — read a file outside the sandbox (e.g. `/sdcard/...`, `/data/...`). `env.fileExists(absolutePath)` → bool. For absolute paths to other subdirs, use the stdlib globals `VIBE_ROOT` (= `/sdcard/berry-os/vibe`) and `VIBE_DATA` (= `VIBE_ROOT + '/data'`). `env.fs.stat(path)` → `{size, mtime, isDir}` or null — `mtime` is epoch ms. `env.fs.readDirStat(path)` → array of `{name, size, mtime, isDir}` or null — one readdir pass + a stat per entry (sort by mtime / skip dirs without re-reading files). `env.fs.readHead(path, maxBytes)` → string or null — first up-to-`maxBytes` bytes, truncated to a UTF-8 boundary. `env.fs.readTail(path, maxBytes)` → string or null — last up-to-`maxBytes` bytes, trimmed of a leading partial codepoint. `env.fs.unlink(path)` → bool — delete a file. `env.fs.readBytes(path)` → `Uint8Array` or null (16MB cap); `env.fs.writeBytes(path, bytes)` writes one back. For `stat`/`readDirStat`/`readHead`/`readTail`/`unlink`/`readBytes`, an absolute path is used as-is and a relative path resolves under the data dir (same rule as `readDir`).

**Widgets do not call `env.jni` directly** (architecture step 3): use the layer-4 libs (`lib/_camera.js`, `_light.js`, `_mic.js`, `_tone.js`, `_player.js`, `_volume.js`, `_connectivity.js`, `_intents.js`, activity hooks in `_android.js`) and `providers/{contacts,calendar,sms,location}`. Each exposes an availability check; Android backs it with `env.jni`, iOS with its native `env.*` objects, Kindle reports unavailable and the app shows `drawUnavailable`. A new platform feature is a new lib function, not a new `env.jni` call site. `env.jni` itself stays for those libs.

**JNI handles:** objects returned by `env.jni.newObject`/`call`/`findClass` are GC wrappers: drop the last reference and the slot is freed (leak logged). They are not JSON, so `env.state`/`env.cache`/`env.cacheShared` turn one into `{}` and the Java object is orphaned (a MediaPlayer keeps playing with nothing able to stop it). For anything that must outlive the widget or a hot reload, `env.jni.pin(handle)` -> int detaches the wrapper and returns the bare slot number; store that, call with it, and `env.jni.release(n)` it yourself when done. `lib/_player.js` is the reference.

**Clipboard:** `env.clipboard.set(text)` — copy to Android clipboard. `env.clipboard.get()` → string or null — read from clipboard. Implemented in `host_android.c` via JNI to `ClipboardManager`.

**Terminal:** `env.termStart(shell)` — launch PTY shell. `env.termWrite(data)`, `env.termPaste(data)`, `env.termKey(name)`, `env.termCtrl(char)` — input. `env.termGetLines()` → `{lines, attrs}` — read screen buffer for custom rendering. `env.termResize(cols, rows)`, `env.termAlive()` → bool, `env.termKill()`, `env.termScroll(lines)`. `env.termConsumeOpenUrl()` → URL string or null — drains the URL of an OSC `9;9;open-url=` (xdg-open passthrough). `terminal@full` never opens it by itself: it shows a banner with the full URL and opens it only on the user's tap (any scheme). A tap on an http(s) link in the output (underlined, wrapped ones too) puts it in the same banner. On Android the launchers (`xdg-open`/`open`, and `$BROWSER` = `agents/shell/open-url` from `bashrc.sh`) write the OSC to the tty (`/dev/tty`, else `$BERRRY_TTY`), not to the stdout the calling program captures. `env.termConsumeBell(tab)` / `env.termConsumeNotify(tab)` — the bell flag, and the OSC 9 / OSC 777 notify text that rang it (once). `service.term_bell` turns bells (and an agent tab idling on an approval prompt, patterns in `lib/_agents.js`) into tab marks, a vibrate and a tone; marks and the sound setting live in `lib/_termbell.js`.

**Web:** `env.web.load(url)`, `env.web.ready()` → bool, `env.web.loading()` → bool. Browser rendering is handled by the Android `WebView` overlay in `hosts/android/java/com/vibe/os/WebViewBridge.java`, with `hosts/android/jni/webview.c` as the JNI bridge. Pixel-composited browser rendering was removed.

**Keyboard focus:** runtime-owned — no widget routes keys. A tap moves focus to whoever owns the zone under it (a tap on empty space or a nav-top zone blurs); a key goes to the focused widget instead of the nav top, and the nav top only sees it if the child declines; with nothing focused a key goes to the nav top only (no child sees it), so a child that must type or page without a tap first is rendered with `focus: true`; focus expires by itself at the end of any frame in which its owner did not render. Escape blurs user-set focus before it pops the screen (a `focus: true` seed absorbs nothing, so Escape still closes a modal). `env.hasFocus()` — is the keyboard pointing at me? — is for *drawing* a caret or highlight; a widget handed a key may assume the key was meant for it. Stdlib helper: `hasFocus(env)`. See `docs/input-event-system.md`, "Keyboard focus: runtime-owned". The runtime here is the **input kernel** `lib/_runtime.js`: one JS file every host evaluates right after `_stdlib.js`, owning gesture recognition, focus, bubbling, the `onInput` return contract and default Back; C only captures raw events, keeps the zone table and nav stack, and calls widgets. Focus is JS state there, so a full JS reload drops it. Change input *policy* in that file, not in `input.c`/`host_android.c`/`engine/`; per-host thresholds are set through its `configure()` (kernel API + threshold table: `docs/input-event-system.md`, "The input kernel").

**Capabilities:** `env.capabilities` — what this host actually supports. **Absent means "assume the Android reference runtime"**: Android deliberately doesn't set it, the Kindle host does. Feature-detect against it; never branch on `env.system.platform`. Canonical keys (authoritative list is in `engine/env.c` where the `caps` object is built; each host adds its own through `describe` in `engine/berrry_host.h`):

```
identity      android kindle
core          fsRead fsWrite timers childRender routeStack
display       framebuffer eink opengl layers appGl
input         touch hardwareKeyboard overlayKeyboard haptics
android-only  androidJni contentProvider contactsProvider calendarProvider localContentDb
comms         network webview browser maps telephony sms emailAccount wifiControl bluetoothControl
media         audio audioCapture bluetoothAudio camera flashlight gps
shell         pty terminal
ios-reduced   callHandoff messageHandoff networkStatus volumeStatus localCommands ios
handoff       share openUrl appLaunch appList deepLink
files         photoLibrary folderAccess openIn   (iOS: lib/_photos.js, _folders.js, _inbox.js + app.openin@full)
objc          objc   (iOS DIY build only: env.objc, the Objective-C bridge; through lib/_objc.js; docs/ios-berrry-os.md, "env.objc")
```

On Android every key above is effectively true except where the hardware or a runtime permission says otherwise — which is why it ships unset. Some keys are computed, not hardcoded (`network` = a usable `curl`; `framebuffer` = `/dev/fb0` actually opened); advertise what you verified. The home launcher gates tiles with a per-app `requires: ['telephony']` and hides what isn't available. When you add an app that needs a platform feature, add the `requires` entry — otherwise it ships as a broken tile on the Kindle. Full contract: `docs/porting.md`.

**Identity:** `env.spec` — the widget's spec string. `env.instanceId` — the params of a child rendered with params (JSON; absent for singletons and the nav top). While a child runs (`env.render`/`ui.widget`, its init/onInput/layout/render/destroy) both are the child's own. `env.embedded` — `true` when the parent passed `embedded: true` to `env.render()`, otherwise absent. Use via the `isEmbedded(env)` stdlib helper, which falls back to a size heuristic for parents that haven't opted in.

**State (see State management above):** `env.state` (disk-persisted), `env.cache(key, [val])` (process-lifetime, survives hot reload, per-widget), `env.cacheShared(key, [val])` (same lifetime, cross-widget namespace), `env.scratch(key, [val])` (transient, dies on hot reload).

**System:** `env.system.time` — epoch ms / JS Date. `env.system.battery` — 0–100. `env.system.hardwareKeyboard` — false on touch-only phones (Android `Configuration.keyboard == NOKEYS`), true on the Minimal Phone; `env.system.keyboardVisible` — the soft keyboard is currently up. `env.log(msg)` — logcat output.

**Input object (`env.input`):**
- `key` — key name (`"a"`, `"Enter"`, `"Backspace"`), `text` — resolved character (respects Alt)
- `keyCode` / `rawKeyCode` — Android keycodes
- `alt`, `sym`, `command`, `ctrl` — modifier flags. `ctrl` is true while right-shift is held (left-shift still capitalizes; right-shift was remapped to Ctrl because the SYM key cannot reach NativeActivity — see `docs/sym-key-investigation.md`)
- `hit` — tapped hitZone id, `pressed` — held hitZone id
- `held` — the zone a long press (event kind `'hold'`, ~500ms) landed on. A hold is its own gesture for context menus, never a tap: it leaves `hit` empty, so `hit === id` checks and Back ignore it (keyboard keys keep their `hit`). `ui` nodes take an optional `hold` action
- `touch.x/y/type/active` — raw touch data. `touch.downX/downY` are where the finger landed; `touch.gestureId` increments on every DOWN (every host) and is the only reliable "same gesture?" test (two swipes made the same way share their down coordinates)
- `swipe.dir/active` — detected swipe direction (`"up"`, `"down"`, `"left"`, `"right"`)
- `drag.startX/startY/x/y/active/ended` — drag gesture state
- `pinch.began/active/ended/cancelled/scale/x/y` — two-finger pinch (event kind `'pinch'`; iOS and Android touch screens). `scale` is relative to the finger spread at `began`, `x/y` the midpoint. The second finger cancels the one-finger gesture, and a `cancel` never carries `hit` (a revoked press on Back or a button activates nothing). `app.map@full` is the reference
- `events` — the current batch when inside `onInput`; each event has the same fields as `env.input` plus `kind`

## Standard Library (`_stdlib.js`)

`os/lib/_stdlib.js` is auto-loaded by the engine at init time (before any widgets). It provides shared globals and helpers that all widgets can use directly:

**Constants:** `PAD` (20), `GAP` (8), `RULE` (2), `FONT` (`{ title: 22, body: 18, small: 14, back: 18 }`), `THEME` (`{ bg: '#FFFFFF', ink: '#000000', gen }`: write `ctx.clear(THEME.bg)` / `ctx.setColor(THEME.ink)`, not literals; games, wine and the camera overlay keep their own colors; `setTheme(env, {bg, ink})` switches every screen and bumps `gen`, which joins every `env.layer` version; status-bar icons follow `THEME.bg` or a screen's `surface: 'light'|'dark'` export through `BerrryHost.status_bar`)

**Drawing helpers:**
- `centerText(ctx, text, y, w)` → metrics — measure, center, draw
- `rightText(ctx, text, y, w)` → metrics — measure, right-align, draw
- `drawHeader(ctx, env, title)` → y — back button + centered title + rule separator
- `drawButton(ctx, env, label, x, y, w, h, id, opts)` — button with press inversion. Options: `{ filled: bool, ghost: bool }`
- `handleBack(env)` → bool — checks Escape key + `back_btn` hitZone, calls `env.back()`

**Platform-degrade helpers (use these instead of hand-rolled `env.jni` checks):**
- `hostSupports(env, key)` → bool — `env.capabilities` absent (Android) ⇒ true; otherwise `caps[key] !== false`
- `hasJni(env, [key])` → bool — `env.jni` exists, `androidJni` supported, and optionally `key` (e.g. `'contactsProvider'`, `'audioCapture'`, `'camera'`)
- `drawEmptyState(ctx, env, y, {title, body, action:{label,id}, hint})` — first-run empty state: heading, one sentence on what the app does and how the first item gets in, optional big primary button (a plain hitZone — handle `id` in `onInput`), optional small hint. Use it instead of a lone "No X" line; recipes/food/schedule/sfevents/gallery/notes/todo are the reference. Notes and Todo additionally seed a starter item once (`starterSeeded` flag) — don't seed anything that looks like personal data
- `drawUnavailable(ctx, env, title, reason)` — full-screen "Needs Android" state with a live Back header; call it (and return early) from `init`/`render`, return `false` from `onInput`, and start no timers. Every JNI-backed app (contacts, calendar, camera, music, recorder, tuner, browser, sound, wifi, sms) does this; a new one must too, or it throws on the Kindle host
- `netUnavailable(env)`, `isNetError(res)`, `netErrorText(res, env)`, `netErrorDetail(res)`, `NET_OFFLINE_MSG` — turn an `env.http` failure (`res.error` / status 0, e.g. `curl exit 6`) into "Offline - no network" style copy; keep the raw detail for `env.log` or a small second line, and keep cached data on screen (weather, map, soccer are the reference)

**Utilities:**
- `initState(env, defaults)` — bulk state initialization (sets keys only if null)
- `verboseLogs(env)` → bool — gate for any `env.log` that would carry user content (typed keys, clipboard text, a typed answer); off unless `env.system.verboseLogs` or `"verboseLogs": true` in the shared settings file. Never log such content without it
- `pad2(n)` → `"07"`, `formatMs(ms)` → `"02:35"`, `formatHMS(ms)` → `"1:02:35"`, `formatSec(s)` → `"02:35"` or `"1h 02m 35s"`
- `truncateText(ctx, text, maxW)` → text with `...` if exceeds width
- `wrapText(ctx, text, maxW[, maxLines])` → lines (honors `\n`, splits over-long words, last kept line ellipsized); `drawWrapped(ctx, text, x, y, w, lineH[, maxLines])` → y below; `fitFont(ctx, text, maxW, maxFS, minFS[, weight, step])` → size (font left set)
- `packPages(rows, areaH, {h, need, dropAtBreak})` → pages of rows (keep a heading with the next row via `need`)
- `dayKey(d[, utc])` → `"2026-12-05"`, `todayKey(env)`, `formatWhen(env, ts)` → time today / `"Mar 5"`, `MONTH_ABBR`; `lib/_phonebook.js` = number → contact name (shared list)
- `clampScroll(scrollY, itemCount, visible)` → clamped scroll offset
- `fingerDown(env)` → `{hit, x, y, x0, y0, t0, id}` or null — the finger down right now (the zone it landed on, where it is); read it from `render` for controls that act while held (no `onInput` event reports a finger that has not moved). `apps/tools/wine@full/_controls.js` is the reference
- `tapGesture(env, ev)` → `{kind: 'doubletap'|'twotap', x, y}` or null — opt-in double tap / two-finger tap, recognised by the kernel with no added tap latency (the first tap still arrives as a tap); feed it every `onInput` event. Reference: `app.map@full` zoom. `docs/input-event-system.md`, "The input kernel"
- `spendGesture(env)` / `gestureSpent(env)` — mark the current finger as already handled by this widget; `scrollListInput`/`pageListInput` then report a swipe from that finger as handled without stepping again (a widget running its own drag transition otherwise pages twice)
- `scrollList(ctx, env, opts)` — scrollable list with swipe/arrow keys. Options: `{items, y, h, rowH, renderItem(i,x,y,w), stateKey}`
- `pageList(ctx, env, opts)` — paginated grid with page indicators. Options: `{items, y, h, rowH, cols, renderItem(i,x,y,w), stateKey}`
- `drawTextField(ctx, env, text, x, y, w, h, id, opts)` — text input field with cursor. Options: `{focused, placeholder}`

**Note:** `_stdlib.js` is evaluated when the JS context starts. Saving it does NOT require an app restart — inotify triggers the full context reload described under Hot reload. `lib/_runtime.js` (the input kernel) is evaluated right after it. Any JS edit in the widget tree reloads everything, so other `lib/*.js` files are picked up the same way (a real write; a bare `touch` is not detected).

## Testbed (On-Device Widget Rendering to PNG)

For widget visual QA on-device, prefer the **standalone offscreen native
testbed** (`vibe-testbed`) below. It is the real engine (QuickJS), writes
PNG files without Android screenshot permission, and avoids the Node
`testbed/cli` dependency chain (`canvas`, cairo/pixman), which is often not
installed on the phone. Use the file-trigger or runner paths only when you
specifically need the live app process or a multi-frame/input script.

Over the control protocol: `node scripts/vibe-data --raw '{"method":"testbed.render","params":{"spec":"app.weather@full()"}}'` (add `--adb` from the Mac; params as below, paths under `VIBE_ROOT`) replies `{path, width, height}`. The legacy file trigger still works while `berrry_legacy_triggers()` is on: write a JSON request to `/sdcard/berry-os/vibe/testbed.json`, the app renders the widget and saves a PNG.

```bash
echo '{"spec":"app.weather@full()","state":"/sdcard/berry-os/vibe/testbed-state.json","output":"/sdcard/berry-os/vibe/testbed-output.png"}' > /sdcard/berry-os/vibe/testbed.json
```

Fields: `spec` (required widget spec), `state` (optional path to JSON state file to inject), `output` (optional PNG output path, defaults to `testbed-output.png`). Uses `stb_image_write.h` for PNG encoding. The widget is rendered full-screen (600×800), state is loaded from the provided file, and the request file is deleted after processing.

**Scriptable harness (multi-frame, seeded, with input events):** the plain testbed renders one frame and can only inject `state`. To seed `params`/`cacheShared` and drive an input-event timeline against a virtual clock, use the runner widget `dev/testbed_runner@full/index.js` (spec `app.testbed_runner@full`). Trigger it by writing the script to `vibe/testbed-run.json`, then `echo '{"spec":"app.testbed_runner@full()"}' > vibe/testbed.json`. The runner reads the script, seeds everything, steps the events, captures one PNG per frame, and writes a summary to `vibe/data/testbed-run-result.json`. The schema and semantics are documented at the top of that widget file. It relies on native primitives `env._tbTime/_tbInput/_tbClearZones/_tbSavePng` (in `host_android.c`).

**Standalone offscreen testbed (separate process, no live-app contact):** the two paths above run inside the live app — they render into the on-screen framebuffer (a visible flash) and write to the real `state/` dir. `vibe-testbed` is a separate executable: the engine runner (`engine/*.c` + `hosts/kindle/kindle.c` on QuickJS, the same code as the Mac host runner and the Kindle runner) built on-device by `scripts/build-testbed.sh`, plus a wrapper that resolves the spec, sandboxes state under `vibe/state-testbed/` and writes a PNG (`--out-png`). `env.http` works for real (the `curl` binary); WebView/JNI/clipboard stay headless, so widgets needing those must be seeded with `--state` or `--fakes`. Build + run:

```bash
bash scripts/build-testbed.sh                       # builds $PREFIX/bin/vibe-testbed
vibe-testbed 'app.clock@full()' --out out.png        # render to PNG (default vibe/testbed-output.png)
vibe-testbed 'view.foo@full()' --params '{"mode":"x"}' # render with env.params
vibe-testbed 'app.weather@full()' --state s.json     # seed state (copied into the sandbox)
vibe-testbed 'app.calendar@full()' --fakes fx.json   # fixture-backed provider/permission
# flags: --params json  --state f.json  --fakes fx.json  --out out.png  --w 600  --h 800  (other runner flags pass through)
```

From the Mac, the same runner cross-builds with `sh hosts/kindle/build-berrry-js-runner.sh android` (NDK) and runs from `/data/local/tmp` over adb; `hosts/kindle/render-app-host.sh` is the Mac-side equivalent.

`--fakes fx.json` makes provider/permission-gated widgets (calendar, contacts, sms — anything going through `env.jni.content` / `checkSelfPermission`) render hermetically: the runner installs a JS fake of `env.jni` (`testbed/fake_jni_prelude.h`, loaded by `engine/runtime.c`) backed by the fixture. Fixture shape: `{ perm:{"*":"granted"}, content:{ <table>:[ {col:val,...}, ... ] } }` — rows are column-keyed objects, and `content.query` reassembles them in whatever column order the provider asked for, so it's provider-agnostic (table picked from the URI: `calendars`/`instances`/`events`/…). Sample: `testbed/fixtures/calendar.json`. Caveat: a widget whose `init()` unconditionally overwrites a state field (e.g. calendar forces `selectedDay=today`) will clobber that injected `--state` field on the first render — fixtures fix *data*, not init-forced state.

Builds on-device with the bootstrap clang (takes a minute; fetches the QuickJS tarball into `hosts/kindle/artifacts/` on first run). No shared libs needed: the binary is self-contained.

### Verifying a widget (every host)

Same loop on every device, same flags (`scripts/vibe-testbed` is the one CLI; each host installs it with its own paths):

```bash
vibe-testbed SPEC --w 600 --h 800 --out a.png      # Minimal Phone
vibe-testbed SPEC --w 1084 --h 2412 --out b.png    # A142 (DPI 420 applied automatically)
vibe-testbed SPEC --w 1236 --h 1648 --out c.png    # Kindle PW5
vibe-testbed SPEC --all-sizes --out x.png          # all three -> x-600x800.png, x-1084x2412.png, x-1236x1648.png
# Read the PNGs yourself -> bash tools/lint-render-input.sh -> commit
```

Flags: `SPEC [--out F.png] [--w W --h H] [--all-sizes] [--panel lcd|eink] [--params JSON] [--state F] [--fakes F] [--hit ID]...` (`--panel lcd --color` = the LCD-phone look: `env.screen.eink` false, VSYNC, color raster; the runner is otherwise an e-ink Kindle host, `BERRRY_PANEL_EINK=0|1` underneath) (repeated `--hit` = a tap sequence; other runner flags such as `--settle-ms`, `--swipe`, `--dump-zones` pass through). Default out `<vibe>/testbed-output.png`; state is sandboxed per render under `<vibe>/state-testbed/<spec>-WxH/` (never the real `state/`). stdout `render ok`/`hit_zones`/`png=`/`log=`; JS exceptions on stderr; exit 0 ok, 1 render failed or the widget threw (also inside onInput/children), 2 usage/unknown spec.

| Host | `vibe-testbed` | `node` / `curl` |
| --- | --- | --- |
| Mac | `scripts/vibe-testbed` (host runner, rebuilt when `engine/` changes) | system |
| Android | `$PREFIX/bin/vibe-testbed` from `bash scripts/build-testbed.sh` (rerun after the script changes) | bootstrap |
| iOS | built-in app command | `node` built in; `pkg install curl` |
| Kindle | `sh /mnt/us/extensions/berrry-os/bin/vibe-testbed` (extension build) | none (no network on Kindle) |

The runner is the Kindle host, so a typing widget shows the overlay keyboard on every size; judge layout, not the keyboard.

## CLI Bridge (`vibe-data`)

RPC into the running app over the control protocol (BCP: NDJSON `{id, method, params}` -> `{id, result|error}`, push events after `subscribe`). Use it to read system data (location, contacts, sms, calllog, fs, system info, updater), dump the terminal, hand off an agent session, or render a widget through the live app, from the shell, without writing a widget. Full spec, methods, errors and security: `docs/control-protocol.md`.

```bash
node scripts/vibe-data location get                    # on the device
node scripts/vibe-data --adb system info --time        # from the Mac (adb forward)
node scripts/vibe-data contacts list --search alice --limit 20
node scripts/vibe-data hello                           # methods, providers, who you are
node scripts/vibe-data terminal dump                   # scripts/term-dump.sh wraps it
node scripts/vibe-data subscribe terminal_bell         # pushed events, one JSON line each
node scripts/vibe-data --raw '{"method":"testbed.render","params":{"spec":"app.clock@full()"}}'
node scripts/vibe-data --adb run -- git status --short # a shell command as the app
node scripts/vibe-data --dev mp01 wait --timeout 30    # until the app answers hello
node scripts/vibe-data --dev mp01 logs -n 50 --grep Vibe   # the app's own logcat lines (--follow streams)
```

**Devices and startup:** `--dev mp01|a142` = `--adb` with that serial, `--dev ipad` = `--ios` with `IPAD_UDID`, `--dev kindle` = `--host $KINDLE_USBNET_KINDLE_IP` (token read once over USBNet ssh; needs `port=8765` in the Kindle's `data/bridge.conf`), all from `tools/devices.env` through `tools/devices.sh`. `--adb` with 2+ devices and none chosen lists them. When the socket is not there yet the CLI retries for `--wait SEC` (default 10, `0` = fail fast) while the app is starting or not running yet; an app that has run 15 s without a socket is taken as pre-BCP and gets the trigger files at once, and one still not running at the end says so. `--adb` calls warn on stderr when hello's `build.native`/`build.js` differ from this checkout's HEAD (`--quiet` silences; nothing when the app has no `build`). `logs` uses `adb logcat --uid=<app uid>` with `--adb` (works while the app is dead, `--follow` streams), plain `logcat` inside the app (an app sees only its own lines), else terminal.run `logcat -d`.

**`run` (`terminal.run`):** one shell command as the app with no terminal tab (`$PREFIX/bin/bash`, the terminal's env, cwd = the mode's home or `--cwd`, `--timeout SEC` default 30 max 600); prints stdout/stderr and exits with its code (124 timeout, 125 vibe-data failed), `--json` for the result object. Dev mode, Android + Kindle (not iOS), unix socket or loopback TCP only (never `bind=lan`), off with `setprop debug.vibe.bcp_run 0` / `BERRRY_BCP_RUN=0`: `docs/control-protocol.md`, "terminal.run".

**What is running / tabs:** `hello` has `build: {native, js, mode, platform}` (native = `BERRRY_GIT_SHA` from `scripts/git-sha.sh`, baked in by `make ndk` and the runner build, `unknown` on iOS; js = HEAD of the loaded code tree's checkout; also `env.system.build`), so a stale `.so` or tree shows as a sha mismatch. `terminal.list` -> `[{tab, alive, provider?, sessionId?}]`; `terminal.close {tab}` kills a tab the way Close tab does (`not_found` if not live).

Pipeline: `<provider> <method>` becomes method `provider.method`. On the device the CLI connects to the abstract unix socket `@berrry.com.vibe.os` (Kindle `@berrry.kindle`); the kernel's peer uid decides who gets in (the app's own uid, 2000 = adb shell, root), no token. `engine/bcp.c` reads lines on its own thread and hands them to the JS thread, which `JSON.parse`s them (never eval) and dispatches: host methods (`testbed.render` in `host_android.c`), then `__bus` `bcp_request` -> the `claude_bridge` service (`services/claude_bridge/index.js`) -> a provider under `providers/<name>/index.js`. The answer goes back on the same connection; several requests can be in flight. Flags: `--timeout SEC`, `--watch SEC`, `--json`, `--quiet`, `--time`.

From the Mac: `--adb` = `adb forward` to the socket (~10 ms a call instead of a file copy); `--ios` = `iproxy` to the app's `127.0.0.1:8765` (afcclient file queries when iproxy is missing; `BERRRY_IOS_UDID` picks the device); `--pull DIR` copies a reply's `data.path` file (e.g. `wine shot`) to the Mac. The `wine` provider drives the running wine program (status, key, mouse, shot, open): `docs/berrry-wine.md`, "Remote control"; iOS transport and how to bring the app up: `docs/ios-berrry-os.md`, "Remote control".

**Over the network (`--host`):** `engine/bridge_net.c` serves BCP on a TCP port (first line `auth` with the token; the old `POST /query` still answers for one release). Loopback only unless asked: Android `adb shell setprop debug.vibe.bridge_port 8765` + `debug.vibe.bridge_bind lan` (force-stop + start), iOS/Kindle `data/bridge.conf` with `port=` / `bind=lan`. The token lives in private storage (Android `files/bridge.json`, iOS `Library/Application Support/berrry/`); the CLI fetches it with `bridge.info` over adb/USB into `build/bridge/<ip>.json`: `node scripts/vibe-data --host <ip> --adb wine status`. Anyone on the Wi-Fi can reach a `lan` port and the traffic is clear text: trusted networks only, turn it off after.

**Old trigger files** (`claude-query.json`, `testbed.json`, `term_dump_req`, `data/.agent-handoff.json`) are still read for one release behind one switch, `berrry_legacy_triggers()` (`setprop debug.vibe.legacy_triggers 0` turns them off); the CLI falls back to them only when no socket answers (an older APK). Don't add new file triggers: add a method.

**Office** (`vibe-data office list|state|read|set|edit|review|slide|comment|rows|cols|app|row|recalc|convert|open`): agent-first sheets, docs, decks and sheet apps (`app.sheet@full`, `app.doc@full`, `app.deck@full`, `app.sheetapp@full`; files in `vibe/data/office/`: .xlsx/.docx/.pptx edited in place, agent .docx edits as tracked changes; old .xls/.doc/.ppt read-only with Save as). Formats, rules and code map: `docs/office.md`.

Add a new provider by dropping `providers/<name>/index.js` (exporting methods as `(env, args) -> data | Promise<data>`) and adding an entry to the `providers` map in `services/claude_bridge/index.js`.

## Inline Widgets in the Terminal (ask-the-user loop)

The terminal app renders real Vibe widgets **inline over its own screen rows**, so a program running in the PTY (a shell script, or Claude Code itself) can pop up an interactive widget and read the user's answer back. This is plain-text, not an escape sequence, so it survives Claude Code's TUI renderer.

Default rule: **large/full-screen widgets (`@full`, long lists, maps, schedules,
browsers, calendars, anything needing gestures or many rows) should be shown as
modal widgets**, not inline. Inline boxes are for compact controls and simple
ask/pick flows where the reserved rows naturally fit in the terminal without
crowding the input area.

**Full how-to (forms, encoding, reply stream, and how to render from an agent turn): `docs/inline-widgets.md`.** Verified key gotcha for rendering from a Claude turn: emit the box in prose with a **blank line between every row** (each row becomes its own paragraph at column 0; the parser skips the blanks as filler). Consecutive prose lines get reflowed ("broken ascii"), a ``` fence adds a gutter, and `echo`/`printf` tool output is gutter-prefixed (`⎿ `) — all three fail the `^\+`/`^\|` match. Keep borders equal-width. Pipe-free single-line `berrry://spec?…&_rows=full` on its own paragraph also works.

**Box DSL (preferred — self-reserving):** print a fenced ASCII box; the lines you draw **are** the reserved rows, so the height can't desync from the input (unlike a single-line `_rows=N`, which only *promises* a height and overlays whatever's beneath it — typically Claude's input box). Shape, ~25 cols wide so nothing wraps:

```
+- berrry ------------+
| @ app.ask@full      |     spec, tagged with @
| ? q=Pick a city     |     one param per line, tagged with ?
| ? a=Paris           |     values are plain text (spaces ok) or %-encoded
| ? b=Tokyo           |
|                     |     filler lines count toward height
+---------------------+
```

Height = (bottom rule row − top marker row + 1). Param values run to the closing `|`, hold spaces, and may be plain text or url-encoded. A long value (e.g. a full-sentence question) is **split across several short box lines** — a `| ... |` row that isn't a fresh `@`/`?` tag is a *continuation* appended to the previous value (space-joined). This matters because the host **truncates** an over-long single line, so keep every line short and continue onto the next. A soft-wrapped row (no closing `|`) is also stitched. If the host isn't there / the spec is bad, the user just sees a labeled box (graceful fallback). Parsing + render live in `apps/system/terminal@full/_inline_widgets.js` (`scanWidgets`); `dev/inlinetest@full` renders it offscreen for review.

**Modal variant:** add the `modal` verb to the top marker — `+- berrry modal -+` — for widgets too big to sit inline (a contact sheet) or that shouldn't share the row with the input. The box draws as a small tappable launch chip (`>> open <name>`); tapping pushes the widget onto the **real nav stack** via `app.modal_host@full()` (NOT an overlay — the engine renders only the top-of-stack widget, so the terminal is fully suspended underneath and terminal gestures can't double-land). The host draws the chrome (Back + title + an optional child action) and renders the child `embedded:true` below it. Mechanics (`apps/system/modal_host@full/index.js`): the terminal stashes `{spec, params, tab}` in `cacheShared('_modalData')` and `env.navigate('app.modal_host@full()', {k:'_modalData'})` — note the `()`; the bare spec won't match the widget-map key and the nav top hangs. A child drives the header by publishing `cacheShared('_modalHdr', {title, action})`; a tap on the action is reported via `cacheShared('_modalActionFired')`. The child replies via `_replyTab` and sets `cacheShared('_inlineReplied')`, which makes the host pop back to the terminal (auto-close). Esc / Back also pops. `app.pick@full` (design-choice picker) is the canonical child. The single-line `_rows=full` flag routes through the same host.

**Single-line form:** print a lone line `berrry://<spec>?<k>=<v>&...` (regex `/^(?:berrry|vibe):\/\/(\S+)$/`; `vibe://` still accepted), then **print blank rows below it to reserve height** — the widget fills exactly that run of contiguous blank rows and stops at the first non-blank line, so it can never paint over live terminal text below (e.g. Claude's input box). There is no row-count argument: height = the blanks you reserve (same self-reserving model as the box DSL; the box is still preferred because its drawn lines double as a visible fallback). The only surviving `_rows` token is `_rows=full`, a mode flag (not a height) that routes the widget to the fullscreen-modal launch chip. Underscore keys are presentation-only; other pairs become `params`. The terminal renders via `env.render(spec, {embedded:true, params:{...query, _replyTab: tab}})`. Spec charset `[a-z0-9.@+_-]`, no `/`/`..`. Keep the url line ≤79 cols or the 80-col terminal wraps it and the scanner truncates the query.

**Reply stream (widget -> program):** the widget gets `env.params._replyTab` (the PTY id) and calls `env.termWrite(answer + '\r', tab)` — the `\r` submits the line into that PTY's stdin. If Claude printed the URL, the answer arrives as its next user turn; a shell script reads it with `read -r REPLY` right after the `echo`.

**CAUTION:** never emit a bare `berrry://...`/`vibe://...` line (or a `+- berrry -+` box) in chat/docs you expect to show on-device — the scanner reads the *live screen buffer* and will render it as a real widget. Wrap it in a shell command or prefix the line so the trimmed text doesn't start with the marker.

**Generic ask widget:** `app.ask@full` (`apps/system/ask@full/index.js`) covers the common cases — params `q` (question, wraps), `a`..`f` (up to 6 choices), `multi=1` (multi-select, `[Send]` submits comma-joined), `free=0` (hide the free-text "Other" field), `placeholder`. Tapping a choice replies immediately (single mode); bare keypresses go to the free-text field, Enter or `[Send]` submits the typed/selected answer. `app.citypick@full` is the original minimal demo. Example invocations (shown as shell so they don't trip the scanner):

```bash
echo 'vibe://app.ask@full?q=Deploy%20now%3F&a=Yes&b=No'                       # yes/no
echo 'vibe://app.ask@full?q=Pick%20a%20city&a=Paris&b=Tokyo&c=NYC'           # choices + free text
echo 'vibe://app.ask@full?q=Which%20files%3F&a=src&b=tests&c=docs&multi=1'    # multi-select
echo 'vibe://app.ask@full?q=Commit%20message%3F&free=1&placeholder=type...'   # free-text only
printf '\n\n\n\n\n\n\n\n'   # reserve height: blank rows below the url = the widget's height
read -r REPLY               # blocks until the user taps/submits; widget termWrite's the answer + \r
```

**Design-choice picker:** `app.pick@full` (`apps/system/pick@full/index.js`) shows several **option widgets** one per page — the user swipes (or taps the pager arrows) between them and taps "Pick"; the chosen label replies back and the modal auto-closes. Use it (as a `berrry modal` box) to present design choices as real rendered widgets instead of a text survey. Params: `q` (prompt), `o1`..`o8` (option widget specs, rendered embedded as the preview), `l1`..`l8` (labels; the label is the reply). Typically the options are small preview widgets you author per choice. Box form:

```
+- berrry modal -+
| @ app.pick@full |
| ? q=Which layout? |
| ? o1=dev.preview_a@full |
| ? l1=Compact |
| ? o2=dev.preview_b@full |
| ? l2=Spacious |
+----------------+
```

**Keep modal boxes short.** A box emitted from an agent turn has a blank line between every row, so each `?` param costs two screen rows and an 8-option picker overflows the terminal. For more than two options, write them to `vibe/data/pick/<name>.json` (`{"q": "...", "options": [{"spec": "...", "label": "..."}]}`) and pass `? f=pick/<name>.json`: the box is `@ app.pick@full` + one `?` row. The terminal's launch chip lists the question and choices from the same file.

Note: a brand-new widget directory won't appear until something forces a reload — see "New widget directories don't hot-reload" under Hot reload. Rewriting `lib/_stdlib.js` is the usual way.

## Key Implementation Details

- Only `engine/raster.c` defines `STB_TRUETYPE_IMPLEMENTATION` / `STB_IMAGE_IMPLEMENTATION`; everything else includes the stb headers declaration-only
- `ctx.clear()` (`js_ctx_clear` in `engine/canvas.c`) goes through `fill_rect`, so it respects the active clip rect
- `ALooper_pollOnce` not `pollAll` (removed in NDK 28)
- `APP_STL := none`: nothing links libc++, so the APK ships no `libc++_shared.so`
- Text is UTF-8 with a glyph fallback chain (`vibe/fonts/fallback.conf`, else the defaults in `build_fallback_chain`: Noto Symbols, Emoji) on all three hosts, plus script faces read on first use (`LAZY_FACES` in `engine/raster.c`: `NotoSansCJKsc-Regular.otf` from the fonts dir, and on Android the system Thai, Hebrew, Arabic, Indic, Cree... faces); glyphs the primary face lacks come from the chain, so use real symbols (× ÷ → ✓) instead of ASCII stand-ins. A combining mark nothing can draw is dropped; a base character nothing can draw is `?`

## Input Handling

**Keyboard:** The Minimal Phone's physical QWERTY keyboard (`aw9523b-key`) sends Android keycodes. The C input layer (`input.c`) resolves keycodes to characters, including Alt-layer mapping via `alt_char_for_keycode()`. When Alt is held, letters produce their secondary characters (digits/symbols printed on keys). See `docs/keyboard-layout.md` for the full layout.

**Key layout summary:** Digits are Alt+letter: W=1 E=2 R=3 S=4 D=5 F=6 Z=7 X=8 C=9. `0` and `.` have dedicated keys. No `/` key — Alt+H produces `:`.

**Per-dispatch key text.** `state->text` in `hosts/android/jni/input.c` accumulates the characters typed since the last take; `hak_take_key` in `hosts/android/jni/host_android_keys.c` drains it into one engine key event and resets it, so each `onInput` event object carries only the characters that arrived *since the previous dispatch*. A widget must therefore append `ev.text` per event, never re-read a cumulative buffer. On keyboard-less devices the IME path (`on_hardware_key` in `hosts/android/jni/jni_bridge_qjs.c`, reached via `onKeyPreIme`) sets `g_ime_pulse` so the key is dispatched on the next tick instead of waiting for the next touch; very fast injected keys can still coalesce into one event because they share a UI-thread frame.

**In JS widgets:** `env.input.key` has the key name (e.g. `"a"`, `"Enter"`, `"Backspace"`), `env.input.text` has the resolved character (respects Alt). Widgets needing calculator-style input can map bare letters to their Alt-layer equivalents in JS for modifier-free typing.

## Image Analysis with Bounding Boxes

Look at screenshots directly first (the Read tool renders PNGs; contact sheets from `magick montage` scale well). Use Gemini 3 Flash via OpenRouter only for precise pixel measurements, and don't trust its "layout is correct" verdicts — it has passed obviously overlapping layouts. The `gemini` CLI no longer works (`IneligibleTierError`). See: https://gist.githubusercontent.com/vgrichina/54c0620ca16063a88fa44d8bf10dc94e/raw/29da2e782d28c656a09b28ac741429740e54da03/gemini-image-analysis.md

```bash
IMAGE_BASE64=$(base64 -i image.png)
curl https://openrouter.ai/api/v1/chat/completions \
  -H "Authorization: Bearer $OPENROUTER_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"google/gemini-3-flash-preview","messages":[{"role":"user","content":[{"type":"text","text":"<PROMPT>"},{"type":"image_url","image_url":{"url":"data:image/png;base64,'"$IMAGE_BASE64"'"}}]}],"temperature":0.1}'
```

Coordinates: `box_2d: [y_min, x_min, y_max, x_max]` in 0–1000 normalized space. Scale to pixels: `actual = normalized * (dimension / 1000)`.

## Panel Design Guidelines (e-ink and LCD)

See `docs/design-system.md` for the full visual language used by widgets (palette, typography scale, components, app skeleton, do/don't list) and `docs/gpu-layer-engine.md` for the layer engine. The rules below split by panel. Detect the panel with `env.layers.cadence()` (`"ink"`/`"vsync"`), stdlib `layersAnimate(env)`, or `env.screen.eink`; never from the screen size or platform. A widget that should run everywhere follows the e-ink rules and lets the engine add motion on LCD.

**Both panels:**

- **Large touch targets:** Minimum 72px recommended for tap zones. Use `env.hitZone()` generously.
- **Text legibility:** Minimum font size 14px. Prefer the standard `FONT` sizes from `_stdlib.js`.
- **Size from `env.w`/`env.h`:** 600×800, 1084×2412 and 1236×1648 are all live targets.

**E-ink (Minimal Phone 600×800, Kindle; INK cadence):**

- **High contrast for information:** All text, icons, and information-bearing elements must be black (#000000) on white (#ffffff). Never use gray for text or important UI elements — e-ink dithering makes them hard to read.
- **Grays for decoration only:** Light grays are OK for subtle backgrounds, highlights, or non-essential decorative elements (e.g. a selected row background, disabled state hints). They should never carry meaning on their own.
- **No animations:** E-ink has slow refresh (~200ms full, partial faster). Design for static layouts. Use `env.timer()` sparingly. The layer engine already enforces this at INK: one frame per gesture, nav is a cut.
- **Page, don't scroll:** E-ink smears on continuous scroll. For lists/long content, use `pageList` (paged, with page indicators), not `scrollList`. Reach for scrolling only when paging genuinely can't work.
- **No gradients or shadows:** E-ink cannot reproduce smooth gradients. Use solid fills, strokes, and rules for visual structure.
- **Thick lines:** 1px lines can disappear on e-ink. Use `RULE` (2px) for separators. Icon strokes should be 2-3px.

**LCD (Android touch phones, iPad/iPhone, Mac; VSYNC cadence):**

- **Color:** neutral grays from `setColor`/`clear` draw on the warm paper palette (`env.screen.paper`); other hues pass through. `ctx.setPaper(false)` for a widget that owns its palette. Color must not be the only carrier of meaning if the widget also ships on e-ink.
- **Motion comes from the layer engine:** layer animations interpolate at vsync, nav push/pop slides, and `pageList` pages follow the finger (`pageSwipeInput`). On Android the layers are composited by GLES on a render thread that runs independently of the JS thread (`hosts/android/jni/layer_gpu.c`); iOS and the Mac use a Core Animation presenter. Use `env.layers` for motion rather than an `env.timer` repaint loop.
- **Scrolling is still row-stepped:** `scrollList` does not follow the finger on any panel. A swipe (≥70px in <300ms, `_runtime.js` defaults) moves it one row and JS re-renders the list; a slow drag does nothing. There is no compositor-driven scroll, so `pageList` remains the default for lists on LCD too.

## Device

Target: Minimal Phone (MP series), 600×800 e-ink display, physical QWERTY keyboard. The manifest includes HOME category so it can serve as the default launcher. The optional `com.minimalcompany.minimalrefreshservice` library is declared for e-ink refresh control.
