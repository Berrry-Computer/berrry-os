# Releases

## What a phone actually needs

An APK is only a third of an install. Berrry OS keeps its entire UI outside the
APK, as JS files on the SD card, which is what makes hot reload work — and what
makes "just install the APK" produce an empty launcher.

```
   +---------------------------+------------------------------------------+
   | 1. APK                    | native core: QuickJS engine + input       |
   |    vibe-os-<code>.apk     |  1 MB   every release                     |
   +---------------------------+------------------------------------------+
   | 2. widget payload         | /sdcard/berry-os/vibe — every app, fonts  |
   |    berrry-payload-*.tar.gz|  3 MB   every release                     |
   +---------------------------+------------------------------------------+
   | 3. bootstrap userland     | $PREFIX: bash, git, node, clang, rg...    |
   |    bootstrap-aarch64.tgz  | 600 MB  optional, own tag, rarely changes |
   +---------------------------+------------------------------------------+
```

1 and 2 must match: the payload is JS talking to `ctx`/`env` in the APK's C, so
mixing an old APK with new widgets means missing methods. Ship them together.

3 is only needed for the Terminal and the on-device agents (Claude Code, Codex).
Without it Terminal falls back to `/system/bin/sh` and everything else works.

## Cutting a release

```sh
export KEYSTORE_PATH=... KEYSTORE_PASS=... KEY_ALIAS=vibe-release
scripts/release.sh --dry-run     # build artifacts, publish nothing
scripts/release.sh               # build + publish to GitHub Releases
scripts/release.sh --bootstrap   # also refresh the bootstrap tag
scripts/release.sh --box         # build on the Ascii Box, then publish
scripts/release.sh --skip-build  # publish artifacts already in build/
```

`--box` is the practical path when the toolchain and the signing key live on
the build box rather than your laptop. It reuses `scripts/box-rebuild.sh`
(rsync a clean export of HEAD -> `make apk` on the box -> pull the APK back),
reads `BOX_API_KEY` / `BOX_BUILD_ID` from `~/.box-env` and
`~/.box-scratch/box-ids` exactly like that script does, writes the updater
manifest itself, then publishes. Two requirements: the machine you run it from
must have an ssh key the box accepts, and the box must not be archived — an
archived box loses its disk, keystore included.

If the release keystore lives on the build box rather than your laptop, build
with `scripts/box-build.sh` (`UPLOAD_MODE=local`), drop its `out/` artifacts
into `build/`, and publish with `--skip-build` — the signing then happens where
the key is, and nothing secret has to travel.

The version is derived, not typed: `versionCode = git rev-list --count HEAD`,
`versionName = git describe --tags --always`, tag = `v<versionCode>`. That keeps
the number monotonic without a version file to forget to bump.

**Back the signing key up off the box.** `box-rebuild.sh` signs with
`.box-state/release.keystore` when it exists and silently falls back to the
box's own generated debug keystore when it doesn't. That fallback is what
currently signs installs (`CN=Debug, O=Debug, C=US`), and it exists only on a
box that Ascii can archive. Copy it to `.box-state/release.keystore` (gitignored)
and keep a backup somewhere else before publishing anything people install.

**Signing is the one irreversible decision.** Android identifies an app by its
signing key. A release signed with a different key than what's on a device
cannot upgrade it — the only path is uninstall, and uninstalling takes
`/data/data/com.vibe.os/files/` with it: the bootstrap userland, the agents,
their sessions, and the ssh keys. Use the same keystore for every release, back
it up, and treat `--debug-key` as a fresh-device testing tool only.

## Installing

```sh
curl -fsSL https://github.com/Strawberry-Computer/berrry-os/releases/latest/download/install-berrry.sh -o install-berrry.sh
sh install-berrry.sh                    # APK + widgets
sh install-berrry.sh --with-bootstrap   # + the 600 MB userland
```

It resolves the newest release through the GitHub API, downloads the APK and
payload, `adb install -r`, pushes the payload to `/sdcard/berry-os/vibe`, and
launches. With `--with-bootstrap` it also stages the tarball on the SD card;
the extraction itself happens in the app, under Terminal -> Install from SD
card, because it writes into the app's private data dir.

Requires `adb` with USB debugging on. Nothing else — no SDK, no NDK.

## Self-update

`release.sh` writes `vibe-latest.json` (versionCode, versionName, url, sha256)
and uploads it under a stable name, so
`releases/latest/download/vibe-latest.json` always resolves to the newest one.
The payload points the on-device updater service at that URL by shipping
`data/services/updater.json`.

`services/updater/index.js` polls it, compares `versionCode`, and on a newer
release writes `vibe/update-pending.json`. The JNI half that turns that marker
into a DownloadManager fetch + install intent is still a TODO — see the header
comment in that service. Until it lands, self-update detects but does not
install.

Note the updater treats the first manifest it ever sees as the baseline rather
than immediately prompting, so a fresh device does not open on an update nag.

## Building the bootstrap

`scripts/build-bootstrap.sh` assembles the tarball from Debian packages;
`scripts/box-build-bootstrap.sh` builds those packages on an Ascii Box (per
package, in a detached tmux session, so a phone disconnect can't kill it) and
repacks. Add tools by appending to `SEED_PACKAGES` in
`scripts/box-bootstrap-pkgs.sh`.

Because it is 600 MB and moves slowly, it lives under its own permanent
`bootstrap` tag and is re-uploaded (`--clobber`) only when it changes, instead
of being attached to every app release.
