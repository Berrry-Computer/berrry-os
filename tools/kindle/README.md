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
- `build-berrry-native-hello.sh`: cross-compiles the static ARM Linux native
  hello-world binary with Zig and copies its runner into artifacts.
- `build-berrry-fb-hello.sh`: cross-compiles the static ARM Linux framebuffer
  probe with Zig and copies its runner into artifacts.
- `SpringBreakWrapper.swift`: small AppKit wrapper that runs
  `springbreak-darwin`, displays output, and auto-selects `/Volumes/Kindle`.
- `SpringBreakWrapper.Info.plist`: bundle metadata and removable-volume usage
  description for the wrapper app.
- `BerrryKindleHelper.swift`: small AppKit helper that copies the
  hello-world scriptlet to `documents/` and `runme.sh` on the mounted Kindle.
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
tools/kindle/build-berrry-kindle-helper.sh
open tools/kindle/artifacts/BerrryKindleHelper.app
```

Then eject and unplug the Kindle. Run the script smoke test by tapping
`Berrry Hello`, or run the native smoke test by tapping `Berrry Native Hello`
or searching `;log runme`. If the framebuffer artifacts exist, `runme.sh`
points to `Berrry FB Hello`.

Do not commit files under `tools/kindle/artifacts`; those are downloaded or
generated artifacts.
