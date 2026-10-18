#!/bin/bash
# Compile feasibility only: this does not produce an embedded, runnable iOS command.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FX_REV=14f00f6be246789496f987317cc5af28b81aad16
FX_SOURCE="$ROOT/tools/kindle/artifacts/fx-src"
FX_ZIG="$ROOT/tools/kindle/artifacts/zig-aarch64-macos-0.16.0/zig"
if [[ ! -x "$FX_ZIG" || ! -d "$FX_SOURCE" ]]; then
  echo 'First fetch the pinned Fx source and Zig with tools/kindle/build-fx-armv7.sh fetch.' >&2
  exit 1
fi
[[ "$(git -C "$FX_SOURCE" rev-parse HEAD)" == "$FX_REV" ]]
[[ "$("$FX_ZIG" version)" == 0.16.0 ]]
mkdir -p "$ROOT/build"
# Preserve the Kindle checkout and its platform patches. Keep probe sources for diagnostics.
PROBE_SOURCE="$(mktemp -d "$ROOT/build/ios-fx-native.XXXXXX")"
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
cp "$ROOT/tools/ios/fx/embedded_process.zig" src/core/shared/embedded_process.zig
"$FX_ZIG" fmt --check src/core/upgrade/auto_upgrade.zig src/core/upgrade/upgrade_runtime.zig
"$FX_ZIG" fmt --check build.zig src/main.zig src/core/shared/io.zig src/core/shared/embedded_process.zig src/core/permissions/direct_command.zig src/core/shell_command/command_effect.zig src/core/cli/cli_ask.zig \
  src/ui/shell_runtime.zig src/ui/resize_runtime.zig src/core/app/app_lifecycle.zig \
  src/core/auth/login_flow.zig src/core/cli/cli_surface.zig src/core/workspace/pathing.zig
if [[ "${1:-}" == embedded-host ]]; then
  "$FX_ZIG" build fx-embedded -Doptimize=ReleaseSmall
  clang -Wall -Wextra -Werror "$ROOT/tools/ios/probe-fx-embedded.c" \
    -o "$ROOT/build/probe-fx-embedded"
  "$ROOT/build/probe-fx-embedded" "$PROBE_SOURCE/zig-out/lib/libfx-embedded.dylib"
  python3 "$ROOT/tools/ios/probe-fx-acp.py" "$PROBE_SOURCE/zig-out/lib/libfx-embedded.dylib"
  exit
fi
FX_SDK=iphoneos
FX_TARGET=aarch64-ios
FX_STEPS=(install)
if [[ "${1:-}" == embedded-ios ]]; then
  FX_STEPS=(fx-embedded)
elif [[ "${1:-}" == embedded-simulator ]]; then
  FX_STEPS=(fx-embedded)
  FX_SDK=iphonesimulator
  FX_TARGET=aarch64-ios-simulator
elif [[ $# != 0 ]]; then
  echo 'Usage: probe-fx-native.sh [embedded-host|embedded-ios|embedded-simulator]' >&2
  exit 2
fi
FX_ZIG_LIB="$PROBE_SOURCE/zig-lib"
python3 "$ROOT/tools/ios/prepare-fx-zig-library.py" "$(dirname "$FX_ZIG")/lib" "$FX_ZIG_LIB"
IOS_SDK="$(xcrun --sdk "$FX_SDK" --show-sdk-path)"
"$FX_ZIG" build "${FX_STEPS[@]}" --zig-lib-dir "$FX_ZIG_LIB" -Dtarget="$FX_TARGET" -Doptimize=ReleaseSmall \
  --sysroot "$IOS_SDK" --search-prefix /usr \
  --prefix "$ROOT/build/ios-fx-native-probe"
