# Kindle Tools

Reusable host-side tooling for the Kindle Berrry OS bring-up.

## Files

- `prepare-springbreak.sh`: downloads the latest SpringBreak release into
  `tools/kindle/artifacts`, copies the hello-world scriptlet, creates the macOS
  CLI launcher, and builds the wrapper app.
- `build-springbreak-wrapper.sh`: rebuilds only
  `tools/kindle/artifacts/SpringBreakWrapper.app`.
- `build-berrry-kindle-helper.sh`: rebuilds only
  `tools/kindle/artifacts/BerrryKindleHelper.app`.
- `prepare-community-tools.sh`: downloads and stages KUAL/PEKI, MRPI, KTerm,
  and USBNetLite for copying through `BerrryKindleHelper.app`.
- `configure-usbnet-macos.sh`: configures the macOS `RNDIS/Ethernet Gadget`
  service for USBNetLite without taking over the default route.
- `ssh-kindle-usbnet.sh`: SSH wrapper for the USBNetLite endpoint using a
  repo-local ignored known-hosts file under `tools/kindle/artifacts`.
- `connect-wifi-usbnet.sh`: connects Kindle `wlan0` to Wi-Fi from USBNet with
  `wpa_cli` and `udhcpc`, useful when the display is not readable. The
  password comes from a prompt, `--psk-file` or `KINDLE_WIFI_PSK`, and travels
  inside the script on SSH stdin, never on a command line.
- `install-usbnet-ssh-key.sh`: appends a host public key to USBNetLite's
  Dropbear `authorized_keys` file.
- `prepare-alpine-rootfs.sh`: downloads and verifies the pinned Alpine armv7
  minirootfs under ignored artifacts for the planned chroot image.
- `pins.txt` / `pins.sh`: version + sha256 for every third-party download the
  USBNet installers make (Alpine minirootfs, Claude Code ELF). A mismatch, or a
  `TODO` hash, stops the install; bump a pin in its own commit.
- `probe-alpine-userland-usbnet.sh`: captures Kindle loop/ext4/chroot/tooling
  prerequisites for the Alpine userland plan into ignored artifacts.
- `build-codex-armv7.sh`: fetches upstream `openai/codex` under ignored
  artifacts and builds a static Rust ARMv7 musl Codex CLI binary.
- `install-codex-usbnet.sh`: stages the exported ARMv7 Codex binary to the
  Kindle over USBNet, installs it into Alpine as `/usr/local/bin/codex`, and
  captures version/help smoke output.
- `build-fx-armv7.sh`: fetches pinned Vercel Fx v0.0.14, applies the local
  32-bit compatibility patch, and cross-builds a static ARMv7 musl binary.
- `install-fx-usbnet.sh`: installs the exported Fx binary into the Kindle
  Alpine image and runs version, status, and doctor checks. See
  [`docs/kindle-fx.md`](../../docs/kindle-fx.md).
- `prepare-fx-usbms.sh`: stages a granular Fx-only extension update for
  `BerrryKindlePush.app`, providing a USB-storage fallback when USBNet is down
  without replacing the Alpine image or persistent extension data.
- `install-claude-code-usbnet.sh`: downloads the pinned (`pins.txt`)
  official linux-arm64 Claude Code release, checks its sha256, unpacks its JS bundle with `scripts/unpack-claude.js`, pushes
  `cli.js` + the `Bun.*` shim into the Alpine image, and installs
  `/usr/local/bin/claude`. Actions: `install`, `fetch`, `status`, `version`.
  See [`docs/kindle-claude-code.md`](../../docs/kindle-claude-code.md).
- `codex-armv7-build.patch`: local build patch applied to the ignored upstream
  checkout for Kindle ARMv7 musl vendored OpenSSL settings.
- `codex-armv7-linux-sandbox.patch`: local build patch for Codex linux-sandbox
  ARMv7 syscall typing and unsupported network seccomp handling.
- `pagable-armv7-size.patch`: local build patch for the `pagable` 0.4.1 ARMv7
  layout assertion.
- `zigcc-armv7-musleabihf.sh`, `zigar.sh`, and `zigranlib.sh`: Zig tool
  wrappers used by the Codex ARMv7 cross-build.
- `install-alpine-usbnet.sh`: host-driven USBNet installer for the Alpine
  armv7 rootfs image at `/mnt/us/extensions/berrry-os/alpine/alpine.img`.
- `smoke-alpine-usbnet.sh`: verifies the installed Alpine image, baseline
  Node/tool packages, and live Terminal launch through `berrry-alpine-shell`.
- `run-usbnet-probe.sh`: builds, deploys, runs, and imports the native,
  framebuffer, or input probe over SSH/USBNet.
- `run-js-usbnet.sh`: builds, deploys, runs, and imports the Kindle-native
  QuickJS Berrry app runner over SSH/USBNet.
- `build-berrry-os-extension.sh`: stages a persistent KUAL extension under
  `tools/kindle/artifacts/berrry-os-extension/extensions/berrry-os`.
- `build-berrry-booklet.sh`: builds the experimental registered Kindle appmgr
  booklet jar used to launch/stop Berrry OS like KUAL.
- `install-berrry-os-usbnet.sh`: builds, installs, runs, and imports reports
  from the persistent `/mnt/us/extensions/berrry-os` install over SSH/USBNet.
- `install-berrry-booklet-usbnet.sh`: installs the persistent extension,
  registers `com.berrry.os.booklet` in Kindle appreg, and optionally launches
  a target through appmgr.
