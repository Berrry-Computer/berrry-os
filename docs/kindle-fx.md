# Fx on Berrry OS for Kindle

This port runs Vercel's Fx coding agent inside the existing Alpine armv7
chroot. Berrry OS remains the display, touch keyboard, and PTY host; Fx sees
the installed Berrry extension at `/workspace`, sees the complete Kindle USB
storage at `/kindle`, and persists its profile in `/root/.fx` inside the Alpine
image.

## Build

Upstream Fx v0.0.20 does not publish an ARMv7 binary. Build the pinned source
and local compatibility patch on macOS arm64/x86_64 or Linux arm64/x86_64:

```sh
hosts/kindle/build-fx-armv7.sh build
```

The helper verifies upstream commit
`1da8221cafc4df7893d5afd78ede6b93f1413837` (tag v0.0.20), obtains a checksummed
Zig 0.17.1 toolchain (Fx's `minimum_zig_version`) unless `FX_ZIG` is set, and targets `arm-linux-musleabihf`. Output is
ignored by Git at:

```text
hosts/kindle/artifacts/fx-armv7/fx
```

Zig has no 64-bit `@atomicRmw`/`@cmpxchg` on 32-bit ARM ("expected 32-bit
integer type or smaller"), and v0.0.20 keeps dozens of `std.atomic.Value(u64)`
and `(i64)` counters. Instead of rewriting each one, the ARMv7 build compiles
against a std copy with `hosts/kindle/fx-armv7-zig-std-atomic64.patch`: on
32-bit ARM a `std.atomic.Value` wider than 32 bits goes through a striped spin
lock keyed by its address, with the layout unchanged (still `extern struct {
raw: T }`, so Fx's pointer casts onto mmap'd flight-recorder segments line
up); every other target and width compiles to the builtins as before. Checked
on a real ARMv7 CPU (MP01 in AArch32 mode, 4 threads x 200k `fetchAdd`, plus
load/store/swap/cmpxchg/fetchMax across the 32-bit boundary).

`hosts/kindle/fx-armv7.patch` then covers what the std cannot: `agents.zig`'s
raw `@atomicLoad/@cmpxchgWeak(u64)` token totals go through a
`std.atomic.Value(u64)` view of the same word; five `@fieldParentPtr` sites
(request recovery, zstd reader, terminal backend, MCP process list) get the
`@alignCast` 32-bit layouts need; two `usize`/`u64` casts (session history
length, MCP tool count); ARMv7 in the upgrade platform table; and the
`$SHELL` and `git` paths for Android (docs/fx-on-device.md). Zig 0.17 removed
`zig build --zig-lib-dir`, so the Android build passes its patched std through
the `ZIG_LIB_DIR` environment variable. Auto-upgrade is disabled at runtime because the Fx
release service has no corresponding ARMv7 artifact; upgrade by rebuilding and
reinstalling a reviewed source revision.

## Install and verify

Enable USBNetLite on the Kindle, connect its USB gadget interface, then run:

```sh
hosts/kindle/install-fx-usbnet.sh install
hosts/kindle/install-fx-usbnet.sh smoke
hosts/kindle/install-fx-usbnet.sh doctor
```

The installer stages the binary under the Berrry extension cache and copies it
into the mounted Alpine image as `/usr/local/bin/fx`. Smoke output is saved in
the ignored `hosts/kindle/artifacts/kindle-fx-smoke.txt` file.

The extension builder also includes an existing local Fx artifact as
`cache/fx-armv7`. On launch, `berrry-alpine-shell fx` compares that cached copy
with `/usr/local/bin/fx` and atomically installs it when missing or changed.
This makes a Berrry extension copied through USB storage self-bootstrapping;
the USBNet installer remains the direct install and diagnostic path.

For a granular USB-storage deployment that preserves the existing extension's
Alpine image and state, run:

```sh
hosts/kindle/prepare-fx-usbms.sh
open hosts/kindle/artifacts/BerrryKindlePush.app
```

The generated manifest copies only nine Fx integration files. Confirm that
`hosts/kindle/artifacts/kindle-push-log.txt` reports `done: 9 ok, 0 failed`,
then eject/unplug, reopen KUAL, and choose `Berrry OS > Apps > Fx Terminal`.

Reinstall the extension to add the wrapper and KUAL menu entry, then launch Fx:

```sh
hosts/kindle/install-berrry-os-usbnet.sh --install-only
hosts/kindle/control-berrry-os-usbnet.sh restart fx
```

The KUAL alternative is `Berrry OS > Apps > Fx Terminal`.

## Authenticate

The Kindle has no browser Fx can open, so use Vercel's device-code flow. Either
over SSH from the Mac:

```sh
hosts/kindle/install-fx-usbnet.sh login
```

or on the Kindle itself: open `Berrry OS > Apps > Fx Terminal` and type
`fx login`. Fx prints

```text
Open https://vercel.com/oauth/device?user_code=XXXX-XXXX
Code: XXXX-XXXX
```

and polls until the code is approved. Open that URL on a phone or laptop
signed in to Vercel (or open `vercel.com/oauth/device` and type the code),
approve it, then pick the team if Fx asks (arrow keys + Enter; with one team
it is chosen automatically). Fx then prints `Signed in to Vercel.`

The session is stored in the Fx profile, `/root/.fx` inside the Kindle Alpine
image (Linux has no keychain; Fx writes the profile file with 0600). A session
that shows `expired (refreshable)` in `fx doctor` and then fails with
`OAuthRequestFailed` needs a fresh `fx login`; that was the state of the
earlier v0.4.5 smoke run. `fx logout` clears it.

Alternative without a Vercel login: run `fx setup` and paste an AI Gateway API
key (Vercel dashboard > AI Gateway > API keys). `fx login codex` (ChatGPT)
needs a browser on the same machine for its localhost:1455 callback, so it
does not work on the Kindle; use the Vercel device code.

Fx runs agent commands through its `shell` tool, which starts the
login shell from the passwd entry. Alpine's root shell is `/bin/ash`, which Fx
does not use, so it falls back to `/bin/bash`; the Alpine image installs
`bash` (`install-alpine-usbnet.sh`), so keep it. Without a passwd entry the
patched build uses `$SHELL`. A quick check after installing:
`fx ask "run pwd"` should print a directory, not `MissingLoginShell`.

The agent operates directly on `/workspace`, which is the installed
`/mnt/us/extensions/berrry-os` tree. The full `/mnt/us` filesystem remains
available at `/kindle`. Treat tool approvals accordingly and keep recoverable
copies of important files.
