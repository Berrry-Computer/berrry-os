# Third-Party Notices

Berrry OS itself is MIT licensed (see [LICENSE](LICENSE)). It builds on the
third-party components listed below. Each keeps its own license.

Components are grouped by how they reach you:

- **Vendored** — the source is committed in this repo.
- **Fetched at build time** — a script downloads it; nothing is redistributed
  by this repo, but a built APK/binary contains it.
- **Bundled in release artifacts only** — present in a shipped APK or Kindle
  extension, not in the source tree.

---

## Vendored (source committed in this repo)

| Component | Where | License | Upstream |
| --- | --- | --- | --- |
| stb_truetype v1.26 | `app/jni/stb_truetype.h` | Public domain / MIT (dual) | https://github.com/nothings/stb |
| stb_image v2.30 | `app/jni/stb_image.h` | Public domain / MIT (dual) | https://github.com/nothings/stb |
| stb_image_write v1.16 | `app/jni/stb_image_write.h` | Public domain / MIT (dual) | https://github.com/nothings/stb |
| ws (Node WebSocket) | `vibe/claude-node/vendor/ws/`, `tools/bun-shim-experiment/vendor/ws/` | MIT | https://github.com/websockets/ws |
| jsQR 1.4.0 (patched: accepts luma input) | `vibe/android/eink/minimal_phone/lib/_jsqr.js` | Apache-2.0 | https://github.com/cozmo/jsQR |
| Android NDK sysroot headers | `app/sysroot/usr/include/android/` | Apache-2.0 | https://android.googlesource.com/platform/bionic |

Copyright notices are preserved in the vendored files; `ws` ships its own
`LICENSE` alongside the source.

### Fonts vendored under `testbed/fonts/`

| File | Font | License | Upstream |
| --- | --- | --- | --- |
| `DroidSansMono.ttf`, `default.ttf` | Droid Sans Mono v1.00 build 113 | Apache-2.0 | https://github.com/google/fonts |
| `DroidSans.ttf` | Roboto (file is historically misnamed) | Apache-2.0 | https://github.com/google/fonts |
| `CutiveMono.ttf` | Cutive Mono | SIL OFL 1.1 | https://fonts.google.com/specimen/Cutive+Mono |
| `NotoEmoji.ttf` | Noto Emoji (monochrome) | SIL OFL 1.1 | https://github.com/google/fonts |
| `NotoSansSymbols.ttf` | Noto Sans Symbols | SIL OFL 1.1 | https://github.com/google/fonts |
| `NotoSansSymbols2-Regular.ttf` | Noto Sans Symbols 2 | SIL OFL 1.1 | https://github.com/google/fonts |

Notes:

- `default.ttf` and `DroidSansMono.ttf` are the same file (identical SHA-256);
  the name-table records Apache-2.0. `scripts/fetch-fonts.sh` previously marked
  this file's provenance as unknown.
- `DroidSans.ttf` reports internal family name **Roboto**, not Droid Sans. The
  filename is legacy; the license (Apache-2.0) is the same either way.
- "Droid" and "Noto" are Google trademarks. Font *files* are redistributable
  under the licenses above; the trademarks are not licensed by them.

## Fetched at build time (not redistributed by this repo)

| Component | Fetched by | License | Upstream |
| --- | --- | --- | --- |
| JavaScriptCore (`jsc-android` 250231.0.0) | `scripts/setup-jsc.sh` → `third_party/jsc/` | BSD-2-Clause (package); JavaScriptCore itself is LGPL-2.1 / BSD | https://www.npmjs.com/package/jsc-android |
| QuickJS 2026-06-04 | `tools/kindle/build-berrry-js-runner.sh`, `scripts/build-ios.sh` (also linked into the iOS app) | MIT | https://bellard.org/quickjs/ |
| Hack Regular / Bold | `scripts/fetch-fonts.sh` → `vibe/fonts/` | MIT + Bitstream Vera License | https://github.com/source-foundry/Hack |
| Noto Emoji, Noto Sans Symbols, Noto Sans Symbols 2 | `scripts/fetch-fonts.sh` → `vibe/fonts/` | SIL OFL 1.1 | https://github.com/google/fonts |
| Alpine Linux minirootfs (armv7, Kindle terminal userland) | `tools/kindle/prepare-alpine-rootfs.sh` | MIT (Alpine base); individual packages vary | https://alpinelinux.org/ |
| Codex CLI (ARMv7 cross build) | `tools/kindle/build-codex-armv7.sh` | Apache-2.0 | https://github.com/openai/codex |
| Fx v0.4.5 (ARMv7 cross build) | `tools/kindle/build-fx-armv7.sh` | Apache-2.0 | https://github.com/vercel-labs/fx |
| Fx v0.4.5 (Android aarch64-musl cross build, Zig std proxy patch) | `tools/kindle/build-fx-armv7.sh build-android`, `scripts/install-fx.sh` | Apache-2.0 (Fx), MIT (Zig std) | https://github.com/vercel-labs/fx |
| Claude Code (linux-arm64 release, re-hosted on-device) | `scripts/unpack-claude.js`, `tools/kindle/install-claude-code-usbnet.sh` | Anthropic commercial terms — **not** open source, not redistributable | https://claude.com/claude-code |