- `control-berrry-os-usbnet.sh`: starts, stops, restarts, checks status, tails
  logs, recovers the screen, and imports reports from the persistent Berrry OS
  extension over SSH/USBNet.
- `smoke-berrry-os-host.sh`: host QuickJS smoke matrix for route persistence,
  child state persistence, keyboard dismissal, Terminal PTY/keyboard startup,
  swipe input, and renderer API coverage.
- `smoke-berrry-os-usbnet.sh`: Kindle USBNet smoke matrix for persistent
  extension route restore/back, keyboard dismissal, swipe input, and atomic
  temp cleanup.
- `smoke-berrry-booklet-usbnet.sh`: Kindle USBNet smoke matrix for the appmgr
  booklet path. It verifies Home launch, appmgr stop, Terminal launch, mono
  font selection, and input grab; by default it leaves Terminal running.
- `build-berrry-native-hello.sh`: cross-compiles the static ARM Linux native
  hello-world binary with Zig and copies its runner into artifacts.
- `build-berrry-fb-hello.sh`: cross-compiles the static ARM Linux framebuffer
  probe with Zig and copies its runner into artifacts.
- `build-berrry-input-hello.sh`: cross-compiles the static ARM Linux input
  probe with Zig and copies its runner into artifacts.
- `build-berrry-js-runner.sh`: downloads pinned QuickJS source into ignored
  artifacts, cross-compiles the static ARM hard-float Berrry JS runner, and
  stages real Berrry JS files for Kindle execution.
- `SpringBreakWrapper.swift`: small AppKit wrapper that runs
  `springbreak-darwin`, displays output, and auto-selects `/Volumes/Kindle`.
- `SpringBreakWrapper.Info.plist`: bundle metadata and removable-volume usage
  description for the wrapper app.
- `BerrryKindleHelper.swift`: small AppKit helper that copies staged community
  tools plus the hello-world scriptlet/probe binaries to the mounted Kindle,
  imports reports, and scans for common jailbreak tools.
- `BerrryKindleHelper.Info.plist`: bundle metadata and removable-volume usage
  description for the helper app.
- `berrry-hello.sh`: post-jailbreak scriptlet used for first shell execution
  and device report capture.
- `berrry-native-hello.c`: native ARM Linux hello-world probe.
- `berrry-native-run.sh`: scriptlet/runme wrapper that copies the native binary
  from `/mnt/us` to `/tmp` before execution because `/mnt/us` is `noexec`.
- `berrry-fb-hello.c`: direct `/dev/fb0` grayscale framebuffer probe.
- `berrry-fb-run.sh`: scriptlet/runme wrapper that copies the framebuffer
  binary from `/mnt/us` to `/tmp`, executes it, then asks `eips` to refresh.
- `berrry-input-hello.c`: direct `/dev/input/event1` touch probe that logs
  evdev events and draws touch marks on `/dev/fb0`.
- `berrry-input-run.sh`: scriptlet/runme wrapper that copies the input binary
  from `/mnt/us` to `/tmp` before execution.
- `build-berrry-js-runner.sh` builds the Kindle-native Berrry JS runtime from
  `../../engine/*.c` (the shared QuickJS engine) plus `../../engine/hosts/kindle.c`
  (the Kindle host); it used to be the single file `berrry-js-runner.c`. It embeds
  QuickJS, evaluates `_stdlib.js`, loads a CommonJS Berrry widget/app, and
  draws through a minimal grayscale framebuffer ctx implementation. It has a
  small CommonJS resolver/cache for relative files, module-root/lib files, and
  `data/providers/<name>/index.js`, JSON-backed top-level `env.state`
  persistence via `--state`, child-state and route-session sidecars, staged
  child `env.render()`, bounded `env.fs` writes under extension `data`, route
  params/back stack, unsupported-route fallback, a Berrry-owned JS keyboard
  overlay, soft-key Ctrl/Shift handling, joystick drag input, whole-context JS
  hot reload for interactive sessions, a Kindle/Linux PTY bridge for
  `app.terminal@full`, and the Android-parity platform APIs listed below.
- `berrry-js-run.sh`: scriptlet/runme wrapper that copies the JS runner from
  `/mnt/us` to `/tmp`, then renders the staged `app.clock@full` JS file.
- `berrry-os-kual.sh`: KUAL extension launcher for the persistent install. It
  stores apps/libs under `/mnt/us/extensions/berrry-os` and only copies the
  executable to `/var/tmp/berrry-os` because `/mnt/us` is mounted noexec.
- `berrry-os-control.sh`: Kindle-side live-session control helper used by KUAL
  and USBNet. It backgrounds interactive Home, records `berrry-os-live.log`,
  stops the runner, asks appmgr/KPP to repaint the saved Kindle surface on
  normal stop/recover, and exposes a runner-only `kill` action for booklet
  lifecycle callbacks.
- `berrry-os-menu.json`: KUAL menu for Berrry OS app/widget smoke targets,
  including Terminal.
- `berrry-alpine-shell`: Kindle-side Terminal wrapper that loop-mounts the
  Alpine ext4 image, binds runtime filesystems, and enters the chroot shell.

## Usage

```sh
tools/kindle/prepare-springbreak.sh
open tools/kindle/artifacts/SpringBreakWrapper.app
```

If macOS blocks removable-volume writes, grant `SpringBreak Wrapper.app`
Removable Volumes or Full Disk Access in Privacy & Security, then quit and
reopen the app.

After jailbreak cleanup, install the Berrry smoke-test script:

