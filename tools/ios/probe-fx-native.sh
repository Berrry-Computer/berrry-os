#!/bin/bash
# Compile feasibility only: this does not produce an embedded, runnable iOS command.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FX_REV=1da8221cafc4df7893d5afd78ede6b93f1413837
FX_SOURCE="$ROOT/hosts/kindle/artifacts/fx-src"
FX_ZIG="$ROOT/hosts/kindle/artifacts/zig-aarch64-macos-0.17.1/zig"
if [[ ! -x "$FX_ZIG" || ! -d "$FX_SOURCE" ]]; then
  echo 'First fetch the pinned Fx source and Zig with hosts/kindle/build-fx-armv7.sh fetch.' >&2
  exit 1
fi
[[ "$(git -C "$FX_SOURCE" rev-parse HEAD)" == "$FX_REV" ]]
[[ "$("$FX_ZIG" version)" == 0.17.1 ]]
mkdir -p "$ROOT/build"
# Preserve the Kindle checkout and its platform patches: Fx is patched in its own
# tree under build/. One fixed tree per mode, rebuilt only when an input below
# changes, so Zig's cache (.zig-cache inside it, keyed on these paths) skips
# unchanged work. A fresh mktemp tree per run rebuilt all of Fx on every app
# build and left ~200 MB behind each time.
PROBE_SOURCE="$ROOT/build/ios-fx-native-${1:-native}"
INPUTS="$( { echo "$FX_REV"; "$FX_ZIG" version; cat "$0" "$ROOT/tools/ios/prepare-fx-zig-library.mjs" \
  "$ROOT"/tools/ios/patches/fx-*.patch "$ROOT"/tools/ios/patches/zig-ios-*.patch \
  "$ROOT/tools/ios/fx/embedded_process.zig"; } | shasum -a 256)"
if [[ "$(cat "$PROBE_SOURCE/.berrry-inputs" 2>/dev/null)" != "$INPUTS" ]]; then
  rm -rf "$PROBE_SOURCE"
  mkdir -p "$PROBE_SOURCE"
  git -C "$FX_SOURCE" archive "$FX_REV" | tar -x -C "$PROBE_SOURCE"
  cd "$PROBE_SOURCE"
  # Keep git apply inside this archive, not the enclosing Berrry checkout.
  git init --quiet
  git apply "$ROOT/tools/ios/patches/fx-ios-managed-upgrade.patch"
  git apply "$ROOT/tools/ios/patches/fx-embedded-entry.patch"
  git apply "$ROOT/tools/ios/patches/fx-ios-direct-executor.patch"
  git apply "$ROOT/tools/ios/patches/fx-ios-headless-cancellation.patch"
  git apply "$ROOT/tools/ios/patches/fx-ios-terminal-permissions.patch"
  git apply "$ROOT/tools/ios/patches/fx-ios-interactive-terminal.patch"
  git apply "$ROOT/tools/ios/patches/fx-ios-sandbox-search-open.patch"
  git apply "$ROOT/tools/ios/patches/fx-ios-virtual-paths.patch"
  git apply "$ROOT/tools/ios/patches/fx-ios-detached-io.patch"
  cp "$ROOT/tools/ios/fx/embedded_process.zig" src/core/shared/embedded_process.zig
  "$FX_ZIG" fmt --check src/core/upgrade/auto_upgrade.zig src/core/upgrade/upgrade_runtime.zig
  "$FX_ZIG" fmt --check build.zig src/main.zig src/core/shared/io.zig src/core/shared/embedded_process.zig src/core/permissions/direct_command.zig src/core/shell_command/command_effect.zig src/core/cli/cli_ask.zig \
    src/ui/shell_runtime.zig src/ui/resize_runtime.zig src/core/app/app_lifecycle.zig \
    src/core/auth/login_flow.zig src/core/auth/grok_oauth.zig src/core/cli/cli_surface.zig src/core/workspace/pathing.zig \
    src/core/execution/process_tree.zig src/gateway/client.zig src/core/shared/http_pool.zig
  node "$ROOT/tools/ios/prepare-fx-zig-library.mjs" "$(dirname "$FX_ZIG")/lib" "$PROBE_SOURCE/zig-lib"
  printf '%s\n' "$INPUTS" > "$PROBE_SOURCE/.berrry-inputs"
