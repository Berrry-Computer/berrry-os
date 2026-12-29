#!/bin/bash
# Embedded OpenAI Codex CLI (codex-rs) as CodexEmbedded.framework for the iOS
# app. The codex `cli` bin is linked as a dylib; its iOS-only
# module (cli/src/ios_embedded.rs, added by the patch) exports the C ABI used
# by hosts/ios/CommandCodex.m. Optional: the app works without the framework.
# Usage: build-codex-framework.sh [iphonesimulator|iphoneos]
# Env: CODEX_PROFILE (default dev-small: codex's own no-debug-info, stripped
# profile; plain dev keeps line tables and needs ~25 GB of target dir per SDK),
# CODEX_TOOLCHAIN (default: the channel in codex-rs/rust-toolchain.toml).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
bash "$ROOT/tools/ios/fetch-codex.sh"
SDK="${1:-iphonesimulator}"
case "$SDK" in
  iphonesimulator) TARGET=aarch64-apple-ios-sim ;;
  iphoneos) TARGET=aarch64-apple-ios ;;
  *) echo 'Expected iphonesimulator or iphoneos' >&2; exit 2 ;;
esac
PROFILE="${CODEX_PROFILE:-dev-small}"
# Codex pins its toolchain in codex-rs/rust-toolchain.toml (1.99.1 for 0.180;
# 0.180 uses VecDeque APIs that 1.95 lacks).
TOOLCHAIN="${CODEX_TOOLCHAIN:-$(sed -n 's/^channel = "\(.*\)"/\1/p' "$ROOT/build/codex-src/codex-rs/rust-toolchain.toml")}"
rustup +"$TOOLCHAIN" target add "$TARGET" >/dev/null
OUT_PROFILE="$PROFILE"; [[ "$PROFILE" == dev ]] && OUT_PROFILE=debug
TARGET_DIR="$ROOT/build/codex-target"
export IPHONEOS_DEPLOYMENT_TARGET=16.0
# cli/build.rs compiles the virtual-path libc shim into Codex's image.
export BERRRY_VFS_DIR="$ROOT/tools/ios/vfs"
# Export only the C ABI CommandCodex.m calls; every Rust symbol becomes local
# and `strip -x` below removes it (about 230 MB on a dev-small build).
EXPORTS="$TARGET_DIR/codex-exports.txt"
mkdir -p "$TARGET_DIR"
printf '_%s\n' berrry_codex_run_instance berrry_codex_current_context \
  berrry_codex_set_process_api berrry_codex_exec_probe > "$EXPORTS"
(
  cd "$ROOT/build/codex-src/codex-rs"
  # rustc refuses `bin` mixed with `cdylib`, and main.rs's `crate::` paths
  # assume it is the crate root, so link the bin itself as a Mach-O dylib.
  # Its #[no_mangle] entry points stay exported; `main` is never called.
  CARGO_TARGET_DIR="$TARGET_DIR" cargo +"$TOOLCHAIN" rustc -p codex-cli --bin codex \
    --target "$TARGET" --profile "$PROFILE" -- \
    -C link-arg=-dynamiclib -C link-arg=-Wl,-headerpad,0x4000 \
    -C link-arg=-Wl,-exported_symbols_list,"$EXPORTS" \
    -C strip=debuginfo  # dev-small's strip=symbols would drop the exports too
)
DYLIB="$TARGET_DIR/$TARGET/$OUT_PROFILE/codex"
file "$DYLIB" | grep -q 'shared library' || { echo "$DYLIB is not a dylib" >&2; exit 1; }
FRAMEWORK="$ROOT/build/ios-codex-products/Debug-$SDK/CodexEmbedded.framework"
mkdir -p "$FRAMEWORK"
# Replace a framework file only when its bytes change: a new mtime makes Xcode
# copy and re-sign the ~800 MB framework into the app on every build.
update() { if cmp -s "$1" "$2"; then rm "$1"; else mv "$1" "$2"; fi; }
xcrun strip -x "$DYLIB" -o "$FRAMEWORK/.CodexEmbedded"
install_name_tool -id @rpath/CodexEmbedded.framework/CodexEmbedded "$FRAMEWORK/.CodexEmbedded"
update "$FRAMEWORK/.CodexEmbedded" "$FRAMEWORK/CodexEmbedded"
for symbol in berrry_codex_run_instance berrry_codex_current_context berrry_codex_set_process_api berrry_codex_exec_probe; do
  nm -gU "$FRAMEWORK/CodexEmbedded" | grep -E "[[:space:]]_${symbol}$" >/dev/null \
    || { echo "CodexEmbedded is missing $symbol" >&2; exit 1; }
done
cp "$ROOT/build/codex-src/LICENSE" "$FRAMEWORK/.LICENSE.txt" && update "$FRAMEWORK/.LICENSE.txt" "$FRAMEWORK/LICENSE.txt"
if [[ -f "$ROOT/build/codex-src/NOTICE" ]]; then
  cp "$ROOT/build/codex-src/NOTICE" "$FRAMEWORK/.NOTICE.txt" && update "$FRAMEWORK/.NOTICE.txt" "$FRAMEWORK/NOTICE.txt"
fi
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' "$ROOT/build/codex-src/codex-rs/Cargo.toml" | head -1)"
cat > "$FRAMEWORK/.Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.berrry.codex-embedded</string>
<key>CFBundleExecutable</key><string>CodexEmbedded</string>
<key>CFBundleName</key><string>CodexEmbedded</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>${VERSION:-0.0.0}</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
update "$FRAMEWORK/.Info.plist" "$FRAMEWORK/Info.plist"
ls -l "$FRAMEWORK/CodexEmbedded"