```sh
tools/kindle/build-berrry-native-hello.sh
tools/kindle/build-berrry-fb-hello.sh
tools/kindle/build-berrry-input-hello.sh
tools/kindle/build-berrry-js-runner.sh
tools/kindle/build-berrry-kindle-helper.sh
open tools/kindle/artifacts/BerrryKindleHelper.app
```

Then eject and unplug the Kindle. Run the script smoke test by tapping
`Berrry Hello`, or run the native smoke test by tapping `Berrry Native Hello`
or searching `;log runme`. If JS runner artifacts exist, `runme.sh` points to
`Berrry JS Runner`; otherwise it falls back through input, framebuffer, native,
then scriptlet smoke tests.

The helper writes its last import/install/tool-scan log to:

```text
tools/kindle/artifacts/berrry-helper-last.log
```

Do not commit files under `tools/kindle/artifacts`; those are downloaded or
generated artifacts.

## Community Helpers

Prepare the current PW5/firmware-5.19.2 helper stack:

```sh
tools/kindle/prepare-community-tools.sh
open tools/kindle/artifacts/BerrryKindleHelper.app
```

This stages and installs:

- `documents/KUAL.jar` and `documents/KUAL.sh` from PEKI.
- `extensions/MRInstaller` and `mrpackages` from the KHF MRPI package.
- `extensions/kterm` from the KTerm `armhf` release.
- `mrpackages/Update_usbnetlite_1.0.P_install_khf_11thgenplus.bin`.

After the helper copies files, eject and unplug the Kindle. Tap `KUAL` in the
Kindle library once. Then search `;log mrpi` to install the staged MR package
for USBNetLite. Do not enable USB networking until you are ready to switch from
USB storage mode to SSH/network mode.

On later helper runs, if KUAL, MRPI, KTerm, and USBNetLite install markers are
already present, the helper skips the community copy and removes the staged
USBNetLite MRPI `.bin` if MRPI left or a previous helper run restored it.

## USBNetLite

After enabling USBNetLite from KUAL, the Kindle appears on macOS as
`RNDIS/Ethernet Gadget` instead of `/Volumes/Kindle`. Configure the host side:

```sh
tools/kindle/configure-usbnet-macos.sh
```

Expected endpoint:

```text
Mac:    192.168.15.201/24 on RNDIS/Ethernet Gadget
Kindle: 192.168.15.244
SSH:    root@192.168.15.244
Pass:   kindle
```

Connect:

```sh
tools/kindle/ssh-kindle-usbnet.sh
```

Connect Kindle Wi-Fi from USBNet when the on-device Settings screen is not
usable:

```sh
tools/kindle/connect-wifi-usbnet.sh --ssid "Homebrew Club"         # prompts
tools/kindle/connect-wifi-usbnet.sh --ssid "Homebrew Club" --psk-file ~/wifi.psk
```

Install a public key after password login is working:

```sh
tools/kindle/install-usbnet-ssh-key.sh
```

Run existing probes without remounting USB storage:

```sh
tools/kindle/run-usbnet-probe.sh native
tools/kindle/run-usbnet-probe.sh fb
tools/kindle/run-usbnet-probe.sh input 12000
tools/kindle/run-js-usbnet.sh clock-app
tools/kindle/run-js-usbnet.sh stopwatch
tools/kindle/run-js-usbnet.sh clock
tools/kindle/run-js-usbnet.sh date
```

## Alpine Userland

Prepare the pinned Alpine v3.24 armv7 minirootfs locally:

```sh
tools/kindle/prepare-alpine-rootfs.sh
```

Review the host-side USBNet install actions without touching the Kindle:

```sh
tools/kindle/install-alpine-usbnet.sh --dry-run
```

Install the extension wrapper, upload the minirootfs, create the ext4 image if
missing, extract Alpine, configure v3.24 `main` and `community`, and install the
baseline packages:

```sh
tools/kindle/install-alpine-usbnet.sh
```

The first install writes:

```text
/mnt/us/extensions/berrry-os/alpine/alpine.img
/mnt/us/extensions/berrry-os/cache/alpine-minirootfs-3.24.1-armv7.tar.gz
/mnt/us/extensions/berrry-os/reports/alpine-install.log
/var/tmp/berrry-alpine-root
```

Useful follow-up commands:

```sh
tools/kindle/install-alpine-usbnet.sh status
tools/kindle/install-alpine-usbnet.sh mount
tools/kindle/install-alpine-usbnet.sh unmount
tools/kindle/install-alpine-usbnet.sh --image-size-mb 2048 grow
tools/kindle/install-alpine-usbnet.sh shell
tools/kindle/smoke-alpine-usbnet.sh
```

Set `ALPINE_IMAGE_SIZE_MB=2048` before the first install for a larger image, or
`--skip-apk` to stop after rootfs extraction and repository setup. The installer
does not overwrite or remove an existing `alpine.img`; move that file aside
manually if you intentionally want a fresh image.

To grow an existing image later, stop the Berrry Terminal first so Alpine is not
mounted, then run:

```sh
tools/kindle/install-alpine-usbnet.sh --image-size-mb 2048 grow
```

The grow path extends the image file, runs `e2fsck -fy`, then `resize2fs`.

Operational caveats:

- `/mnt/us` is rw but noexec FUSE. The image and Berrry files live there, but
  executables must run from the mounted ext4 image or `/var/tmp`. Inside
  Alpine, `/workspace` is the installed Berrry extension root and `/kindle`
  exposes the complete `/mnt/us` volume.
