# Releases

## What a phone actually needs

An APK is only a third of an install. Berrry OS keeps its entire UI outside the
APK, as JS files on the SD card, which is what makes hot reload work — and what
makes "just install the APK" produce an empty launcher.

```
   +---------------------------+------------------------------------------+
   | 1. APK                    | native core: QuickJS engine + input       |
   |    vibe-os-<code>.apk     | ~0.8 MB every release (libvibe.so + dex)  |
   +---------------------------+------------------------------------------+
   | 2. widget payload         | /sdcard/berry-os/vibe — every app, fonts  |
   |    berrry-payload-*.tar.gz| ~17 MB  every release (16 MB is CJK font) |
   +---------------------------+------------------------------------------+
   | 3. bootstrap userland     | $PREFIX: bash, git, node, clang, rg...    |
   |  bootstrap-aarch64.tar.gz | 600 MB  optional, own tag, rarely changes |
   +---------------------------+------------------------------------------+
```

1 and 2 must match: the payload is JS talking to `ctx`/`env` in the APK's C, so
mixing an old APK with new widgets means missing methods. Ship them together.

3 is only needed for the Terminal and the on-device agents (Claude Code, Codex).
Without it Terminal falls back to `/system/bin/sh` and everything else works.

The APK carries one native lib, `libvibe.so`. Bootstrap programs find their
shared libs in `$PREFIX/lib` (Terminal sets `LD_LIBRARY_PATH`), never in the
APK; the ICU/expat copies older APKs carried (~75 MB) were WPE leftovers.

What the payload contains (all from `git archive HEAD` except the fonts):

```
vibe/
  android/            every widget, lib and service
  claude-node/        launch.cjs, bun-shim.js, bun-ant.js, vendor/ws
                      (our hosting shims; never cli.js or bundle/)
  codex/              codex wrapper + codex-proxy.js (no binary)
  fx/fx               fx wrapper (no fx-aarch64)
  browser.css
  LICENSE, NOTICE.md
  fonts/              from scripts/fetch-fonts.sh (git-ignored working copy,
                      CJK face checked against its pinned SHA-256)
  fonts/licenses/     Apache-2.0, OFL-1.1, Noto CJK, Hack, Inter + notice
  data/services/updater.json   points the updater at this repo's releases
```

The agent binaries themselves (Claude Code, Codex, Fx) are not ours to ship
or too large; the on-device installers fetch them (see NOTICE.md).

## Cutting a release

```sh
export KEYSTORE_PATH=... KEYSTORE_PASS=... KEY_ALIAS=vibe-release
scripts/release.sh --dry-run     # build artifacts, publish nothing (no gh call)
scripts/release.sh               # build + publish to GitHub Releases
scripts/release.sh --bootstrap   # also refresh the bootstrap tag
scripts/release.sh --box         # build on the Ascii Box, then publish
scripts/release.sh --skip-build  # publish an APK + manifest already in build/
scripts/release.sh --dry-run --debug-key   # local smoke test, no release key
```

Guards: the repo is `owner/name` from `git remote get-url origin` (override
with `REPO=...`); a dirty tree (uncommitted tracked changes) is refused unless
`ALLOW_DIRTY=1` (a `--dry-run` only warns, and its payload still comes from
HEAD); HEAD must already be on a remote branch, and the release is created with
`gh release create --target <HEAD sha>`, so the tag GitHub makes is exactly the
commit that was built.

**Secret scan before every release.** Run gitleaks over the whole history (not
just HEAD) with the repo's config, and publish only on zero findings:

```sh
gitleaks git --config .gitleaks.toml --log-opts=--all .
```

`.gitleaks.toml` keeps gitleaks' default rules and allowlists only the fake
test credentials, each by file and exact value (the bench key
`sk-ant-bench-not-a-real-key`, the iOS NativeTests fixtures, the throwaway
keys in `tools/ios/claude-host-builtins-test.js`). A finding is either a real
secret (rotate it, then rewrite history) or a new fake one: mark it
"fake, test only" where it is defined and add an exact entry there.

`--box` is the practical path when the toolchain and the signing key live on
the build box rather than your laptop. It reuses `scripts/box-rebuild.sh`
(rsync a clean export of HEAD -> `make apk` on the box -> pull the APK back),
reads `BOX_API_KEY` / `BOX_BUILD_ID` from `~/.box-env` and
`~/.box-scratch/box-ids` exactly like that script does, writes the updater
manifest itself, then publishes. Two requirements: the machine you run it from
must have an ssh key the box accepts, and the box must not be archived — an
archived box loses its disk, keystore included.

