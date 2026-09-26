# Fx on Berrry OS for Kindle

This port runs Vercel's Fx coding agent inside the existing Alpine armv7
chroot. Berrry OS remains the display, touch keyboard, and PTY host; Fx sees
the installed Berrry extension at `/workspace`, sees the complete Kindle USB
storage at `/kindle`, and persists its profile in `/root/.fx` inside the Alpine
image.

## Build

Upstream Fx v0.4.5 does not publish an ARMv7 binary. Build the pinned source
and local compatibility patch on macOS arm64/x86_64 or Linux arm64/x86_64:

```sh
tools/kindle/build-fx-armv7.sh build
```

The helper verifies upstream commit
`14f00f6be246789496f987317cc5af28b81aad16`, obtains a checksummed Zig 0.16.0
toolchain unless `FX_ZIG` is set, and targets `arm-linux-musleabihf`. Output is
ignored by Git at:

```text
tools/kindle/artifacts/fx-armv7/fx
```

`tools/kindle/fx-armv7.patch` supplies locked 64-bit values on 32-bit native
targets, adds explicit 32-bit size/time casts (including clamping schema maxima wider than `usize`), and identifies ARMv7 to the
upgrade platform code. Auto-upgrade is disabled at runtime because the Fx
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

Start Vercel's device-code flow over SSH:

```sh
tools/kindle/install-fx-usbnet.sh login
```

Complete the displayed URL and code on another browser-capable device. The
credentials remain in `/root/.fx` inside the Kindle Alpine image. Alternatively,
launch Fx and run `fx setup` to configure an AI Gateway API key.

The agent operates directly on `/workspace`, which is the installed
`/mnt/us/extensions/berrry-os` tree. The full `/mnt/us` filesystem remains
available at `/kindle`. Treat tool approvals accordingly and keep recoverable
copies of important files.