- `losetup -f` may report `/dev/loop1` while the usable device node is
  `/dev/loop/1`; the installer and wrapper use `mount -o loop` first and only
  fall back to explicit loop attach.
- `/var` and `/tmp` are 64 MB tmpfs, so the rootfs is mounted there but package
  data must stay in the ext4 image.
- The PW5 is ARMv7 with limited RAM. Node/npm and shell tools are plausible;
  local Rust builds and Codex native builds should be cross-built elsewhere.

## Codex ARMv7 Cross-Build

Fetch the current upstream OpenAI Codex source into ignored artifacts:

```sh
tools/kindle/build-codex-armv7.sh fetch
```

Build and export the ARMv7 musl CLI:

```sh
tools/kindle/build-codex-armv7.sh build
```

Current exported path:

```text
tools/kindle/artifacts/codex-armv7/codex
```

The exported binary is static ARMv7 EABI5 musl and stripped by default. The
first successful host build produced a roughly 220 MB `codex` artifact from
upstream `openai/codex` commit `bb5054f`.

Install it into the Kindle Alpine image over USBNet:

```sh
tools/kindle/install-codex-usbnet.sh install
tools/kindle/install-codex-usbnet.sh smoke
tools/kindle/install-codex-usbnet.sh doctor
tools/kindle/install-codex-usbnet.sh login-status
tools/kindle/install-codex-usbnet.sh login-device
tools/kindle/install-codex-usbnet.sh status
```

Smoke output is captured in:

```text
tools/kindle/artifacts/kindle-codex-smoke.txt
```

The helper applies repo-local patches inside the ignored upstream checkout for
ARMv7 vendored OpenSSL, `pagable` layout, and Codex linux-sandbox syscall
typing. It also creates an ignored support `libatomic.a` archive and strips
Rust self-contained CRT startup objects in the Zig cc wrapper so Zig can supply
its musl startup objects.

Default build knobs are tuned for iteration:

```text
CODEX_SKIP_BWRAP_BUILD=1
CODEX_RELEASE_LTO=false
CODEX_RELEASE_CODEGEN_UNITS=16
CODEX_STRIP=1
```

Verified so far on the PW5 Alpine image:

```text
codex --version      codex-cli 0.0.0
codex exec --help    ok
curl api.openai.com  HTTPS reachable
codex doctor         runs; reports missing auth
codex target         Berrry Terminal shows Codex sign-in UI
```

Launch Codex in the Berrry Terminal:

```sh
tools/kindle/install-berrry-os-usbnet.sh --install-only
tools/kindle/control-berrry-os-usbnet.sh restart codex
```

The `codex` target uses the extension-local `berrry-codex-shell` wrapper,
mounts Alpine through `berrry-alpine-shell codex`, and runs
`/usr/local/bin/codex` from `/workspace`.

The current ARMv7 package exports only the main `codex` binary. It does not
ship `/usr/local/bin/codex-code-mode-host`, so `berrry-alpine-shell codex`
defaults to `gpt-5.5` and passes `-c features.code_mode=false`,
`-c features.code_mode_host=false`, and `-c features.code_mode_only=false` at
launch. Set `BERRRY_CODEX_MODEL` before launch to override the model. If the
screen shows a Code Mode host missing warning, reinstall/relaunch with the
current wrapper.

The tested Kindle kernel cannot create the user namespaces needed by Codex's
Linux sandbox. The Codex target therefore also passes
`-c approval_policy="never"` and `-c sandbox_mode="danger-full-access"`, which
the TUI reports as `YOLO mode`.

The bundled sandbox helper is still skipped. Next step is completing Codex auth
with `login-device` or the on-screen device-code flow, then running a tiny
no-sandbox prompt on the Kindle.

## Fx ARMv7 Cross-Build

Fx has no official ARMv7 release, so the Kindle build is pinned to upstream
v0.0.4 and Zig 0.16.0. The build helper downloads a checksummed host Zig when
`FX_ZIG` is not set, verifies the upstream commit, applies
`fx-armv7.patch`, and exports a static musl binary:

```sh
tools/kindle/build-fx-armv7.sh build
tools/kindle/build-fx-armv7.sh status
```

Install and verify it through the connected Kindle's USBNet endpoint:

```sh
tools/kindle/install-fx-usbnet.sh install
tools/kindle/install-fx-usbnet.sh smoke
tools/kindle/install-fx-usbnet.sh doctor
```

If the Kindle will expose USB storage but USBNet will not establish carrier,
prepare the non-destructive push bundle instead:

```sh
tools/kindle/prepare-fx-usbms.sh
open tools/kindle/artifacts/BerrryKindlePush.app
```

After all nine copies succeed, eject/unplug the Kindle, reopen KUAL, and
launch `Berrry OS > Apps > Fx Terminal`. The cached binary self-installs into
Alpine on that first launch.

Launch the dedicated Berrry terminal profile after installing the current
extension bundle:

```sh
tools/kindle/install-berrry-os-usbnet.sh --install-only
tools/kindle/control-berrry-os-usbnet.sh restart fx
```

The launcher mounts the installed Berrry extension at `/workspace`, exposes
the complete Kindle USB volume at `/kindle`, stores Fx state under `/root/.fx`,
and sets `FX_AUTO_UPGRADE=0` because upstream does not publish an ARMv7 updater
artifact. Use `tools/kindle/install-fx-usbnet.sh login` for the Vercel
device-code flow, or run `fx setup` in the terminal for an AI Gateway API key.
When the local ARMv7 build exists, the extension builder also stages it as
`cache/fx-armv7`; the Fx launcher installs or updates that cached binary inside
Alpine automatically. Full notes are in
[`docs/kindle-fx.md`](../../docs/kindle-fx.md).

