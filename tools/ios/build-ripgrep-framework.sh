#!/bin/bash
# Native ripgrep as RipgrepEmbedded.framework for the iOS app: `rg` runs as an
# in-process ios_system command (hosts/ios/CommandRipgrep.m), so Claude Code's
# Grep/Glob tools, Codex and the terminal get a native rg instead of the wasm3
# one (about 20x slower). ripgrep's `rg` bin is linked as a dylib together with
# tools/ios/ripgrep-embedded.c, which maps fds 0-2/isatty/getenv/cwd to the
# job, and tools/ios/vfs/berrry_vfs_libc.c (virtual paths in and out); tools/ios/patches/ripgrep-ios-embedded.patch turns process exit into
# the end of a run. Optional: without the framework, `rg` is the wasm build.
# Usage: build-ripgrep-framework.sh [iphonesimulator|iphoneos]
# Env: RG_TOOLCHAIN (default 1.95.0), RG_KEEP_TARGET=1 keeps build/rg-target.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
bash "$ROOT/tools/ios/fetch-ripgrep.sh"
SDK="${1:-iphonesimulator}"
case "$SDK" in
  iphonesimulator) TARGET=aarch64-apple-ios-sim; CLANG_TARGET=arm64-apple-ios16.0-simulator ;;
  iphoneos) TARGET=aarch64-apple-ios; CLANG_TARGET=arm64-apple-ios16.0 ;;
  *) echo 'Expected iphonesimulator or iphoneos' >&2; exit 2 ;;
esac
TOOLCHAIN="${RG_TOOLCHAIN:-1.95.0}"
rustup +"$TOOLCHAIN" target add "$TARGET" >/dev/null
SOURCE="$ROOT/build/ripgrep-src"
TARGET_DIR="$ROOT/build/rg-target"
SHIM="$TARGET_DIR/$TARGET/ripgrep-embedded.o"
VFS="$ROOT/tools/ios/vfs"
VFS_SHIM="$TARGET_DIR/$TARGET/berrry-vfs-libc.o"
FRAMEWORK="$ROOT/build/ios-rg-products/Debug-$SDK/RipgrepEmbedded.framework"
# The intermediates are deleted after each build (below), so a rebuild is a
# full ~6 minute release compile. Skip it when nothing that goes into the
# framework changed: this script, the fetch/patch, the shim and the toolchain.
INPUTS="$( { echo "$SDK $TOOLCHAIN"; cat "$0" "$ROOT/tools/ios/fetch-ripgrep.sh" \
  "$ROOT/tools/ios/patches/ripgrep-ios-embedded.patch" "$ROOT/tools/ios/ripgrep-embedded.c" \
  "$VFS/berrry_vfs_libc.c" "$VFS/berrry_vfs_libc.h" "$VFS/berrry_vfs.c" "$VFS/berrry_vfs.h"; \
  git -C "$SOURCE" rev-parse HEAD; git -C "$SOURCE" diff HEAD; } | shasum -a 256)"
STAMP="$(dirname "$FRAMEWORK")/.berrry-inputs"
if [[ -f "$FRAMEWORK/RipgrepEmbedded" && "$(cat "$STAMP" 2>/dev/null)" == "$INPUTS" ]]; then
  echo "RipgrepEmbedded is up to date"
  exit 0
fi
rm -f "$STAMP"
export IPHONEOS_DEPLOYMENT_TARGET=16.0
mkdir -p "$(dirname "$SHIM")"
xcrun --sdk "$SDK" clang -target "$CLANG_TARGET" -O2 -fvisibility=hidden -Wall -Werror \
  -I "$VFS" -c "$ROOT/tools/ios/ripgrep-embedded.c" -o "$SHIM"
