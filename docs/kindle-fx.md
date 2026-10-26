# Fx on Berrry OS for Kindle

This port runs Vercel's Fx coding agent inside the existing Alpine armv7
chroot. Berrry OS remains the display, touch keyboard, and PTY host; Fx sees
the installed Berrry extension at `/workspace`, sees the complete Kindle USB
storage at `/kindle`, and persists its profile in `/root/.fx` inside the Alpine
image.

## Build

Upstream Fx v0.0.14 does not publish an ARMv7 binary. Build the pinned source
and local compatibility patch on macOS arm64/x86_64 or Linux arm64/x86_64:

```sh
tools/kindle/build-fx-armv7.sh build
```

The helper verifies upstream commit
`1a070af32cdfaf8cd0da6de3dc7f053302828b17` (tag v0.0.14), obtains a checksummed
Zig 0.17.0 toolchain (Fx's `minimum_zig_version`) unless `FX_ZIG` is set, and targets `arm-linux-musleabihf`. Output is
ignored by Git at:

```text
tools/kindle/artifacts/fx-armv7/fx
```

`tools/kindle/fx-armv7.patch` supplies locked 64-bit atomics on 32-bit native
targets (`src/core/mcp/atomic_value.zig`, used by the ACP server, debug trace,
HTTP pool, subagent metrics and upgrade runtime), adds the two explicit 32-bit
casts v0.0.14 still needs (socket timeout seconds, ACP history length), and
identifies ARMv7 to the upgrade platform code. Zig 0.17 removed
`zig build --zig-lib-dir`, so the Android build passes its patched std through
the `ZIG_LIB_DIR` environment variable. Auto-upgrade is disabled at runtime because the Fx
release service has no corresponding ARMv7 artifact; upgrade by rebuilding and
reinstalling a reviewed source revision.

## Install and verify

Enable USBNetLite on the Kindle, connect its USB gadget interface, then run:

```sh
tools/kindle/install-fx-usbnet.sh install
tools/kindle/install-fx-usbnet.sh smoke
tools/kindle/install-fx-usbnet.sh doctor
```

The installer stages the binary under the Berrry extension cache and copies it
into the mounted Alpine image as `/usr/local/bin/fx`. Smoke output is saved in
the ignored `tools/kindle/artifacts/kindle-fx-smoke.txt` file.

The extension builder also includes an existing local Fx artifact as
`cache/fx-armv7`. On launch, `berrry-alpine-shell fx` compares that cached copy
with `/usr/local/bin/fx` and atomically installs it when missing or changed.
This makes a Berrry extension copied through USB storage self-bootstrapping;
the USBNet installer remains the direct install and diagnostic path.

For a granular USB-storage deployment that preserves the existing extension's
Alpine image and state, run:

```sh
tools/kindle/prepare-fx-usbms.sh
open tools/kindle/artifacts/BerrryKindlePush.app
```

The generated manifest copies only nine Fx integration files. Confirm that
`tools/kindle/artifacts/kindle-push-log.txt` reports `done: 9 ok, 0 failed`,
then eject/unplug, reopen KUAL, and choose `Berrry OS > Apps > Fx Terminal`.

Reinstall the extension to add the wrapper and KUAL menu entry, then launch Fx:

```sh
tools/kindle/install-berrry-os-usbnet.sh --install-only
tools/kindle/control-berrry-os-usbnet.sh restart fx
```

The KUAL alternative is `Berrry OS > Apps > Fx Terminal`.

## Authenticate

The Kindle has no browser Fx can open, so use Vercel's device-code flow. Either
over SSH from the Mac:

```sh
tools/kindle/install-fx-usbnet.sh login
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

Fx v0.0.14 runs agent commands through its `shell` tool, which starts the
login shell from the passwd entry. Alpine's root shell is `/bin/ash`, which Fx
does not use, so it falls back to `/bin/bash`; the Alpine image installs
`bash` (`install-alpine-usbnet.sh`), so keep it. Without a passwd entry the
patched build uses `$SHELL`. A quick check after installing:
`fx ask "run pwd"` should print a directory, not `MissingLoginShell`.

The agent operates directly on `/workspace`, which is the installed
`/mnt/us/extensions/berrry-os` tree. The full `/mnt/us` filesystem remains
available at `/kindle`. Treat tool approvals accordingly and keep recoverable
copies of important files.