## Persistent Berrry OS Extension

Build a KUAL-friendly extension tree locally:

```sh
tools/kindle/build-berrry-os-extension.sh
```

Install it over USBNet and run the Clock app from the persistent path:

```sh
tools/kindle/install-berrry-os-usbnet.sh clock-app
```

Run Home, Notes, or Files:

```sh
tools/kindle/install-berrry-os-usbnet.sh home
tools/kindle/install-berrry-os-usbnet.sh notes
tools/kindle/install-berrry-os-usbnet.sh files
```

Run the same app as a timed interactive foreground session:

```sh
BERRRY_OS_INTERACTIVE=1 BERRRY_OS_DURATION_MS=60000 \
  tools/kindle/install-berrry-os-usbnet.sh clock-app
```

Install/update the extension without launching a target:

```sh
tools/kindle/install-berrry-os-usbnet.sh --install-only
```

Control a persistent live Home session over USBNet:

```sh
tools/kindle/control-berrry-os-usbnet.sh start home
tools/kindle/control-berrry-os-usbnet.sh status
tools/kindle/control-berrry-os-usbnet.sh logs 80
tools/kindle/control-berrry-os-usbnet.sh stop
tools/kindle/control-berrry-os-usbnet.sh recover
```

`stop` and `recover` intentionally do not clear the screen or paint a Berrry
message. They mark a deliberate stop, kill the framebuffer runner, request the
saved appmgr context/view back, and issue a full panel refresh. This mirrors the
useful part of KUAL's behavior: KUAL itself is a registered Kindle booklet, so
appmgr owns its foreground/return lifecycle.

The matching KUAL menu entries are `Start Home Live`, `Stop Live`,
`Restart Home Live`, and `Live Status`.

### Registered Booklet Prototype

KUAL returns cleanly because it is a real Kindle booklet registered with
appmgr. Berrry now has the same experimental path:

```sh
tools/kindle/build-berrry-booklet.sh
tools/kindle/build-berrry-os-extension.sh
tools/kindle/install-berrry-booklet-usbnet.sh --install-only
```

The extension build includes:

```text
/mnt/us/extensions/berrry-os/bin/BerrryBooklet.jar
```

The installer registers app id `com.berrry.os.booklet` in
`/var/local/appreg.db`. Launch through appmgr:

```sh
tools/kindle/install-berrry-booklet-usbnet.sh home
tools/kindle/install-berrry-booklet-usbnet.sh terminal
tools/kindle/install-berrry-booklet-usbnet.sh codex
```

This is currently a headless launcher booklet: appmgr owns the lifecycle, while
the Berrry framebuffer runner owns the visible UI. The host launcher writes the
requested target to `/mnt/us/extensions/berrry-os/state/booklet-target.txt`
before asking appmgr to start the booklet.

Booklet logs are written on-device at:

```text
/mnt/us/extensions/berrry-os/reports/berrry-booklet.log
```

The booklet calls `berrry-os-control.sh kill` during stop/destroy so appmgr can
own the Amazon surface handoff. Use the older KUAL/USBNet `stop` action when
you need the raw-fb runner to restore a saved surface itself.

All USBNet SSH/SCP helpers use `KINDLE_USBNET_CONNECT_TIMEOUT` seconds for
connection setup, defaulting to 5, so a disconnected Kindle fails quickly:

```sh
KINDLE_USBNET_CONNECT_TIMEOUT=2 tools/kindle/install-berrry-booklet-usbnet.sh --install-only
```

Implementation note: KUAL gets root by writing a temporary launcher script and
running it with `/var/local/mkk/su -s /bin/ash -c <script>` when the jailbreak's
`gandalf` helper is present. The Berrry booklet follows the same pattern; a
plain Java booklet shell cannot open `/dev/fb0` or `/dev/input/event1` on this
device.

Current status on 2026-08-04: the jar builds locally, is packaged into the
extension, and registers on-device. Home and Terminal launch through appmgr with
`fb=yes` and `interactive_grab=1`; Terminal starts the Alpine-backed shell.
Stopping `app://com.berrry.os.booklet` kills the root framebuffer runner through
the booklet lifecycle and returns surface ownership to appmgr. Codex and longer
repeated launch/return/watchdog tests are still pending.

Latest live check: after reinstalling the pushed build on 2026-08-04 UTC,
Terminal launched through the booklet with
`mono_font=/mnt/us/extensions/berrry-os/fonts/mono.ttf`, `term_start ok=1`,
`fb=yes`, and `interactive_grab=1`.

Terminal/code text uses the same font selection contract as Android:
`ctx.setFont(size, "mono")` selects the runner's `mono_font`, while normal UI
text keeps the default face. The extension bundles the repo's
`testbed/fonts/DroidSansMono.ttf` as `fonts/mono.ttf`, so Kindle Terminal uses
the Android-like face instead of the stylized Kindle system mono fonts. Override
with `BERRRY_KINDLE_MONO_FONT=/path/to/font.ttf`.

Run the current host and Kindle smoke matrices:

```sh
tools/kindle/smoke-berrry-os-host.sh
tools/kindle/smoke-berrry-os-usbnet.sh
tools/kindle/smoke-berrry-booklet-usbnet.sh
```

## Platform API parity with Android

The runner implements the Android `env`/`ctx` surface wherever the Kindle has
the capability to back it:

