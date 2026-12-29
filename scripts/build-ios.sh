#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# APPLE_TEAM (device signing) from the gitignored tools/devices.env, if any.
. tools/devices.sh
berrry_load_devices "$ROOT"
sdk="${1:-iphonesimulator}"
shift || true
bash tools/ios/build-command-frameworks.sh "$sdk"
bash tools/ios/build-fx-framework.sh "$sdk"
# BERRRY_IOS_SLIM=1: a phone-sized app (about 80 MB instead of 520): no
# Codex (347 MB), no gh (37 MB), one Fx copy (one fx run at a time) and its
# own derived data, so no test bundles left over from test runs. Each part
# reports "not bundled" at run time when it is missing.
slim="${BERRRY_IOS_SLIM:-0}"
[[ "$slim" == 1 ]] && export BERRRY_GH=0
[[ "$slim" == 1 ]] || bash tools/ios/build-codex-framework.sh "$sdk"
[[ "${BERRRY_RG:-1}" == 0 ]] || bash tools/ios/build-ripgrep-framework.sh "$sdk"
[[ "${BERRRY_LG2:-1}" == 0 ]] || bash tools/ios/build-lg2-framework.sh "$sdk"
[[ "${BERRRY_GH:-1}" == 0 ]] || bash tools/ios/build-gh-framework.sh "$sdk"
# BERRRY_LINUXKIT=1: the GPL flavor. Links ios-linuxkit (an AArch64 Linux
# guest, GPLv3) into the app as LinuxkitEmbedded.framework for `linux` and
# `agy`; the whole build is then GPL (tools/ios/patches/linuxkit/LICENSE.md).
# The default (0) fetches nothing from linuxkit and embeds none of it.
linuxkit_args=()
if [[ "${BERRRY_LINUXKIT:-0}" == 1 ]]; then
  bash tools/ios/build-linuxkit-framework.sh "$sdk"
  linuxkit_args=("BERRRY_LINUXKIT=1")
fi
# Native curl (curl_ios + openssl + libssh2), which `curl` runs first;
# BERRRY_CURL_NATIVE=0 leaves it out and `curl` runs the bundled WASIX curl.
curl_args=()
if [[ "${BERRRY_CURL_NATIVE:-1}" == 0 ]]; then
  curl_args=("BERRRY_CURL_NATIVE=0")
else
  bash tools/ios/build-curl-native-framework.sh "$sdk"
fi
node tools/ios/prepare-command-resources.mjs
# Download/build the existing, pinned engine dependency if absent.
if [[ ! -f hosts/kindle/artifacts/quickjs-2026-06-04/quickjs.c ]]; then
  bash hosts/kindle/build-berrry-js-runner.sh host
fi
sh hosts/kindle/patch-quickjs.sh hosts/kindle/artifacts/quickjs-2026-06-04
mkdir -p build/ios-resources/widgets build/ios-resources/fonts
# Bundle source only. Never copy personal data, caches, credentials or state,
# nor the Windows programs a host run fetched into data/wine/ (app.wine
# downloads those on the device: docs/berrry-wine.md, "Windows content").
rsync -a --delete --exclude='data/wine/' --include='*/' --include='*.js' --include='link-params' --include='/surfaces.json' --exclude='*' \
  os/ build/ios-resources/widgets/
# Our license and the third-party notices, in the bundle under legal/.
rm -rf build/ios-resources/legal && mkdir -p build/ios-resources/legal
cp LICENSE NOTICE.md build/ios-resources/legal/
if [[ "${BERRRY_LINUXKIT:-0}" == 1 ]]; then
  cp tools/ios/patches/linuxkit/LICENSE.md build/ios-resources/legal/LINUXKIT-GPL.md
  cp build/linuxkit-src/LICENSE.md build/ios-resources/legal/LINUXKIT-LICENSE.md
  cp build/linuxkit-src/LICENSE.IOS build/ios-resources/legal/LINUXKIT-LICENSE.IOS
fi
node tools/ios/prepare-font-resources.mjs
# WASI tools run by wasm3 as ordinary commands; built once, then reused.
if [[ ! -d build/wasi-tools/bin ]]; then
  bash tools/ios/build-wasi-tools.sh || echo "warning: some WASI tools failed to build" >&2