# The vfs shim (it #includes the mapping core, berrry_vfs.c). ripgrep-embedded.c
# owns open/openat/opendir/fcntl and maps them itself.
xcrun --sdk "$SDK" clang -target "$CLANG_TARGET" -O2 -fvisibility=hidden -Wall -Werror -I "$VFS" \
  -DBERRRY_VFS_NO_OPEN -DBERRRY_VFS_NO_OPENAT -DBERRRY_VFS_NO_OPENDIR -DBERRRY_VFS_NO_FCNTL \
  -c "$VFS/berrry_vfs_libc.c" -o "$VFS_SHIM"
# Cargo does not track the shim object passed as a link arg: make it relink.
touch "$SOURCE/crates/core/main.rs"
(
  cd "$SOURCE"
  # Release, no debug info (ripgrep's own release profile keeps line tables).
  # The bin is linked as a Mach-O dylib with the shim; `main` is never called.
  CARGO_PROFILE_RELEASE_DEBUG=0 CARGO_PROFILE_RELEASE_STRIP=none \
  CARGO_TARGET_DIR="$TARGET_DIR" cargo +"$TOOLCHAIN" rustc --locked --bin rg \
    --target "$TARGET" --release -- \
    -C link-arg=-dynamiclib -C link-arg=-Wl,-headerpad,0x4000 -C "link-arg=$SHIM" -C "link-arg=$VFS_SHIM" \
    -C link-arg=-Wl,-exported_symbol,_berrry_rg_run -C link-arg=-Wl,-exported_symbol,_berrry_rg_busy
)
DYLIB="$TARGET_DIR/$TARGET/release/rg"
file "$DYLIB" | grep -q 'shared library' || { echo "$DYLIB is not a dylib" >&2; exit 1; }
# The shim's libc stand-ins must be bound inside the dylib, not imported.
for symbol in write read isatty getenv fcntl pthread_create open openat opendir stat lstat getcwd realpath\$DARWIN_EXTSN; do
  if nm -u "$DYLIB" | grep -Fqx "_$symbol"; then
    echo "rg still imports $symbol: the shim did not take over" >&2; exit 1
  fi
done
rm -rf "${FRAMEWORK:?}"
mkdir -p "$FRAMEWORK"
cp "$DYLIB" "$FRAMEWORK/RipgrepEmbedded"
install_name_tool -id @rpath/RipgrepEmbedded.framework/RipgrepEmbedded "$FRAMEWORK/RipgrepEmbedded"
# Only the two entry points are exported (above); drop local symbols too.
strip -x "$FRAMEWORK/RipgrepEmbedded"
for symbol in berrry_rg_run berrry_rg_busy; do
  nm -gU "$FRAMEWORK/RipgrepEmbedded" | grep -E "[[:space:]]_${symbol}$" >/dev/null \
    || { echo "RipgrepEmbedded is missing $symbol" >&2; exit 1; }
done
cp "$SOURCE/LICENSE-MIT" "$FRAMEWORK/LICENSE-MIT.txt"
cp "$SOURCE/UNLICENSE" "$FRAMEWORK/UNLICENSE.txt"
cp "$SOURCE/COPYING" "$FRAMEWORK/COPYING.txt"
VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' "$SOURCE/Cargo.toml" | head -1)"
cat > "$FRAMEWORK/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.berrry.ripgrep-embedded</string>
<key>CFBundleExecutable</key><string>RipgrepEmbedded</string>
<key>CFBundleName</key><string>RipgrepEmbedded</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>${VERSION:-0.0.0}</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
# Intermediates are about 1 GB per SDK; a rebuild without them takes ~6 minutes.
[[ "${RG_KEEP_TARGET:-0}" == 1 ]] || rm -rf "${TARGET_DIR:?}/$TARGET/release/build" "${TARGET_DIR:?}/$TARGET/release/deps" "${TARGET_DIR:?}/$TARGET/release/incremental"
ls -l "$FRAMEWORK/RipgrepEmbedded"
printf '%s\n' "$INPUTS" > "$STAMP"