```text
same on both        ctx.* (all 22 draw calls), env.state/cache/cacheShared/
                    scratch, render/renderIcon, navigate/back/close,
                    timer/timeout, fs.* (10), term* (13), hitZone, input,
                    showKeyboard/hideKeyboard, system/screen/metrics
kindle-only         capabilities, metrics, screen.dpiSource, route sidecars,
                    swipe dx/dy, JS keyboard overlay
added for parity    http (curl child), image/imageInfo/imageLuma/imagePixels
                    (stb_image), blitLuma+image dithering (bayer/atkinson),
                    clipboard.get/set (file-backed), spec, real battery
android-only, N/A   web.* (no WebView), jni.* + content.* (no JVM), and the
                    JS providers behind them: audio, camera, gps, telephony,
                    sms, haptics. consumeAlarmFire (no wake-alarm API).
```

`env.http` shells out to `curl` (`/usr/bin/curl` on Kindle), returns
`{status, body, json, error}`, allows 8 concurrent requests, and wakes the
interactive loop through `poll()` when a response lands. `capabilities.network`
reports whether curl was found. `env.clipboard` is file-backed
(`state/clipboard.txt`) — enough for copy/paste between Berrry apps, since the
Kindle has no system clipboard.

Interactive Kindle sessions hot-reload JS by default. The runner watches the
extension module root with `inotify` (one watch per directory, added to the same
`poll()` set as evdev and the PTYs), so an edit wakes the loop immediately
instead of being found by a timer. Events naming a non-`.js` file are ignored, so
state sidecars, reports and the live log cause no work. After a ~120 ms debounce
(which coalesces a multi-file `scp`/`rsync` deploy into one reload) the runner
confirms the change with an mtime scan, saves state/routes, rebuilds the whole
QuickJS context, restores the active route, and renders a new frame. Native PTYs
survive, so Terminal shells stay alive; `env.state` and route sidecars persist,
while `env.cache`, `env.cacheShared`, and `env.scratch` reset.

Reloads only happen at an idle loop boundary — never mid-gesture with a touch
down or a partial input batch pending.

If `inotify` is unavailable (non-Linux host, `inotify_init1` fails, or the watch
quota runs out mid-tree) the runner logs the reason and falls back to the old
mtime scan. Knobs:

- `BERRRY_HOT_RELOAD=0` / `--no-hot-reload` — disable hot reload.
- `BERRRY_HOT_RELOAD_POLL=1` / `--hot-reload-poll` — force the mtime-scan path.
- `BERRRY_HOT_RELOAD_MS=n` / `--hot-reload-ms n` — scan interval for the
  fallback path, 250–5000 ms (ignored while `inotify` is armed).

Startup logs `hot_reload_watch=1 mode=inotify watches=N ...` (or `mode=poll`).

Useful input environment variables:

- `BERRRY_OS_TAP=x,y`: inject one native-framebuffer tap.
- `BERRRY_OS_HOLD=x,y`: inject one long-press/hold.
- `BERRRY_OS_HOLD_MS=n`: set the physical long-press threshold.
- `BERRRY_OS_SWIPE=left|right|up|down`: inject a swipe.
- `BERRRY_OS_DRAG=x1,y1:x2,y2`: inject a drag with Android-style active/end
  frames.
- `BERRRY_OS_HIT=id`: inject a known hit-zone ID directly.
- `BERRRY_OS_HIT_SEQ=id,id`: inject a comma-separated hit sequence in one
  runner process, useful for route/back smoke tests.
- `BERRRY_OS_INTERACTIVE=1`: read real touches from the Kindle evdev device.
- `BERRRY_OS_INPUT=/dev/input/eventN`: override the default `/dev/input/event1`.
- `BERRRY_OS_DURATION_MS=n`: stop interactive mode after `n` milliseconds.
- `BERRRY_OS_REPORT_EVERY_FRAME=1`: in interactive mode, write the PGM report
  after every touch frame. By default, live interactive frames skip that slow
  debug write and only log `frame_timing`.
- `BERRRY_OS_REFRESH=bare|partial|full|none`: choose the Kindle display
  refresh request. Live sessions default to `partial`.
- `BERRRY_OS_FULL_REFRESH_FIRST=0|1`: do a full refresh on the first live
  frame. Live sessions default to `1`.
- `BERRRY_OS_FULL_REFRESH_EVERY=n`: request a full refresh every `n` frames.
  Live sessions default to `0`; the first frame still gets a full refresh.

Live interactive sessions run `eips` through an asynchronous coalescing
scheduler. Rendering continues into the RAM backbuffer while one panel request
is in flight; newly changed tiles remain pending, then the scheduler copies and
submits only the latest pixels when that `eips` worker completes. There is no
historical frame queue, and touch/PTY handling never waits for `eips`. The
opt-in direct MTK ioctl backend still has no verified completion notification.

Verified Home -> Clock -> Back smoke:

```sh
BERRRY_OS_HIT_SEQ=app:7,back_btn tools/kindle/install-berrry-os-usbnet.sh home
```

Verified Notes + OS keyboard smoke:

```sh
BERRRY_OS_HIT_SEQ=kbd:h,kbd:i,kbd:enter tools/kindle/install-berrry-os-usbnet.sh notes
```

Launch the no-PTY Kindle input/render benchmark with:

```sh
tools/kindle/install-berrry-os-usbnet.sh bench
tools/kindle/control-berrry-os-usbnet.sh restart bench
```

