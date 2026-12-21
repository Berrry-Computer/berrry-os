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
| stb_truetype v1.26 | `hosts/android/jni/stb_truetype.h` | Public domain / MIT (dual) | https://github.com/nothings/stb |
| stb_image v2.30 | `hosts/android/jni/stb_image.h` | Public domain / MIT (dual) | https://github.com/nothings/stb |
| stb_image_write v1.16 | `hosts/android/jni/stb_image_write.h` | Public domain / MIT (dual) | https://github.com/nothings/stb |
| ws (Node WebSocket) | `agents/claude-node/vendor/ws/`, `tools/bun-shim-experiment/vendor/ws/` | MIT | https://github.com/websockets/ws |
| netprobe.wasm test fixture (our `tools/ios/wasix/netprobe.c` statically linked with wasix-libc v2026-07-30.1) | `hosts/ios/NativeTests/Fixtures/netprobe.wasm` (test bundle only, not in the app), rebuilt by `tools/ios/build-wasix-netprobe.sh` | Our code MIT; wasix-libc (a wasi-libc fork) Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT, with musl (MIT), cloudlibc (BSD-2-Clause), dlmalloc (CC0) portions | https://github.com/wasix-org/wasix-libc |
| Node core polyfills for the iOS Claude host: buffer 6.0.3, base64-js 1.5.1, ieee754 1.2.1, events 3.3.0, readable-stream 4.7.0, string_decoder 1.3.0, safe-buffer 5.2.1, web-streams-polyfill 4.1.0 | `hosts/ios/ClaudeHost/vendor/node_modules/` (bundled into the iOS app with `ws` and the `agents/claude-node` Bun shim by `tools/ios/stage-claude-host.sh`) | MIT; ieee754 is BSD-3-Clause | https://www.npmjs.com/ (fetched by `tools/ios/vendor-claude-host-deps.sh`) |
| fflate 0.8.3 (`lib/browser.cjs`, unmodified under a two-line header) | `os/lib/_fflate.js` (ZIP read/write for Office files) | MIT | https://github.com/101arrowz/fflate |
| Apache POI test file `test-data/slideshow/sample.pptx` (thumbnail and author removed; the .pptx export template) | `os/lib/_pptxtemplate.js` (base64) | Apache-2.0 | https://github.com/apache/poi |
| jsQR 1.4.0 (patched: accepts luma input) | `os/lib/_jsqr.js` | Apache-2.0 | https://github.com/cozmo/jsQR |
| HarfBuzz 12.3.2 (text shaping; pruned to the files `harfbuzz.cc` includes under our lean `config-override.h`, otherwise unmodified; tarball sha256 `6f6db164359a2da5a84ef826615b448b33e6306067ad829d85d5b0bf936f1bb8`) | `engine/vendor/harfbuzz/` (linked into the Android `libvibe.so`, the iOS app and every engine runner by `engine/shape.c`) | MIT ("Old MIT", `engine/vendor/harfbuzz/COPYING`) | https://github.com/harfbuzz/harfbuzz |
| TinySoundFont v0.9 + TinyMidiLoader v0.7 (`tsf.h`, `tml.h`, unmodified; commit `853a0a171759f1ddba0de1442133a75912bbeffa`) | `engine/vendor/tinysoundfont/` (the `env.midi` General MIDI synth, `engine/midi.c`, in the Android `libvibe.so`, the iOS app and every engine runner) | `tsf.h`: MIT (`engine/vendor/tinysoundfont/LICENSE`; based on SFZero, MIT). `tml.h`: Zlib (license text in the file's header) | https://github.com/schellingb/TinySoundFont |
| Unicode Character Database 17.0.0 data (`DerivedBidiClass.txt`, `BidiBrackets.txt`, `UnicodeData.txt`; not vendored: `tools/gen-bidi-tables.mjs` turns them into tables) | `engine/bidi_tables.h` (generated; used by our UAX #9 implementation `engine/bidi.c`) | Unicode License v3 | https://www.unicode.org/Public/17.0.0/ucd/ |
| lwIP 2.2.1 (TCP/IP stack for the bare-x86 kernel: core, IPv4, DHCP, DNS, ARP, Ethernet netif and the headers those include, otherwise unmodified; release zip sha256 `7b622662dba2383d71f874f2e494b54ae948531559c17acbe75797966d646878`, signature by Simon Goldschmidt, key `746BEB8E56372EB695EA02E71D6B61C1B84299F5`; checked by `tools/baremetal/vendor-lwip.sh`) | `hosts/baremetal/vendor/lwip/` (linked into the bare-metal kernel only, `hosts/baremetal/net_build.zig`) | BSD-3-Clause (`hosts/baremetal/vendor/lwip/COPYING`) | https://savannah.nongnu.org/projects/lwip/ |
| Mozilla CA certificate bundle as published by curl (`cacert-2026-11-05.pem`, 118 roots, 200,116 B, sha256 `427c064216761a1e72a8b30f0d954d08cb6e4435a82091fb865afd20c8497285`, unmodified; checked by `tools/baremetal/vendor-cacert.sh`) | `hosts/baremetal/vendor/cacert/cacert.pem` (embedded in the bare-metal kernel as the TLS trust roots, `hosts/baremetal/src/tls.zig`) | MPL-2.0 (data) | https://curl.se/docs/caextract.html |
| minimp3 (`minimp3.h`, unmodified; commit `48e3a085f0e1a99446b34614e1e7f17f09dc2e82`) | `hosts/baremetal/vendor/minimp3/` (the MP3 decoder of the bare-metal `env.audio` player, `hosts/baremetal/src/player_js.c`; bare-x86 kernel only) | CC0-1.0 (`hosts/baremetal/vendor/minimp3/LICENSE`) | https://github.com/lieff/minimp3 |
| Android NDK sysroot headers | `hosts/android/sysroot/usr/include/android/` | Apache-2.0 | https://android.googlesource.com/platform/bionic |

Copyright notices are preserved in the vendored files; `ws` ships its own
`LICENSE` alongside the source.

### Install page

- `install/berrry.png` is the Berrry Computer logo from [strawberry.computer](https://strawberry.computer/api/images/cef3525bfa89a427d8a9e56e562bb96db0e3a5e136a0e9fa1b9c8c0a73921d55).
- [Space Grotesk](https://github.com/google/fonts/tree/main/ofl/spacegrotesk) (`install/space-grotesk.ttf`) is by the Space Grotesk Project Authors, under the [SIL Open Font License 1.1](install/OFL.txt).

### Fonts vendored under `testbed/fonts/`

| File | Font | License | Upstream |
| --- | --- | --- | --- |
| `DroidSansMono.ttf`, `default.ttf` | Droid Sans Mono v1.00 build 113 | Apache-2.0 | https://github.com/google/fonts |
| `DroidSans.ttf` | Roboto (file is historically misnamed) | Apache-2.0 | https://github.com/google/fonts |
| `CutiveMono.ttf` | Cutive Mono | SIL OFL 1.1 | https://fonts.google.com/specimen/Cutive+Mono |
| `Inter-Regular.ttf`, `Inter-Bold.ttf` | Inter 4.0 (UI face; static TTFs from `extras/ttf/` of the release zip, unmodified; license text in `Inter-LICENSE.txt`) | SIL OFL 1.1 | https://github.com/rsms/inter (release v4.0) |

Notes:

- The Noto Emoji / Noto Sans Symbols fallback faces that
  `testbed/fonts/fallback.conf` names are **not** committed; they are fetched
  by `scripts/fetch-fonts.sh` (see "Fetched at build time" below).
- `default.ttf` and `DroidSansMono.ttf` are the same file (identical SHA-256);
  the name-table records Apache-2.0. `scripts/fetch-fonts.sh` previously marked
  this file's provenance as unknown.
- Inter is the UI font on every host since design round 4. `scripts/fetch-fonts.sh`
  copies it into `vibe/fonts/`, the Kindle extension builder into
  `<ext>/fonts/`, and `tools/ios/prepare-font-resources.mjs` into the iOS bundle.
  Its copyright line declares no Reserved Font Name.
- `DroidSans.ttf` reports internal family name **Roboto**, not Droid Sans. The
  filename is legacy; the license (Apache-2.0) is the same either way.
- The iOS bundle includes Droid Sans Mono plus the existing Noto Emoji, Noto
  Sans Symbols and Noto Sans Symbols 2 fallback faces, staged from `testbed/fonts/`
  and `vibe/fonts/` by `tools/ios/prepare-font-resources.mjs`. Full Apache-2.0
  and OFL-1.1 license texts plus font copyright notices from
  `tools/ios/font-licenses/` are copied into the bundle alongside the fonts.
  License text sources: https://www.apache.org/licenses/LICENSE-2.0.txt and
  https://github.com/google/fonts/blob/main/ofl/notoemoji/OFL.txt.
- "Droid" and "Noto" are Google trademarks. Font *files* are redistributable
  under the licenses above; the trademarks are not licensed by them.

## Fetched at build time (not redistributed by this repo)

| Component | Fetched by | License | Upstream |
| --- | --- | --- | --- |
| JavaScriptCore (`jsc-android` 250231.0.0; benchmarks only, not shipped in any app) | `scripts/setup-jsc.sh` → `third_party/jsc/`, used by `tools/android/js-bench-android.sh` and `hosts/ios/JSBench` | BSD-2-Clause (package); JavaScriptCore itself is LGPL-2.1 / BSD | https://www.npmjs.com/package/jsc-android |
| isomorphic-git 1.45.3 (tarball sha256 `5c9f56f40c357376738f3ed348ddf43c9bf3386d2a7416be7fb80a542f94e7fa`) and its dependencies pinned by `tools/baremetal/claude/git/package-lock.json` (pako MIT AND Zlib, sha.js MIT AND BSD-3-Clause, crc-32 Apache-2.0, ignore MIT, diff3 MIT, async-lock MIT, pify MIT, clean-git-ref Apache-2.0, minimisted MIT, simple-get MIT and their deps), bundled unmodified by esbuild | `tools/baremetal/claude/git/build.sh` -> `build/baremetal-git/isomorphic-git.cjs`, staged by `tools/baremetal/claude/stage-host.sh` onto the bare-metal image's data partition (`::/claude/host/git/`, with its LICENSE) for the just-bash `git` command (`tools/baremetal/claude/bin/git.js`) | MIT | https://github.com/isomorphic-git/isomorphic-git |
| ANGLE (OpenGL ES 3 over Metal) at revision `71dd013cb359b0e2847e4ae21f3a31248ced7085` (the `angle_revision` of Chromium 156.0.8078.129), built from source with the Metal backend only; plus the third-party code it links (e.g. glslang, SPIRV-Cross / spirv-tools headers, abseil, zlib: Apache-2.0 / BSD / MIT / Zlib, listed in ANGLE's `third_party/*/LICENSE`) | `scripts/build-angle.sh` -> `build/angle/<rev12>/` (`libEGL.dylib`, `libGLESv2.dylib`, with ANGLE's `LICENSE`), copied into the Mac app's `Contents/Frameworks/` by `scripts/build-mac.sh`, and into an exported Mac app by `scripts/export-mac-app.sh` only when the app uses `env.layers.gl` | BSD-3-Clause (`build/angle/<rev12>/LICENSE`) | https://chromium.googlesource.com/angle/angle |
| QuickJS 2026-06-04, plus our `hosts/kindle/quickjs-*.patch` (applied by `hosts/kindle/patch-quickjs.sh`) | `make ndk` (linked into the Android `libvibe.so`), `scripts/build-testbed.sh`, `hosts/kindle/build-berrry-js-runner.sh`, `scripts/build-ios.sh` (also linked into the iOS app) | MIT | https://bellard.org/quickjs/ |
| acorn 8.15.0 (JavaScript parser; a Mac build tool, nothing of it ships: it cuts the user's own Claude Code bundle into QuickJS-sized chunks) | `tools/baremetal/claude/split-bundle.mjs`, `tools/ios/flatten-claude-bundle.mjs --split` (`npm install` into `~/.cache/berrry/acorn` on first use) | MIT | https://github.com/acornjs/acorn |
| Limine 8.7.0 (`v8.x-binary` branch tarball: `limine-bios.sys`, `limine-bios-hdd.h`, `BOOTX64.EFI` (UEFI, x86_64 image only), and `limine.c` built locally as the host-side `limine` installer) | `tools/baremetal/mk-image.sh` -> `build/baremetal/limine/`, written into `build/baremetal/disk.img` and `build/baremetal-x86_64/disk.img` (bare-metal PoC, `docs/baremetal-berrry-os.md`) | BSD-2-Clause | https://github.com/limine-bootloader/limine |
| Raspberry Pi boot firmware, tag `1.20250430` (`bootcode.bin`, `start.elf`, `fixup.dat`, `start4.elf`, `fixup4.dat`, `bcm2710-rpi-3-b.dtb`, `bcm2710-rpi-3-b-plus.dtb`, `bcm2711-rpi-4-b.dtb`, `overlays/disable-bt.dtbo`, `overlays/dwc2.dtbo`, `LICENCE.broadcom`; unmodified, fetched only with `--pi-firmware`) | `tools/baremetal/mk-image.sh --board raspi3\|raspi4 --pi-firmware` -> `build/baremetal/pi-firmware/`, written to partition 1 of `build/baremetal-aarch64-<board>/sd.img` (not in git, not needed by QEMU) | Broadcom's redistributable binary licence (`LICENCE.broadcom`, copied onto the card); the DTBs and overlays GPL-2.0 (Linux device trees) | https://github.com/raspberrypi/firmware |
| QEMU's edk2 (OVMF) firmware `edk2-x86_64-code.fd` (from the local QEMU install's `share/qemu/`; not copied, not shipped) | `tools/baremetal/run-qemu.sh --arch x86_64 --uefi` (test runs only) | BSD-2-Clause-Patent (edk2) | https://github.com/tianocore/edk2 |
| js-dos `emulators` 8.5.3 (DOSBox-X compiled to WebAssembly: `wdosbox-x.js`/`.wasm`, `emulators.js`; a Mac test tool, nothing of it ships) | `tools/baremetal/run-jsdos.sh` (`npm pack` into `build/baremetal/jsdos-emulators-8.5.3/` on first use) | GPL-2.0 | https://github.com/js-dos/emulators |
| musl libc headers as bundled with Zig 0.17.0 (`lib/libc/include/{x86-linux-musl,generic-musl,any-linux-any}`; declarations only, no musl code is linked: the libc is our `hosts/baremetal/src/libc.zig`) | `hosts/baremetal/build.zig` (from the Zig 0.17.0 pinned by `tools/baremetal/zig.sh`, sha256-checked) | MIT | https://musl.libc.org/ |
| Hack Regular / Bold | `scripts/fetch-fonts.sh` → `vibe/fonts/` ; Hack Regular, unmodified, also in the bare-metal image's ramfs (`tools/baremetal/mk-image.sh`, from `vibe/fonts/` or fetched into `build/baremetal/dl/fonts/`) as the terminal's box-drawing/block fallback (license text: `tools/ios/font-licenses/Hack-LICENSE.md`) | MIT + Bitstream Vera License | https://github.com/source-foundry/Hack |
| Noto Emoji, Noto Sans Symbols, Noto Sans Symbols 2 | `scripts/fetch-fonts.sh` → `vibe/fonts/`; Noto Sans Symbols 1 and 2 also cut by `tools/baremetal/mk-image.sh` (pyftsubset, when installed) to the symbol blocks a terminal UI uses (`NotoSansSymbols-tui.ttf`, `NotoSansSymbols2-Regular-tui.ttf`, 163 + 94 KB, `build/` only) for the bare-metal image's ramfs. Noto declares no Reserved Font Name, so the subsets keep their names | SIL OFL 1.1 | https://github.com/google/fonts |
| Noto Sans CJK SC Regular 2.004 (`NotoSansCJKsc-Regular.otf`, unmodified; Copyright 2014-2021 Adobe), pinned to noto-cjk revision `f8d157532fbfaeda587e826d4cd5b21a49186f7c`, SHA-256 `2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b` | `scripts/fetch-fonts.sh` → `vibe/fonts/` (license text: `tools/ios/font-licenses/NotoCJK-LICENSE.txt`) | SIL OFL 1.1 | https://github.com/notofonts/noto-cjk |
| Alpine Linux minirootfs (armv7, Kindle terminal userland) | `hosts/kindle/prepare-alpine-rootfs.sh` | MIT (Alpine base); individual packages vary | https://alpinelinux.org/ |
| Codex CLI 0.164.0 (Android aarch64-musl artifact) | `scripts/install-codex.sh` | Apache-2.0 | https://github.com/openai/codex |
| Codex CLI 0.164.0 (ARMv7 cross build, tag `rust-v0.164.0`) | `hosts/kindle/build-codex-armv7.sh` | Apache-2.0 | https://github.com/openai/codex |
| Codex CLI 0.180.0 (codex-rs source, iOS embedded framework, experimental) | `tools/ios/fetch-codex.sh`, `tools/ios/build-codex-framework.sh`, `tools/ios/patches/codex-ios-embedded.patch` | Apache-2.0 (Codex) plus its crates.io dependencies (mostly MIT/Apache-2.0) | https://github.com/openai/codex |
| mxc-sdk (Microsoft MXC, commit `d666552e`, a git dependency of Codex 0.180 (iOS build); patched for iOS) | `tools/ios/fetch-codex.sh`, `tools/ios/patches/mxc-sdk-ios.patch` | MIT | https://github.com/microsoft/mxc |
| crossterm (openai-oss-forks/crossterm, commit `dba8a0c3`, Codex 0.180's pinned fork; patched for iOS) | `tools/ios/fetch-codex.sh`, `tools/ios/patches/crossterm-ios.patch` | MIT | https://github.com/openai-oss-forks/crossterm |
| libgit2 1.9.0 + lg2 (holzschu/libgit2 iOS fork, source; iOS `git`/`lg2` command framework) | `tools/ios/build-lg2-framework.sh`, `tools/ios/patches/lg2-berrry.patch` | GPL-2.0 with linking exception (libgit2); CC0 (lg2 `examples/`); bundled sha1dc (MIT), llhttp (MIT), PCRE (BSD-3-Clause), xdiff (LGPL-2.1+); all in libgit2's `COPYING` | https://github.com/holzschu/libgit2 |
| OpenSSL 3.5.9 (libcrypto only, static, linked into the iOS `lg2.framework` for libssh2) | `tools/ios/build-lg2-framework.sh` (release tarball, SHA-256 pinned) | Apache-2.0 | https://github.com/openssl/openssl |
| libssh2 1.11.1 (static, linked into the iOS `lg2.framework` for `ssh://` remotes) | `tools/ios/build-lg2-framework.sh` (release tarball, SHA-256 pinned) | BSD-3-Clause | https://libssh2.org/ |
| Fx v0.0.20 (ARMv7 cross build, Zig 0.17.1 std atomics + proxy patches) | `hosts/kindle/build-fx-armv7.sh` | Apache-2.0 (Fx), MIT (Zig std) | https://github.com/vercel-labs/fx |
| Fx v0.0.20 (Android aarch64-musl cross build, Zig 0.17.1 std proxy patch) | `hosts/kindle/build-fx-armv7.sh build-android`, `scripts/install-fx.sh` | Apache-2.0 (Fx), MIT (Zig std) | https://github.com/vercel-labs/fx |
| ripgrep 15.2.0 (wasm32-wasip1, bundled in the iOS app as `wasi-bin/rg.wasm`; its `grep-cli` 0.1.12 dependency carries `tools/ios/patches/grep-cli-wasi-stdin.patch`) | `tools/ios/build-wasi-tools.sh` (crates.io, `cargo install --locked`) | MIT OR Unlicense, plus crates.io dependencies (MIT/Apache-2.0/Unlicense) | https://github.com/BurntSushi/ripgrep |
| ripgrep 15.2.0 (native, release tarball, sha256-pinned; built as the iOS `RipgrepEmbedded.framework` with `tools/ios/patches/ripgrep-ios-embedded.patch` and the `tools/ios/ripgrep-embedded.c` shim; the framework carries `LICENSE-MIT`, `UNLICENSE` and `COPYING`) | `tools/ios/fetch-ripgrep.sh`, `tools/ios/build-ripgrep-framework.sh` | MIT OR Unlicense, plus its crates.io dependencies (MIT/Apache-2.0/Unlicense) | https://github.com/BurntSushi/ripgrep |
| Grok Build CLI (optional, downloaded directly by the user, not redistributed). Android uses the unmodified Linux aarch64 executable, tested with 1.0.116. | `scripts/install-grok.sh`, `agents/grok/` | xAI terms | https://x.ai/cli |
| ios-linuxkit (AArch64 Linux user-mode emulator, an iSH fork; revision `d23ae89c0c3302e175879d20bbcc4136ff16021d`, verified after clone) plus our `tools/ios/patches/linuxkit/*.patch` and `berrry_linuxkit.c` glue (GPL-3.0-or-later). **iOS GPL flavor only** (`BERRRY_LINUXKIT=1`): built as `LinuxkitEmbedded.framework` and embedded in the app, which makes that build GPL-3.0 as a whole (its About screen says so; the framework and `legal/` carry the license texts). The default build fetches, links and ships none of it. The guest root (Alpine minirootfs 3.24.2 aarch64, sha256-pinned) is built by `tools/ios/prepare-linuxkit-rootfs.sh` and copied onto the device, never committed; third-party guest binaries such as Antigravity's `agy` are added locally by the user and never redistributed | `tools/ios/fetch-linuxkit.sh`, `tools/ios/build-linuxkit-framework.sh`, `tools/ios/prepare-linuxkit-rootfs.sh` | GPL-3.0 (ios-linuxkit; parts GPL-2.0, plus its `LICENSE.IOS` App Store exception), MIT (Alpine base; packages vary) | https://github.com/rcarmo/ios-linuxkit |
| GitHub CLI (gh) 2.106.0 (tag `v2.106.0`, release tarball sha256-pinned; built with Go 1.27.4 (BSD-3-Clause, the Go runtime and standard library are linked in) as a c-archive and linked into the iOS `GhEmbedded.framework` with `tools/ios/patches/gh-ios-embedded.patch`, `tools/ios/gh-embedded/main.go` and the `tools/ios/gh-embedded/gh-embedded.c` shim; the framework carries gh's `LICENSE`) | `tools/ios/fetch-gh.sh`, `tools/ios/build-gh-framework.sh` | MIT (gh), BSD-3-Clause (Go), plus its Go module dependencies (mostly MIT/Apache-2.0/BSD) | https://github.com/cli/cli |
| just-bash (commit `7a2a7a5`, patched with `tools/just-bash/just-bash-host.patch`: host hooks, streaming output, background jobs, trap, bash-compat fixes; esbuild bundle with its npm dependencies, bundled in the iOS app as `claude-host/just-bash/jb.cjs`) | `tools/just-bash/build.sh` (git clone + `npm install`) | Apache-2.0 (just-bash), plus npm dependencies (mostly MIT/Apache-2.0/BSD) | https://github.com/vercel-labs/just-bash |
| jaq 1.6.0 (wasm32-wasip1, bundled as `wasi-bin/jaq.wasm`) | `tools/ios/build-wasi-tools.sh` | MIT, plus crates.io dependencies (MIT/Apache-2.0) | https://github.com/01mf02/jaq |
| sd 1.0.0 (wasm32-wasip1, bundled as `wasi-bin/sd.wasm`) | `tools/ios/build-wasi-tools.sh` | MIT, plus crates.io dependencies (MIT/Apache-2.0) | https://github.com/chmln/sd |
| hexyl 0.17.0 (wasm32-wasip1, bundled as `wasi-bin/hexyl.wasm`) | `tools/ios/build-wasi-tools.sh` | MIT OR Apache-2.0, plus crates.io dependencies (MIT/Apache-2.0) | https://github.com/sharkdp/hexyl |
| QuickJS-ng v0.17.0 `qjs-wasi.wasm` (upstream release, not bundled) | the iOS app's `pkg install qjs` at run time, pinned by sha256 in `tools/ios/wasi-packages.json` | MIT | https://github.com/quickjs-ng/quickjs |
| curl 8.4.0 WASIX build with OpenSSL 3.2.0, zlib 1.2.13 and a Mozilla CA bundle (Wasmer registry package `curl/curl` 8.4.0+build.05; `curl.wasm` and `ca-certificates.crt` bundled unmodified in the iOS app's `wasi-bin/`) | fetched at build time by `tools/ios/fetch-bundled-wasi.sh` (also the iOS app's `pkg install curl` at run time); archive and extracted module both pinned by sha256 in `tools/ios/wasi-packages.json` | curl license (MIT-style); OpenSSL Apache-2.0; zlib Zlib; CA certificates MPL-2.0 | https://wasmer.io/curl/curl, https://curl.se |
| curl 8.1.2 (Apple's fork in ios_system's `curl/`, OpenSSL TLS, built as `curl_ios.framework`; the iOS app's native `curl`, embedded by default, `BERRRY_CURL_NATIVE=0` leaves it out), with holzschu's prebuilt `openssl.framework` (OpenSSL 1.1.1w, curl's TLS and libssh2's crypto; `openssl-dynamic.xcframework.zip` sha256 `329e8317cf9bee8e138da5d032330a7a1bd2473cf44c9c083cb2f0636abb8b80`) and `libssh2.framework` (libssh2 1.11.0, `libssh2-dynamic.xcframework.zip` sha256 `cacfe1789b197b727119f7e32f561eaf9acc27bf38cd19975b74fce107f868a6`) | `tools/ios/build-curl-native-framework.sh` (downloads into `build/curl-native-deps/`, checks both sha256, thins to arm64), embedded and signed by the app's "Embed native curl" build phase (`hosts/ios/project.yml`) | curl license (MIT-style); OpenSSL 1.1.1 OpenSSL/SSLeay license; libssh2 BSD-3-Clause | https://github.com/holzschu/ios_system, https://github.com/holzschu/openssl-apple, https://github.com/holzschu/libssh2-apple |
| GeneralUser GS v2.0.3 SoundFont by S. Christian Collins (`GeneralUser-GS.sf2`, unmodified, 32,319,396 bytes), pinned to GeneralUser-GS commit `97049183643d5fc5a9322a69c5b09efb667c6c3a`, SHA-256 `9575028c7a1f589f5770fccc8cff2734566af40cd26ed836944e9a5152688cfe` (not in any app package) | the wine app (`lib/_wine_apps.js`) at run time, into `data/wine/midi/`, the first time a program plays MIDI; size and sha256 checked before it is kept. Bare metal: `tools/baremetal/mk-image.sh` fetches the same file into `build/baremetal/dl/` and copies it onto the image's data partition (`--no-soundfont` skips it) | GeneralUser GS License v2.0 (free use, including in software; redistribution allowed) | https://github.com/mrbumpy409/GeneralUser-GS |
| wasi-sdk 34 (clang + wasm-ld, host build tool only) and the wasix-libc v2026-07-30.1 sysroot | `tools/ios/build-wasix-netprobe.sh` → `build/wasix/` (sha256-checked) | Apache-2.0 WITH LLVM-exception (wasi-sdk); wasix-libc as in the Vendored table | https://github.com/WebAssembly/wasi-sdk, https://github.com/wasix-org/wasix-libc |
| Claude Code 2.1.302 (Android) / 2.1.337 (Kindle pin) (linux-arm64 release, re-hosted on-device; 2.1.337 is the last release with JS) | `scripts/unpack-claude.js`, `hosts/kindle/install-claude-code-usbnet.sh` | Anthropic commercial terms — **not** open source, not redistributable | https://claude.com/claude-code |
| Claude Code 2.1.337 (pinned in `tools/ios/prepare-claude-ios.sh`; linux-arm64 release, flattened for the iOS host into user-local `build/claude-ios/<version>/cli.js`, uploaded to the device's Documents, never bundled) | `tools/ios/prepare-claude-ios.sh`, `tools/ios/flatten-claude-bundle.mjs` | Anthropic commercial terms — **not** open source, not redistributable | https://claude.com/claude-code |
| Claude Code 2.1.337 as QuickJS bytecode for bare metal (user-local `cli.qbc` compiled from the flattened bundle, copied with the staged JS layer and its npm polyfills and just-bash onto the disk image's data partition; never in the repo, the boot ramfs or a release) | `tools/baremetal/claude/install.sh` | Anthropic commercial terms — **not** open source, not redistributable | https://claude.com/claude-code |
| Claude Code 2.1.337 as QuickJS bytecode for the Kindle (user-local hot/cold `cli.qbc` + `cli.cold.qbc` + `cli.bunfs.json` from the flattened bundle, pushed with the staged JS layer into the Alpine chroot's `/opt/claude-qjs`; never in the repo or a release) | `hosts/kindle/claude-qjs-kindle.sh build/push` | Anthropic commercial terms — **not** open source, not redistributable | https://claude.com/claude-code |
| musl libc and Zig std (SHA-1/2, MD5, HMAC, AES, PBKDF2, deflate) as bundled with Zig 0.17.0, statically linked into the Kindle `claude-qjs` and `claude-measure` | `hosts/kindle/build-claude-qjs.sh` (`engine/claude_host/posix_std.zig`) | MIT | https://ziglang.org/ |
| Zig 0.17.0 std crypto and deflate for the Linux `claude-qjs` host | `tools/baremetal/claude/build-linux.sh` (`engine/claude_host/posix_std.zig`) | MIT | https://ziglang.org/ |
| Alpine Linux 3.24 armv7 netboot `vmlinuz-lts` + `initramfs-lts` (downloaded into `build/kindle-qemu/dl/`, booted in qemu-system-arm for the claude-qjs armv7 smoke test; nothing of it ships) | `hosts/kindle/claude-qjs-kindle.sh qemu` | GPL-2.0 (Linux), various (Alpine userland) | https://alpinelinux.org/ |
| Claude Code 2.1.337 / 2.1.340 (official linux-arm64-musl binary, unmodified, downloaded per user from the release bucket into `$PREFIX/opt/claude-musl/versions/` and checked against the release manifest sha256; never in the repo or a release) | `scripts/install-claude-musl.sh` | Anthropic commercial terms — **not** open source, not redistributable | https://claude.com/claude-code |
| musl 1.2.5 (release tarball, SHA-256 `a9a118bbe84d8764da0ea0d28b3ab3fae8477fc7e4085d90102b8596fc7c75e4`, patched with `agents/claude-musl/musl-ldso-exec.patch`; only `lib/libc.so`, the dynamic loader, is built, on the user's phone or Mac, as the loader for the Claude Code musl binary) | `scripts/install-claude-musl.sh` | MIT | https://musl.libc.org/ |
| wabt 1.0.37 (`wasm2c` host build tool, patched with `tools/wine/patches/wabt-atomic-wait.patch` and `wabt-shared-simd.patch`; its `wasm2c/wasm-rt-impl.c`, `wasm-rt-mem-impl.c` and headers are compiled into `BERRRY_WINE=1` runners and the bare-metal kernel built with `-Dwine=true`, experimental) | `tools/wine/build-wine.sh` → `build/third_party/wabt` | Apache-2.0 | https://github.com/WebAssembly/wabt |
| SIMDe v0.8.2 (headers, used by wasm2c's SIMD lowering in `BERRRY_WINE=1` runners and the `-Dwine=true` bare-metal kernel) | `tools/wine/build-wine.sh` → `build/third_party/simde` | MIT | https://github.com/simd-everywhere/simde |
| wine-assembly (berrry.wine) `wine-assembly.compat.wasm`, AOT-compiled to C by wasm2c and linked into `BERRRY_WINE=1` runners and the `-Dwine=true` bare-metal kernel (`tools/baremetal/mk-image.sh --wine` also copies the programs and fonts fetched by `tools/wine/fetch-apps.js` onto the image's data partition, `build/` only); `lib/_wine.js` and `tools/wine/node-host.js` are host code written against its import protocol | `tools/wine/build-wine.sh` downloads the version pinned in `tools/wine/wine-assembly.lock` (sha256-checked; for now a local build of upstream commit a6e88fb7d, which carries GPU stream v2 and the guest-owned WGL, until berrry.app publishes a site version past v701) into `build/wine/cache/`; not committed. `engine/wine/gps/gps_exec.c` and `gps_gles.c` are C ports of its `lib/gpu-stream.js` (NullExecutor, ring drain) and `lib/gpu-stream-webgl.js` (the WebGL executor), `gps_ir_glsl.c` of its shader IR -> GLSL compiler (`compileNativeIR`), and `engine/wine/gps/gps_layout.h` is generated from its `lib/gpu-stream.generated.js`; parts of `lib/_wine.js` (the pointer model, the Win16 DLL loader) and `lib/_wine_glide.js` (the Glide import) are JS ports of its host code | MIT | https://github.com/vgrichina/berrry-wine |
| Fonts the wine guest renders with (Wine's bitmap `.FON` strikes generated from Wine's sources, LGPL-2.1+; ANAKRON-derived Terminal, OFL; Wine's own Tahoma, Tahoma Bold, Marlett, Symbol, Wingdings and Webdings TrueType faces, LGPL-2.1+; Liberation Sans/Serif/Mono under Win98 file names, OFL 1.1; Comic Relief, OFL 1.1 — per wine-assembly `fonts/README.md`, whose sha256 for each file equals the catalog's; no Microsoft font) | `tools/wine/stage-data.py` copies them into a data dir at run time; `app.wine@full` (`lib/_wine_apps.js`) downloads the `.FON` files and the CP1252 subsets of the TrueType substitutes (`fonts/subset/`, mounted under Win98 names such as `TIMESBD.TTF`) from the pinned berrry.app site version into `vibe/data/wine/fonts/` on the device, each checked against the catalog's sha256 before it is kept; none are committed here | LGPL-2.1 (Wine fonts), SIL OFL 1.1 (the rest) | https://gitlab.winehq.org/wine/wine, https://github.com/liberationfonts |
| Desktop icons for the wine programs (wine-assembly `icons/apps/*.png`, 32x32, extracted from the programs' own icon resources: Solitaire, Minesweeper, Notepad, SkiFree, ...) | `tools/wine/stage-data.py` decodes them into raw RGBA in a data dir at run time; `app.wine@full` downloads the catalog's PNGs into `vibe/data/wine/icons/`; none are committed here | Same terms as the program each icon belongs to (Microsoft for the Windows accessories, SkiFree by Chris Pirih) | https://github.com/vgrichina/berrry-wine |
| The programs berrry.wine's catalog lists (`lib/_wine_catalog.js`, generated by `tools/wine/gen-catalog.js` from the site's `lib/apps.js`: Windows 98 accessories and Entertainment Packs, shareware and demo games, the DLLs they need such as MSVCRT, MFC42, RICHED20, CARDS) | Not redistributed: `app.wine@full` (`lib/_wine_apps.js`) downloads a program's files from the pinned berrry.app site version when the user opens it and caches them in `vibe/data/wine/apps/<id>/` on the device; `tools/wine/fetch-apps.js` does the same into `build/` for tests. The catalog itself holds only names, paths, sizes and sha256 hashes (a download that does not match is not kept); none of these files is in this repository or any build we publish (`scripts/release.sh` refuses a payload with a PE file in it), and a bare-metal image built with `mk-image.sh --wine` is for local testing only | Each program's own terms (Microsoft for Windows components, the publishers' shareware/demo licences) | https://github.com/vgrichina/berrry-wine |
| Store games of Berrry Wine (`lib/_wine_extras.js`, generated by `tools/wine/gen-extras.js`): Flight of the Amazon Queen, Beneath a Steel Sky and Lure of the Temptress on ScummVM 0.11.1 (with SDL 1.2.13; libmad, libmpeg2, libvorbis, libogg, libFLAC and zlib linked in), LMarbles 1.0.8 with SDL 1.2.15 and SDL_mixer 1.2.12 | Not in this repository or any build: the app downloads them when the user opens one, sha256-checked, from a host that also serves the source archives (none set yet). Archives and hashes are pinned in the script | Games: freeware, redistribution allowed with the readme intact and no fee for the game (John Passfield and Steven Stamatiadis; Revolution Software Ltd.). ScummVM, LMarbles, libmad, libmpeg2: GPL-2.0-or-later. SDL: LGPL-2.1. SDL_mixer, zlib: zlib licence. Xiph libraries: BSD-3-Clause | https://www.scummvm.org/ , https://lgames.sourceforge.io/ , https://www.libsdl.org/ |
| Tile World 1.3.2 by Brian Raiter with SDL 1.2.15 and the community CCLP1, CCLP2 and CCLP3 levels | Store download generated by `tools/wine/gen-extras.js`. The program, level sets, readmes, license texts and source archives are staged under `build/`. | Tile World: GPL 2. SDL: LGPL 2.1. The CCLP notices permit redistribution with contents intact. | https://www.muppetlabs.com/~breadbox/software/tworld/ |
| NetHack 3.4.3 for Windows | Catalog download. The generator stages the matching 3.4.3 source archive alongside the binary files. | NetHack General Public License. Copyright Stichting Mathematisch Centrum and M. Stephenson. | https://www.nethack.org/v343/downloads.html |
| Liquid War 5.6.2 for Windows with Allegro 4.1.12 | Catalog download. The generator stages both matching source archives alongside the binary files. | Liquid War GPL-2.0-or-later, copyright Christian Mauduit. Allegro 4 giftware, Shawn Hargreaves and contributors. | https://download.savannah.gnu.org/releases/liquidwar/ , https://liballeg.org/license.html |
| esbuild 0.25.11 (Mac build tool only, not shipped) | `tools/ios/prepare-claude-ios.sh` installs it into `~/.cache/berrry/esbuild` | MIT | https://github.com/evanw/esbuild |

**JavaScriptCore is no longer shipped.** The Android app runs the shared
QuickJS engine; no APK contains `libjsc.so` (or `libc++_shared.so`) any more.
`scripts/setup-jsc.sh` still fetches the prebuilt `jsc-android` package for the
JS engine benchmarks only. JavaScriptCore is LGPL-2.1 in part, so if you
redistribute a benchmark build, keep it an unmodified dynamic link.

**Claude Code is not redistributable.** The on-device host in `agents/claude-node/`
is our own MIT-licensed shim code; it unpacks a copy of Claude Code that *you*
download under Anthropic's terms. No Anthropic-owned bytes are committed here
(`agents/claude-node/cli.js*` and `vibe/claude-unpacked/` are gitignored).
The iOS host (`hosts/ios/ClaudeHost/`, build flag `BERRRY_CLAUDE_HOST`) follows the
same rule: it loads the user's `cli.js` from the app's Documents at run time and
never bundles it. `tools/ios/prepare-claude-ios.sh` builds that file on the Mac
under the git-ignored `build/claude-ios/`.

## Host deployment tools

The local iOS command runtime embeds `ios_system` at commit
`c948fb6a3213d74a33b7ad713c494bf75c37a39c` (BSD-3-Clause), including its adapted
BSD command sources with their individual copyright notices. Source is fetched
into `build/ios-system` from https://github.com/holzschu/ios_system . Its shell
framework includes the MIT-licensed Wasm3 fork at
`0e791b31dd4335cc8928bec6a74a9c39edcdefad` from
https://github.com/holzschu/wasm3 . `tools/ios/build-command-frameworks.sh`
fetches and builds these pinned sources. The iOS app embeds `ios_system`,
`files`, `shell`, `text`, and `awk`; other upstream command frameworks are not shipped.
The adapted AWK sources (`awk-awk-35/src`) carry the Lucent Technologies
permissive license, copied into the app as `awk-LICENSE.txt`. Our
`ios-system-awk.patch` preserves app signal handlers, uses a scoped thread-local
C locale, and checks cooperative job cancellation during interpreted execution.
`ios-system-cut.patch` builds text_cmds' `cut` (University of California
BSD license, copied into the app as `cut-LICENSE.txt`), which upstream ships as
source only, into the `text` framework with per-thread option state.
Our local launcher patch checks the WASM entry point before calling it and
avoids pointer arithmetic on a null filename-separator search result.
The Wasm3 submodule also carries a local cancellation patch: loop backedges
poll the app's job-cancellation hook, allowing a non-I/O WASM loop to stop.
The `ios_system` argv patch adds direct argument-array invocation for registered
commands without interpreting those argument bytes as shell syntax.
It also changes command directory operations to Darwin's thread-local cwd SPI,
initializes each command thread's directory, and clears it on cleanup. The
`ios-system-fts-cwd.patch` enables thread-local directory traversal in the
adapted BSD tools. These patches are specific to the sideloaded iOS runtime.
That patch also supplies live terminal dimensions through the app's synchronized
job-size hook for adapted native commands that query `ios_getenv`/window size.
It provides joined nested sessions for local tool calls, restores caller state,
and preserves caller-owned standard streams during command cleanup.
The structured pipeline entry point passes exact stage arguments through the
existing pipe launcher, joins intermediate stages, and collects the final
stage's status separately from launch success and other stages' statuses.
Optional metered relays charge intermediate bytes before forwarding them,
including raw descriptor writes. Their nonblocking I/O observes job cancellation,
and the pipeline joins relay threads before releasing borrowed callback context.
The same patch disables command-installed process signal handlers and signal
delivery from cancellation, resize, and pager cleanup. Adapted `signal` and
mutating `sigaction` calls report `ENOTSUP`; read-only handler queries remain
available. Cancellation and terminal size use the host job hooks instead.

WASI tools on iOS add more local patches to these pinned sources, all specific
to the sideloaded runtime: `ios-system-wasi-tools.patch` (resolve `<name>.wasm`
through the app's `berrry_wasi_resolve` hook, close a program's leftover WASIX
sockets after it returns), `wasm3-ios-fds.patch` (no leaked preopen
descriptors, readdir on its own descriptor, socket-aware `fd_fdstat_get`, and
the hook into our WASIX socket imports), and `wasm3-threads-abi.patch` (the
threads proposal's 0xFE atomics run single-threaded, passive data segments,
`memory.init`/`data.drop`, and an imported memory allocated by the host). The
code those patches pull in is ours and MIT: `tools/ios/runtime/berrry_wasix.c`
and `tools/ios/runtime/berrry_wasm_atomics.h`, both compiled into the shell
and `ios_system` frameworks.

The local iOS execution prototype evaluates Wasm3 at commit
`28ecb9af6d2040e474a70f7cb7f43666740141fb` (MIT), fetched into the ignored build
directory. Upstream: https://github.com/wasm3/wasm3 . It is not yet bundled
with the app. Fx's existing WASM surface uses the same Apache-2.0-licensed
source already tracked above for the native Fx builds.
The native iOS compile probe uses Fx v0.0.20 (commit
`1da8221cafc4df7893d5afd78ede6b93f1413837`, the same revision as the
Kindle/Android build) from that same repository, with
`tools/ios/patches/fx-ios-managed-upgrade.patch` disabling self-updates on iOS
and directing explicit upgrade requests to update the containing app. The
source and products stay in the ignored build directory. The patched Fx library
is now embedded in the iOS app for direct headless terminal commands.
`tools/ios/fetch-fx-dependencies.sh` fetches missing inputs only, pins the Fx
revision above, and checks the Apple Silicon Zig 0.17.1 archive SHA-256
`75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d`.
`tools/ios/patches/fx-embedded-entry.patch` adds an experimental library build
and C entry point, returns ordinary command status to the caller, and clears
borrowed I/O references between serialized calls. The app and native probes
use the same entry point.
Its stream-aware entry point routes direct CLI writes and Zig standard-file
access to borrowed host descriptors; `tools/ios/fx-embedded.h` documents the
experimental ABI and remaining restrictions.
The embedding patch also redirects ACP's native stdin read to the borrowed
input descriptor and prevents Fx's raw environment lookup from preferring the
containing process's variables over the supplied job environment.
`tools/ios/build-fx-framework.sh` packages this same patched source as
`FxEmbedded.framework`, including its Apache-2.0 license, in the app bundle.
The `BerrryFx` tests load that app-owned framework. The terminal dispatches
direct Fx invocations to the separate embedded-agent queue; it is not an
ios_system command and cannot yet participate in terminal shell pipelines.
The local `tools/ios/fx/embedded_process.zig` adapter is copied alongside Fx's
shared I/O module and wired by the embedding patch to Berrry job callbacks.
It resolves relative cwd in the invoking thread and translates directory-handle
cwd to an absolute path snapshot for the host command API.
Its optional pipeline callback submits all stages as one Berrry job and reuses
the process adapter's wait/cancel ownership contract; the original three-entry
process callback structure is unchanged.
The experimental iOS Codex build fetches OpenAI Codex tag `rust-v0.180.0`
(commit `cc8ab2ea5654c15673ca3095fee461c88429a0c3`, Apache-2.0) into the ignored
`build/codex-src` and applies `tools/ios/patches/codex-ios-embedded.patch`:
an iOS process backend in `codex-utils-pty` that hands every child command to
the host's `berrry_process_*` API, an exported C entry point in the `cli`
crate, argv/exit handling for in-process use, no `arboard` clipboard on
iOS, and `rustls-platform-verifier` (MIT/Apache-2.0, already in Codex's
lockfile) for TLS roots on iOS, plus a per-run process stand-in
(`cli/src/ios_process.c`: each in-process run gets its own fds 0-2, env, cwd,
terminal state and Ctrl-C flag, so several run at once). The patch also gives
Codex's code mode a QuickJS backend run in-process on iOS (no V8 there): it
adds the crates.io `rquickjs` 0.14 family (`rquickjs`, `-core`, `-macro`,
`-sys`; MIT), and `rquickjs-sys` compiles the QuickJS C sources it bundles
(MIT) into the framework. Codex 0.180 depends on Microsoft's mxc-sdk (MIT) by git; the script
clones it at the pinned commit into the ignored `build/codex-ios-mxc`, applies
`tools/ios/patches/mxc-sdk-ios.patch` (three call sites gated off on iOS), and
Codex's Cargo `[patch]` table points at that copy. The same is done for
Codex's crossterm fork (MIT) in `build/codex-ios-crossterm` with
`tools/ios/patches/crossterm-ios.patch` (its event reader and raw-mode state
kept per run). `tools/ios/build-codex-framework.sh` packages the result as
`CodexEmbedded.framework` with Codex's LICENSE and NOTICE. Cargo fetches the
workspace's locked crates.io dependencies at build time; their licenses are
those recorded in upstream `codex-rs/deny.toml`/`Cargo.lock` and are not yet
collected into the app bundle (needed before any distribution).
The optional iOS `git`/`lg2` command builds Nicolas Holzschuch's libgit2 fork
(the lg2 a-Shell ships) at commit `9287439f4cfea698f17f1b2dee7f86639b33e0d0`
(libgit2 1.9.0) into the ignored `build/libgit2-src` and applies
`tools/ios/patches/lg2-berrry.patch`: removal of a stale merge block in
`src/CMakeLists.txt`, `git__getenv` reading the ios_system job environment,
an `lg2_main` entry point, `-C`/`-c`/no-op global flags, known_hosts
handling in the libssh2 transport (accept-new, line-by-line loading that
skips entries libssh2 cannot parse, `@revoked`), a `~/.ssh/config` reader
(new `src/libgit2/transports/ssh_config.c` and `include/git2/sys/ssh_config.h`,
GPL-2.0 with the linking exception like the rest of libgit2), prompt-free SSH
key lookup, an Ed25519 `ssh-keygen` (`examples/ssh-keygen.c`, CC0 like the
other examples), a fix for an uninitialized buffer in `fetch`, `pull`/`merge`/
`commit` fixes for merge commits (FETCH_HEAD message, configured identity,
`MERGE_HEAD` parents), `ls-remote` outside a repository, and small lg2
subcommand additions (`rev-parse --show-toplevel` and friends,
`branch --show-current`, `remote -v`/`get-url`, `config --get`, `init` without
a path, 7-digit `log --oneline`, a `restore` subcommand in `examples/reset.c`
for the rescue rollback). `tools/ios/build-lg2-framework.sh` links it as
`lg2.framework` (a dynamic framework, statically containing libgit2) and copies
libgit2's `COPYING` (GPL-2.0 with the linking exception, plus the bundled
sha1dc, llhttp, PCRE and LGPL-2.1+ xdiff notices) into it as `LICENSE.txt`.
Modified libgit2 files are GPL-2.0: the pinned source plus the patch in this
repo is their corresponding source, and must stay available wherever the
framework is distributed. HTTPS uses Apple's SecureTransport. SSH uses
libssh2 1.11.1 (BSD-3-Clause, sha256
`d9ec76cbe34db98eec3539fe2c899d26b0c837cb3eb466a56b0f109cabf658f7`) on
OpenSSL 3.5.9's libcrypto (Apache-2.0, sha256
`603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a`), both
built static from their release tarballs into the ignored
`build/ios-lg2-deps/` and linked into `lg2.framework`; their license files are
copied into it as `LICENSE-libssh2.txt` and `LICENSE-OpenSSL.txt`. The only
published binary
(`holzschu/libgit2` release `ios_1.0`, `lg2.xcframework.zip`, sha256
`7d205a771be8d120a80d2f7281135dfffd21a3713c86eb4f1957638f6b4b365e`, the one
a-Shell pins) is not used: it has only an x86_64 simulator slice and links
holzschu's `libssh2.framework` (libssh2 1.11.0, BSD-3-Clause) and
`openssl.framework` (OpenSSL 1.1.1w, OpenSSL/SSLeay license).
The shell framework also builds the pinned dependency's
`shell_cmds/printf/printf.c` (BSD-3-Clause; copyright Garrett D'Amore, Nexenta
Systems, and the Regents of the University of California). The local
`ios-system-printf.patch` adds its framework build entry, job-local stdio,
thread-local formatting state, and per-invocation locale/scratch cleanup.
`prepare-command-resources.py` registers `printf` and copies its complete
copyright/license header into the app as `printf-LICENSE.txt`.
The local `zig-ios-embedded-io.patch` modifies an isolated copy of Zig 0.17
standard-library `Io/Threaded.zig` (MIT) for embedded iOS library builds only.
It disables app-wide signal installation/delivery and routes stream I/O through
Berrry host callbacks. `prepare-fx-zig-library.py` verifies the original source
SHA-256 before copying and patching; the installed Zig toolchain is unchanged.
Network stream reads/writes and IP connection setup also use host callbacks.
Embedded timer sleeps check cancellation in bounded intervals without SIGIO.
DNS lookup uses Berrry's CFNetwork bridge with asynchronous CFHost resolution
and cooperative cancellation. Canonical-name output is not provided by this bridge.
Unix-domain connections also use the cancellable host connect bridge, retaining
Unix path/permission error mappings and closing failed connections. This backend
remains experimental.
The local `zig-ios-platform-trust.patch` modifies the same isolated Zig 0.17
MIT-licensed TLS client to delegate iOS server-chain trust to Security.framework
through `CommandTLS`. The original TLS source SHA-256 is checked before patching.
System trust and hostname policy are required; no custom anchors or network
certificate fetching are enabled. Zig retains its handshake/key verification.
The `fx-ios-detached-io.patch` keeps an embedded invocation's Zig I/O runtime
alive while detached connection threads still use it.
The `fx-ios-headless-cancellation.patch` replaces process-wide SIGINT handling
in library-mode headless invocation scopes with an explicit atomic cancellation
entry point. The local `fx-ios-terminal-permissions.patch` enables upstream's
one-action approval prompt over borrowed streams only when the host identifies
a direct interactive terminal invocation. It renders the prepared bounded file
preview before requesting consent. Automated calls retain noninteractive behavior.
The Threaded I/O callbacks also check the host job's latched cancellation flag,
including I/O on the outer CLI thread, which is not a Zig task.
The headless cancellation patch
also preserves the exact ask exit status at the borrowed-stream
entry instead of reducing cancellation to generic failure. Its optional
cancellable entry samples a host job latch after resetting invocation state,
and scope installation preserves cancellation received during startup. Standalone executable
signal behavior is retained. A diagnostic
entry exercises the production scope without sending signals to the host.
The `fx-ios-direct-executor.patch` connects the existing read-only foreground
planner/executor to those callbacks for iOS library invocations,
preserving the upstream output budget and replacing process-group cancellation
with job cancellation. Multi-stage plans require the metered host callback so
intermediate relay bytes share the original budget with final stdout/stderr.

`ios-deploy` 1.12.2 is installed with Homebrew to install and launch the iOS 16
build over USB. It is host tooling, not linked into or bundled with Berrry.
License: GPL-3.0-or-later and BSD-3-Clause.
Upstream: https://github.com/ios-control/ios-deploy

## Bundled in release artifacts only

The on-device Linux userland (`$PREFIX` bootstrap tarball, built by
`scripts/box-build-bootstrap.sh` from `vibe-packages/`, which is gitignored)
packages Debian/Termux-derived binaries — bash, coreutils, git, clang, node,
ripgrep, fd, jq, tmux, gh, android-tools (adb, Apache-2.0, with its abseil-cpp,
protobuf, fmt and pcre2 deps), and others. Each keeps its upstream license
(predominantly GPL-2.0/GPL-3.0, MIT, and Apache-2.0). If you redistribute the
bootstrap tarball, ship the corresponding source offer required by the GPL
components. The tarball is not part of this repository.

A built Android APK contains only our `libvibe.so` (the engine, with QuickJS
linked in, see "Fetched at build time", and the vendored HarfBuzz and TinySoundFont) and `classes.dex`. It no longer bundles
ICU or expat: those were leftovers of the removed WPE WebKit experiment.

The release widget payload (`berrry-payload-<versionCode>.tar.gz`, built by
`scripts/release.sh`) contains our committed `vibe/` tree (widgets, the
`agents/claude-node` hosting shims with the vendored `ws`, and the `agents/codex`
and `agents/fx` wrappers; never Claude Code's `cli.js`/`bundle/` or any Codex/Fx
binary), plus `LICENSE`, this file, and the fonts from `scripts/fetch-fonts.sh`
(Inter, Droid Sans Mono as `default.ttf`, Hack, Noto Emoji, Noto Sans Symbols
1/2, Noto Sans CJK SC) with their license texts under `vibe/fonts/licenses/`.

`LICENSE` and this file also ship in the iOS app (`legal/`, staged by
`scripts/build-ios.sh`), in the Kindle extension zip (the extension root,
with the font licenses under `fonts/licenses/`;
`hosts/kindle/build-berrry-os-extension.sh`) and in the bare-metal image's
ramfs (`vibe/`, font licenses under `vibe/fonts/licenses/`;
`tools/baremetal/mk-image.sh`).

## Referenced, not included

The iOS shell probe (`tools/ios/probe-dash-native.sh`) fetches
`dash_iOS` at commit `3da49bb7ac15458ea4f554b589dde5197816f6ba` from
https://github.com/holzschu/dash_iOS into the ignored build directory. It is
only embedded in the optional `BerrryDash` test bundle, not the normal app.
Its `COPYING` contains BSD redistribution terms and
a GPL-2.0-or-later notice for `mksignames.c`, whose generated output is linked
into dash. Preserve and review those notices before distributing shell builds.
The local `dash-ios-directory.patch` and `tools/ios/dash/berrry_dash_directory.h`
route its iOS `cd` builtin through ios_system's session-aware, thread-local
directory API. The probe verifies that the resulting binary no longer imports
libc `chdir`; this does not address the shell's other process-global state.
The local `dash-ios-signals.patch` removes host signal-handler changes and
signal raising from the iOS build, preserves local EXIT traps, and explicitly
rejects OS-signal traps until a virtual delivery mechanism is implemented.
The probe framework includes upstream `COPYING` as `dash-LICENSE.txt`.
The local `dash-ios-environment.patch` initializes shell variables from the
explicit ios_system job environment, copying values into shell-owned storage,
instead of importing the host process environment.
The local `dash-ios-cancellation.patch` checks Berrry's cooperative cancellation
hook at shell evaluation boundaries and unwinds with status 130 without sending
process signals. Cancellation skips EXIT-trap evaluation; normal exits retain
their traps. A missing host cancellation hook prevents execution with status 126.
The ios_system argv patch also provides nested child cwd/environment options,
with a copied per-child environment and restoration of parent state.
Nested structured pipelines share this scoped session path and use the joined
exact-argument pipeline dispatcher; JS exposes it as `execPipeline`.
The local `dash-ios-substitution.patch` captures synchronous command-substitution
output in an anonymous temporary file, avoiding pipe-buffer deadlock, and restores
the previous stream and exception handler on success or shell exceptions.
The `dash-ios-substitution-read.patch` reads completed captures to EOF without
pipe-readiness polling and preserves the substitution exit status after short reads.
The `dash-ios-substitution-variables.patch` journals shell variables and options
around command substitution, restores their values and flags, removes newly
created variables, and distinguishes snapshot scopes from real function scopes.
The `dash-ios-substitution-directory.patch` snapshots the directory descriptor
and dash's logical/physical path caches, then restores them when substitution
returns or unwinds. PWD/OLDPWD values remain covered by the variable journal.
The `dash-ios-substitution-exit.patch` isolates EXIT traps and converts child
exit/error exceptions into substitution results while preserving parent control
state. Cancellation still propagates out without running unbounded trap code.
The `dash-ios-substitution-parameters.patch` gives substitutions an owned copy
of positional arguments and restores the parent's argument/getopts state on exit.
The `dash-ios-substitution-aliases.patch` copies and detaches alias tables for
substitutions, unwinds child parser frames, and restores the parent table on
normal return, shell error, or explicit exit.
The `dash-ios-substitution-functions.patch` scopes command tables and retains
reference-counted function bodies so child definitions/removals do not change
the parent, including when the parent function is still executing.
The `dash-ios-subshell.patch` shares that state isolation with foreground
parenthesized groups and scopes their redirected streams across all commands,
including trap evaluation and error/cancellation cleanup.
The local `dash-ios-heredoc.patch` prepares here-document input in an anonymous
temporary file instead of forking a pipe writer. Quoting and expansion remain
handled by dash's parser and expander.
The local `dash-ios-registry.patch` resolves registered embedded commands
without requiring executable files on PATH, after shell functions and builtins.
The `dash-ios-redirection-cleanup.patch` closes saved descriptor duplicates
when a redirection scope ends on iOS.
The `dash-ios-child-environment.patch` supplies dash's exported environment
when launching external commands through ios_system, including command-local
assignments, instead of reusing the initial job environment.
The ios_system argv/runtime patch also integrates the project-owned
`tools/ios/runtime/berrry_scoped_environment.h`: explicit exec environments are
copied into command-owned thread-local storage, inherited by nested dispatch,
and freed on command completion. Get/set/unset/put and enumeration use that
storage while active; ordinary root-session behavior remains unchanged.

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
`tools/music-catalog.mjs`) lists recordings that are streamed from archive.org
at play time; no audio is redistributed by this repo or its release artifacts.

| Recording | Performer / publisher | License | Source |
| --- | --- | --- | --- |
| J. S. Bach, Goldberg Variations BWV 988 | Kimiko Ishizaka (Open Goldberg Variations) | CC0 1.0 | https://archive.org/details/OpenGoldbergVariations |
| J. S. Bach, The Art of Fugue BWV 1080 | Kimiko Ishizaka | CC0 1.0 | https://archive.org/details/pandacd-715-js-bach-the-art-of-the-fugue-kunst-der-fuge-bwv-1080 |
| Chopin, selected works | Musopen | CC0 1.0 | https://archive.org/details/musopen-chopin |
| Beethoven, Moonlight Sonata (III) | Paul Pitman / Musopen | Public Domain Mark 1.0 | https://archive.org/details/MoonlightSonata_845 |
| Beethoven, Symphony No. 5 (I) | Musopen | Public Domain Mark 1.0 | https://archive.org/details/SymphonyNo.5 |

The Music app's Discover view also queries Internet Archive's public search
and metadata APIs at runtime (`archive.org/advancedsearch.php` and
`archive.org/metadata/`). Search results and MP3 audio are supplied by Internet
Archive and its uploaders; no additional recordings are bundled. Recording
licenses are displayed from item metadata, with a Source link to the original
item. Live Music Archive / Grateful Dead recordings have artist-specific
permissions and are streaming-only in this app. Downloading is offered for
non-restricted recordings marked CC0 or Public Domain Mark.

### Map tiles

The Map app (`apps/internet/map@full`, via `lib/_maptiles.js`) fetches vector
tiles at run time from OpenFreeMap (https://openfreemap.org) and caches them
under `vibe/data/cache/maptiles/`; no map data is in this repo or its release
artifacts. The data is © OpenStreetMap contributors, ODbL 1.0
(https://www.openstreetmap.org/copyright), in the OpenMapTiles schema
(https://openmaptiles.org, CC-BY 4.0); the app shows
"© OpenStreetMap · OpenMapTiles" on the map. Search uses the OSM Nominatim API.
A different tile host is set in `vibe/data/map/tiles.json`.

Directions (`lib/_route.js`) ask the public Valhalla server run by FOSSGIS
(https://valhalla1.openstreetmap.de, fair-use, no key) for walk / bike / car
routes and cache them under `vibe/data/routes/`. Routes are computed from
OpenStreetMap data, © OpenStreetMap contributors, ODbL 1.0. The test replies in
`testbed/fixtures/route/` are three such routes, kept under the same terms.

`third_party/wpe/` holds an unused experiment with the WPE WebKit port
(BSD/LGPL). It is gitignored and not linked into any current build.

---

Something missing or misattributed here? Please open an issue — attribution
errors are treated as bugs.

The iOS font bundle includes unmodified Noto Sans CJK SC Regular 2.004
(Copyright 2014-2021 Adobe), under SIL OFL 1.1. Source:
https://github.com/notofonts/noto-cjk at revision
`f8d157532fbfaeda587e826d4cd5b21a49186f7c`. It is fetched by
`scripts/fetch-fonts.sh`; iOS staging verifies its SHA-256. The license and
attribution are bundled from `tools/ios/font-licenses/`. This face adds about
16.4 MB before app compression and uses Simplified Chinese regional glyph forms.