**JavaScriptCore is the license to read before you redistribute.** WebKit's
JavaScriptCore is LGPL-2.1 in part. The prebuilt `libjsc.so` is dynamically
linked into the APK and is not modified by this project, which is the usual way
to satisfy the LGPL — but if you ship binaries, confirm this yourself.

**Claude Code is not redistributable.** The on-device host in `vibe/claude-node/`
is our own MIT-licensed shim code; it unpacks a copy of Claude Code that *you*
download under Anthropic's terms. No Anthropic-owned bytes are committed here
(`vibe/claude-node/cli.js*` and `vibe/claude-unpacked/` are gitignored).

## Host deployment tools

`ios-deploy` 1.12.2 is installed with Homebrew to install and launch the iOS 16
build over USB. It is host tooling, not linked into or bundled with Berrry.
License: GPL-3.0-or-later and BSD-3-Clause.
Upstream: https://github.com/ios-control/ios-deploy

## Bundled in release artifacts only

The on-device Linux userland (`$PREFIX` bootstrap tarball, built by
`scripts/box-build-bootstrap.sh` from `vibe-packages/`, which is gitignored)
packages Debian/Termux-derived binaries — bash, coreutils, git, clang, node,
ripgrep, fd, jq, tmux, gh, and others. Each keeps its upstream license
(predominantly GPL-2.0/GPL-3.0, MIT, and Apache-2.0). If you redistribute the
bootstrap tarball, ship the corresponding source offer required by the GPL
components. The tarball is not part of this repository.

A built APK also contains, copied from the NDK and bootstrap:

| Component | License | Upstream |
| --- | --- | --- |
| `libc++_shared.so` (LLVM libc++) | Apache-2.0 with LLVM exception | https://libcxx.llvm.org/ |
| `libicu{uc,i18n,data}.so` | Unicode License (ICU) | https://icu.unicode.org/ |
| `libexpat.so` | MIT | https://libexpat.github.io/ |

## Referenced, not included

The Kindle port builds on community jailbreak tooling that this repo *drives*
but does not contain or redistribute. Installers download it from upstream:

| Project | License | Upstream |
| --- | --- | --- |
| SpringBreak (jailbreak) | See upstream | https://github.com/KindleModding/SpringBreak |
| KUAL / PEKI | See upstream | https://github.com/KindleTweaks/PEKI |
| MRPI (MobileRead Package Installer) | See upstream | https://www.mobileread.com/forums/showthread.php?t=251143 |
| KTerm | GPL-3.0 | https://github.com/bfabiszewski/kterm |
| USBNetLite | See upstream | https://github.com/notmarek/kindle-usbnetlite |

### Public-domain music catalogue

The Music app (`apps/media/music@full/catalog.js`, generated by
`tools/music-catalog.py`) lists recordings that are streamed from archive.org
at play time; no audio is redistributed by this repo or its release artifacts.

| Recording | Performer / publisher | License | Source |
| --- | --- | --- | --- |
| J. S. Bach, Goldberg Variations BWV 988 | Kimiko Ishizaka (Open Goldberg Variations) | CC0 1.0 | https://archive.org/details/OpenGoldbergVariations |
| J. S. Bach, The Art of Fugue BWV 1080 | Kimiko Ishizaka | CC0 1.0 | https://archive.org/details/pandacd-715-js-bach-the-art-of-the-fugue-kunst-der-fuge-bwv-1080 |
| Chopin, selected works | Musopen | CC0 1.0 | https://archive.org/details/musopen-chopin |
| Beethoven, Moonlight Sonata (III) | Paul Pitman / Musopen | Public Domain Mark 1.0 | https://archive.org/details/MoonlightSonata_845 |
| Beethoven, Symphony No. 5 (I) | Musopen | Public Domain Mark 1.0 | https://archive.org/details/SymphonyNo.5 |

`third_party/wpe/` holds an unused experiment with the WPE WebKit port
(BSD/LGPL). It is gitignored and not linked into any current build.

---

Something missing or misattributed here? Please open an issue — attribution
errors are treated as bugs.