The benchmark can show/hide the shared keyboard and select light, medium, or
heavy drawing load. Tap `PULSE` or type normally, then compare the runner's
`frame_timing` and `key_trace` lines without Terminal/PTY output in the loop.

The shared keyboard is a four-row physical-style layout. It uses ABC/123
layers, sticky Shift/Ctrl, Esc/Tab in the typing rows, Shift+Backspace for
Delete, a Hide key, and one `kbd:joy` drag target for terminal arrows.

The extension builder stages all JS under `apps`, `controls`, `dev`, `widgets`,
`lib`, and `data/providers`, plus curated `vibe/data`. Unsupported Android-only
routes opened from Home land on the Kindle fallback app instead of killing the
runner.

Interactive runs wake the Kindle, temporarily block the screen saver, force eips
day mode, grab the touch device while active, log render/state/refresh timing,
and restore the previous screen-saver block value on exit.

Installed Kindle layout:

```text
/mnt/us/extensions/berrry-os/menu.json
/mnt/us/extensions/berrry-os/bin/berrry-os.sh
/mnt/us/extensions/berrry-os/bin/berrry-js-runner
/mnt/us/extensions/berrry-os/bin/BerrryBooklet.jar
/mnt/us/extensions/berrry-os/lib/_stdlib.js
/mnt/us/extensions/berrry-os/lib/_android.js
/mnt/us/extensions/berrry-os/apps/system/home_launcher@full+scroll__columns~int/index.js
/mnt/us/extensions/berrry-os/apps/**/icon.js
/mnt/us/extensions/berrry-os/controls/**/icon.js
/mnt/us/extensions/berrry-os/dev/**/icon.js
/mnt/us/extensions/berrry-os/apps/time/clock@full/index.js
/mnt/us/extensions/berrry-os/apps/time/stopwatch@full/index.js
/mnt/us/extensions/berrry-os/widgets/display/clock@small__format~str/index.js
/mnt/us/extensions/berrry-os/widgets/display/date@small__format~str/index.js
/mnt/us/extensions/berrry-os/reports/
/mnt/us/extensions/berrry-os/state/
```

KUAL should show a `Berrry OS` submenu with Home, Clock app, Stopwatch app,
Clock widget, and Date widget entries. Reports import to:

```text
tools/kindle/artifacts/berrry-os-last.txt
tools/kindle/artifacts/berrry-os-report.txt
tools/kindle/artifacts/berrry-os-last.pgm
tools/kindle/artifacts/berrry-os-state-clock-app.json
```

## Reviewing widget layout off-device

`render-app-host.sh` renders any widget with the host build of the runner at
real PW5 geometry (1236x1648 @300dpi) and converts the result to PNG, so layout
can be reviewed on a Mac without touching the device.

```sh
tools/kindle/render-app-host.sh app.notes@full
tools/kindle/render-app-host.sh app.files@full --hit row:0     # dispatch a tap
tools/kindle/render-app-host.sh app.food@full --fixture food   # canned data
BERRRY_RENDER_W=600 BERRRY_RENDER_H=800 tools/kindle/render-app-host.sh app.clock@full
```

`--fixture` takes a directory, or a name under `tools/kindle/fixtures/`, and
points `VIBE_DATA` at it via the runner's `--data-root`. Most data-driven apps
(food, recipes, schedule, events...) ship no data in the repo, so without a
fixture a plain render only ever exercises their empty state — the layout and
the code you actually changed never run. Two real crashes were missed that way
during the Kindle app review before this existed.

Note that a widget which throws still prints `render ok`: the exception happens
inside the JS call and the frame completes. The script greps the log for
`JS exception` and shouts about it; don't read `render ok` alone as a pass.

## Reading and running things on a Kindle whose ssh is down

`BerrryKindleHelper.app` copies the whole staged install tree. These two are
scoped to debugging instead, and exist because macOS refuses `/Volumes/Kindle`
to *any* shell -- the removable-volumes TCC grant belongs to an app bundle, so
Terminal gets "Operation not permitted" no matter what it is allowed elsewhere.

- `build-berrry-kindle-inspect.sh` -> `artifacts/BerrryKindleInspect.app`.
  Read-only. Walks the paths in `artifacts/kindle-inspect-paths.txt` (one
  Kindle-relative path per line; a built-in default set covers usbnetlite and
  the extensions tree) and writes `artifacts/kindle-inspect-report.txt`, which
  the shell CAN read. Directories are listed recursively, text files under
  96KB are dumped inline. It never writes to the volume.

- `build-berrry-kindle-runme.sh` -> `artifacts/BerrryKindleRunme.app`.
  Installs `artifacts/kindle-runme.sh` as `/Volumes/Kindle/runme.sh` and
  imports every `berrry-*.txt` result back into `artifacts/`. With ssh down
  this is the whole root-shell loop:

      storage mode -> run the app -> eject + unplug
      -> on device, search  ;log runme   (runs as root)
      -> replug -> run the app again to import the output

- `kindle-ssh-recover.sh`: the scriptlet to copy to `artifacts/kindle-runme.sh`
  when ssh will not come up. Reports usbnetlite config, the `auto` boot marker,
  gadget modules, `usb0`, dropbear processes, pidfiles and listening sockets,
  and clears a dropbear pidfile only when no live sshd owns it.

USBNetLite's sshd is started by `usbnetwork` as `pidfile exists ? stop : start`,
on every call, so one KUAL toggle flips both the network and sshd. If they ever
fall out of phase the toggle that raises the network is the one that kills sshd.
With no pidfile present the next toggle is guaranteed to take the start branch.