fi
rm -rf build/ios-resources/wasi-bin && mkdir -p build/ios-resources/wasi-bin
cp tools/ios/wasi-packages.json build/ios-resources/wasi-bin/packages.json
cp build/wasi-tools/bin/*.wasm build/ios-resources/wasi-bin/ 2>/dev/null || true
# Prebuilt packages bundled too (curl + its CA bundle), pinned and sha256-checked.
bash tools/ios/fetch-bundled-wasi.sh build/ios-resources/wasi-bin || echo "warning: bundled WASI packages not fetched: curl installs on first use" >&2
# Claude host JS runtime (BERRRY_CLAUDE_HOST); never includes Claude Code itself.
# Claude's Bash tool runs on just-bash (tools/just-bash); build it once (needs network).
[ -f tools/just-bash/build/jb.cjs ] || sh tools/just-bash/build.sh > /dev/null || echo "warning: just-bash not built: Claude Code will have no shell" >&2
bash tools/ios/stage-claude-host.sh build/ios-resources/claude-host > /dev/null
# BERRRY_WINE=1: link berrry.wine's Windows guest (docs/berrry-wine.md) as a
# prebuilt static library; env.wine and the launcher's Windows tile appear.
wine_args=()
if [[ "${BERRRY_WINE:-0}" == 1 ]]; then
  wine_lib="$(bash tools/wine/build-wine-ios.sh "$sdk" | tail -1)"
  wine_args=("BERRRY_WINE_LDFLAGS=-force_load $wine_lib")
fi
# BERRRY_STORE=1: the App Store flavor. It leaves out what review rejects
# (the silent-audio background keepalive, Main.m); the default is the full DIY
# build installed with developer mode. A settings level the project leaves
# unset, so it adds to the project's defines instead of replacing them.
store_args=()
[[ "${BERRRY_STORE:-0}" == 1 ]] && store_args=("GCC_PREPROCESSOR_DEFINITIONS_NOT_USED_IN_PRECOMPS=BERRRY_STORE=1")
# BERRRY_APP_GROUP=1: sign the app and its share extension with the app group
# group.com.berrry.os (hosts/ios/OpenIn.h). The group has to be registered
# for the signing team once (Xcode > Berrry target > Signing & Capabilities >
# App Groups > +); command-line automatic signing enables the capability but
# does not create the group, and the build then fails on the profile. Without
# it (the default) the extension hands items over on a team-only named
# pasteboard instead.
group_args=()
[[ "${BERRRY_APP_GROUP:-0}" == 1 ]] || group_args=("CODE_SIGN_ENTITLEMENTS=")
spec=hosts/ios/project.yml
if [[ "$slim" == 1 ]]; then
  # The same spec minus the frameworks slim leaves out (each a 3-line entry).
  spec=hosts/ios/project.slim.yml
  awk '/- framework: .*\/(CodexEmbedded|GhEmbedded|FxEmbedded[2-9])\.framework/ { skip = 3 }
       skip > 0 { skip--; next } { print }' hosts/ios/project.yml > "$spec"
fi
xcodegen generate --spec "$spec"
# The command frameworks are built arm64-only for the simulator; without this a
# generic simulator build also links x86_64 and fails on missing ios_system symbols.
arch_args=()
[[ "$sdk" == iphonesimulator ]] && arch_args=(ARCHS=arm64)
# BERRRY_IOS_CONFIG / BERRRY_IOS_ACTION (default Debug / build):
# scripts/release-ios-testflight.sh os archives with Release / archive.
xcodebuild -project hosts/ios/Berrry.xcodeproj -scheme Berrry -configuration "${BERRRY_IOS_CONFIG:-Debug}" \
  -sdk "$sdk" -derivedDataPath "${BERRRY_IOS_DERIVED_DATA:-build/ios$([[ "$slim" == 1 ]] && echo -slim)}" ${arch_args[@]+"${arch_args[@]}"} \
  ${wine_args[@]+"${wine_args[@]}"} \
  ${store_args[@]+"${store_args[@]}"} \
  ${group_args[@]+"${group_args[@]}"} \
  ${linuxkit_args[@]+"${linuxkit_args[@]}"} \
  ${curl_args[@]+"${curl_args[@]}"} \
  CURRENT_PROJECT_VERSION="$(git rev-list --count HEAD 2>/dev/null || echo 1)" "$@" "${BERRRY_IOS_ACTION:-build}"