fi
cd "$PROBE_SOURCE"
# Virtual paths (tools/ios/vfs): the libc stand-ins go into the fx-embedded
# image as one object, so Fx's own calls bind to them instead of libSystem's.
# Outside an iOS app container they pass every path through (the Mac probe).
VFS_OBJECT="$PROBE_SOURCE/berrry_vfs_libc.o"
vfs_object() {
  "$@" -std=c11 -O2 -Wall -Wextra -I "$ROOT/tools/ios/vfs" \
    -c "$ROOT/tools/ios/vfs/berrry_vfs_libc.c" -o "$VFS_OBJECT"
}
if [[ "${1:-}" == embedded-host ]]; then
  vfs_object clang
  "$FX_ZIG" build fx-embedded -Doptimize=ReleaseSmall -Dberrry-vfs-object="$VFS_OBJECT"
  clang -Wall -Wextra -Werror "$ROOT/tools/ios/probe-fx-embedded.c" \
    -o "$ROOT/build/probe-fx-embedded"
  "$ROOT/build/probe-fx-embedded" "$PROBE_SOURCE/zig-out/lib/libfx-embedded.dylib"
  node "$ROOT/tools/ios/probe-fx-acp.mjs" "$PROBE_SOURCE/zig-out/lib/libfx-embedded.dylib"
  exit
fi
FX_SDK=iphoneos
# Match the app's deployment target; Zig 0.17 otherwise stamps minos 18.0.
FX_TARGET=aarch64-ios.16.0
FX_STEPS=(install)
FX_EXTERNAL_LINK=0
FX_CLANG_TARGET=arm64-apple-ios16.0
if [[ "${1:-}" == embedded-ios ]]; then
  # Zig 0.17's Mach-O linker leaves every libSystem symbol undefined against
  # the iPhoneOS SDK (the simulator SDK links), so Apple's linker makes the dylib.
  FX_STEPS=(fx-embedded -Dembedded-static=true -Dberrry-vfs-object="$VFS_OBJECT")
  FX_EXTERNAL_LINK=1
elif [[ "${1:-}" == embedded-simulator ]]; then
  FX_STEPS=(fx-embedded -Dberrry-vfs-object="$VFS_OBJECT")
  FX_SDK=iphonesimulator
  FX_TARGET=aarch64-ios.16.0-simulator
  FX_CLANG_TARGET=arm64-apple-ios16.0-simulator
elif [[ $# != 0 ]]; then
  echo 'Usage: probe-fx-native.sh [embedded-host|embedded-ios|embedded-simulator]' >&2
  exit 2
fi
FX_ZIG_LIB="$PROBE_SOURCE/zig-lib"
IOS_SDK="$(xcrun --sdk "$FX_SDK" --show-sdk-path)"
if [[ "${1:-}" == embedded-* ]]; then vfs_object xcrun --sdk "$FX_SDK" clang -target "$FX_CLANG_TARGET" -isysroot "$IOS_SDK"; fi
# Zig 0.17 dropped `zig build --zig-lib-dir`; the environment variable remains.
ZIG_LIB_DIR="$FX_ZIG_LIB" "$FX_ZIG" build "${FX_STEPS[@]}" -Dtarget="$FX_TARGET" -Doptimize=ReleaseSmall \
  --sysroot "$IOS_SDK" --search-prefix /usr \
  --prefix "$ROOT/build/ios-fx-native-probe"
if [[ "$FX_EXTERNAL_LINK" == 1 ]]; then
  FX_LIB="$ROOT/build/ios-fx-native-probe/lib"
  xcrun --sdk "$FX_SDK" clang -target arm64-apple-ios16.0 -isysroot "$IOS_SDK" -dynamiclib \
    -Wl,-all_load "$FX_LIB/libfx-embedded.a" "$VFS_OBJECT" -o "$FX_LIB/libfx-embedded.dylib" \
    -install_name @rpath/FxEmbedded.framework/FxEmbedded -Wl,-headerpad_max_install_names
fi
