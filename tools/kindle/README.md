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
open tools/kindle/artifacts/BerrryKindleHelper.app
```

Then eject and unplug the Kindle. Run the smoke test by tapping `Berrry Hello`
in the library, or by searching `;log runme`.

Do not commit files under `tools/kindle/artifacts`; those are downloaded or
generated artifacts.