`scripts/box-build.sh` (per-release snapshot fork + upload to the old nginx
CDN) is retired and only refuses: its shallow fetch made every versionCode 1,
it built origin/main instead of HEAD, and its manifest pointed at
`example.invalid`. `--box` is the replacement.

The version is derived, not typed: `versionCode = git rev-list --count HEAD`,
`versionName = git describe --tags --always`, tag = `v<versionCode>`. That keeps
the number monotonic without a version file to forget to bump.

**Signing (`--box`).** `box-rebuild.sh` picks the key in this order:
`KEYSTORE` (default `.box-state/release.keystore` locally, gitignored), rsynced
to the box; else `REMOTE_KEYSTORE` on the box (default
`~/work/berry-os/release.keystore`), used in place; else, with a logged
warning, the box's generated debug keystore. Password defaults to `android`,
alias to `androiddebugkey`. The key that signs today's dev installs
(`CN=Debug, O=Debug, C=US`) exists only on that box, which Ascii can archive.

**The release signing key is an open pre-release decision.** Nothing has been
published yet, so this is the moment to choose: keep the box key (copy it to
`.box-state/release.keystore` and back it up somewhere else first), or mint a
proper release key. Decide before the first public release, then never change
it. Android identifies an app by its signing key: a release signed with a
different key than what's on a device cannot upgrade it (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`).
The only path is uninstall, and uninstalling takes `/data/data/com.vibe.os/files/`
with it: the bootstrap userland, the agents, their sessions, and the ssh keys.
So if the key changes after release, every existing device (including the dev
phones on the box key today) must back up that dir, uninstall, reinstall and
re-bootstrap, and the self-updater's install path cannot cross the change.
Use the same keystore for every release, back it up, and treat `--debug-key`
as a fresh-device testing tool only.

## Installing

```sh
curl -fsSLO https://github.com/Berrry-Computer/berrry-os/releases/latest/download/install-berrry.sh
curl -fsSLO https://github.com/Berrry-Computer/berrry-os/releases/latest/download/SHA256SUMS.txt
grep ' install-berrry.sh$' SHA256SUMS.txt | shasum -a 256 -c -   # or sha256sum -c -
sh install-berrry.sh                    # APK + widgets
sh install-berrry.sh --with-bootstrap   # + the 600 MB userland
```

Download, check, then run; never `curl | sh`. It resolves the newest release
through the GitHub API (or `--tag vN`), downloads the APK, the payload and
`SHA256SUMS.txt` (assets from this repo's release URLs only), verifies both
files against it, and refuses to go on if a sum is missing or wrong. It also
refuses a payload with entries outside `vibe/`. Then it runs `adb install -r`, pushes the payload to `/sdcard/berry-os/vibe`, and
launches. With `--with-bootstrap` it also downloads the tarball and the
`SHA256SUMS-bootstrap.txt` that `release.sh --bootstrap` uploads next to it,
verifies it before anything is installed, and stages it on the SD card;
the extraction itself happens in the app, under Terminal -> Install from SD
card, because it writes into the app's private data dir.

Requires `adb` with USB debugging on, plus `sha256sum` or `shasum`. Nothing
else — no SDK, no NDK. The checksums are fetched over HTTPS from the same
release, so they catch a corrupted or swapped download, not a compromised
release (there is no signature).

`release.sh` writes `SHA256SUMS.txt` (APK, payload and `install-berrry.sh`; a
stable name, so `releases/latest/download/SHA256SUMS.txt` resolves) and
uploads `build/install-berrry.sh`, the copy those sums cover. Releases cut
before this change shipped `SHA256SUMS-<versionCode>.txt` and no bootstrap
sums, so the new installer refuses them: re-upload the sums under the new
names, or install those by hand.

## Self-update

`release.sh` writes `vibe-latest.json` (versionCode, versionName, url, sha256)
and uploads it under a stable name, so
`releases/latest/download/vibe-latest.json` always resolves to the newest one.
The payload points the on-device updater service at that URL by shipping
`data/services/updater.json` (the service reads it data-relative,
`env.fs.read('services/updater.json')`, i.e. `/sdcard/berry-os/vibe/data/services/updater.json`).

`services/updater/index.js` polls it, compares `versionCode`, and on a newer
release writes `vibe/update-pending.json`. The native half (in
`hosts/android/jni/host_android.c`) that turns that marker into a DownloadManager fetch +
install intent is still a TODO — see the header comment in that service. Until
it lands, self-update detects but does not install: Settings > "Update: build N
- download" (Android only) opens the APK URL in the browser, and the user
installs the download by hand. The service compares the manifest against the
installed build (`env.system.version.code`) when the APK reports one > 1.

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