## Host input gates

Run against `artifacts/berrry-js-runner-host`; no device needed. Each pins a
piece of the dispatch contract in `docs/input-event-system.md`:

- `input-dispatch-sweep.sh` — ownership and bubbling across the dev fixtures.
- `owner-lock-test.sh` — step 3': two children expose the same hit id and swap
  positions between DOWN and UP. The original child must receive one cancel,
  the replacement must receive nothing, and neither may activate. A stable
  control tap still fires its original child exactly once.
- `inline-widget-test.sh` — the terminal's inline widgets end to end: a real
  PTY prints one, a real tap lands on it, the reply returns as PTY input.
- `focus-test.sh` — the keyboard-focus contract (step 6): a tap moves focus to
  the zone's owner, keys go to the focused widget instead of the nav top,
  Escape blurs user-set focus rather than popping the screen, and a host's
  `{focus:true}` seed is tagged apart from a tap so it absorbs nothing. Focus is
  runtime state, so it is read from `--dump-zones` (`focus=<owner> src=tap|seed`)
  rather than from any JS state file.
- `modal-host-test.sh` — the fullscreen half of the same contract:
  `modal_host` + an embedded child, the child holding runtime focus, and the
  answer travelling out through the caller's result token. Needs the runner's
  `--cache-shared`, since the host reads its child spec from
  `cacheShared('_modalData')` and would otherwise render only "No modal data".
- `back-claim-test.sh` — Back/Escape claim semantics, including that a modal
  pops exactly once.
- `subview-back-audit.sh` — the other half of the Back contract: a Back that
  closes a SUB-VIEW must `claimed()`, or it closes the sub-view and pops the
  screen too. Drives each widget the way a user does (open the sub-view with a
  real tap/keystroke, then Escape) and asserts closed + `handled=1` + zero pops,
  with a control row for "plain Escape still pops". Seeding state does not work
  for this: `init()` fills in whatever a partial seed left out, so the sub-view
  comes back already closed and the row passes for the wrong reason. A second
  section taps to OPEN each sub-view and asserts the state changed — a
  Back-only `onInput` has to return `true`, not `false`, for what it declines,
  or it skips the very frame its render-time handler needed.
- `back-double-pop-audit.sh` — every widget that calls `env.back()`, checked
  for the detect-and-pop double pop (recognising Back *and* popping, when the
  unclaimed event already pops). Counts `back=1` + `back_empty=1` against a
  baseline run with an inert hit, so a widget that pops for unrelated reasons
  (`gallery_image` on an empty roll) does not read as a false positive. It
  needs every pop request to count: the kernel's nav queue
  (`lib/_runtime.js` navRequest/navNext) keeps each one, where the old boolean
  `lastBack` collapsed the widget's pop and the runtime's pop into one. Blind spot:
  a widget whose Back handler never runs on the host (the terminal's does not
  — no PTY) reports its baseline, so a device check is still the proof.
- `nav-policy-test.sh` — the kernel's navigation and instance-lifetime policy
  as the QuickJS engine applies it, against the `dev/navtest@full` fixture:
  8 screens max (a 9th push is refused), Back at the root is a counted no-op,
  a covered screen is neither destroyed nor re-inited and gets its timer back,
  a popped parameterized screen is destroyed, a singleton survives its pop.
  `node tools/test-kernel-policy.js` checks the same policy in the kernel alone,
  plus the LRU victim, `env.close` and the state-save debounce.

Both audits pass `--fakes app/testbed/fixtures/contacts.json`. Without it,
every widget that touches an Android content provider or a WebView (browser,
camera, contacts, email, map, eventedit) throws on its first frame and reports
SKIP — a green list covering nothing. `--fakes` installs a fixture-backed
`env.jni` (shared verbatim with the Android offscreen testbed via
`app/testbed/fake_jni_prelude.h`) and an inert `env.web` with a real tab model.
Fixture shape:

    { "perm": {"*": "granted"},
      "content": { "<table>": [ {"col": "val", ...}, ... ] } }

The table name comes from the uri: the last path segment of a
`content://...` string, or the last segment of the class for the
`{cls, field}` form (`ContactsContract$CommonDataKinds$Phone` → `phone`).
Caveat, same as the testbed's: a widget whose `init()` overwrites a state field
clobbers `--state` on the first render — fixtures fix data, not init-forced
state.

## Hardware input gates

- `kindle-dispatch-gate.sh`: runs the input-dispatch contract on the device
  over usbnet -- ownership (collide), bubbling (both rows), and the inline
  widget loop (box and url form: cold first tap, key without focus, and tap
  field / type / Enter), and the modal path (seeded shared cache: child
  renders, owns its zones, holds focus, and its answer reaches the caller's
  result token). 18 assertions.

  Every one has a faster host equivalent (`inline-widget-test.sh`,
  `input-dispatch-sweep.sh`). This exists for what the host cannot see: the
  on-screen keyboard is a real widget here, so a typed character arrives as a
  tap on a zone another widget owns; the terminal's shell is an Alpine chroot
  invoked with `env -i`, so screen fixtures go in the chroot's
  `/etc/profile.d`; and the panel is 1236x1648, which moves every coordinate.

  Push the runner under test first (both copies), then run:

      scp .../artifacts/berrry-js-runner root@KINDLE:/mnt/us/extensions/berrry-os/bin/
      scp .../artifacts/berrry-js-runner root@KINDLE:/mnt/us/bt/
      bash tools/kindle/kindle-dispatch-gate.sh
