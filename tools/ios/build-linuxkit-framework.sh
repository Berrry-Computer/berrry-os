#!/bin/bash
# GPL flavor only (BERRRY_LINUXKIT=1; docs/ios-berrry-os.md, "Linux guest (GPL
# flavor)"): ios-linuxkit's userspace kernel, ARM64 interpreter and fakefs
# (fetched by fetch-linuxkit.sh, patched from tools/ios/patches/linuxkit/) plus
# the Berrry glue (tools/ios/patches/linuxkit/berrry_linuxkit.c) as
# LinuxkitEmbedded.framework. hosts/ios/CommandLinux.m dlopens it for `linux`
# and `agy`. The interpreter only: no JIT, no runtime code generation.
# Usage: build-linuxkit-framework.sh [iphonesimulator|iphoneos]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
bash "$ROOT/tools/ios/fetch-linuxkit.sh"
SDK="${1:-iphonesimulator}"
case "$SDK" in
  iphonesimulator) CLANG_TARGET=arm64-apple-ios16.0-simulator ;;
  iphoneos) CLANG_TARGET=arm64-apple-ios16.0 ;;
  *) echo 'Expected iphonesimulator or iphoneos' >&2; exit 2 ;;
esac
SOURCE="$ROOT/build/linuxkit-src"
PATCHES="$ROOT/tools/ios/patches/linuxkit"
WORK="$ROOT/build/linuxkit-work/$SDK"
FRAMEWORK="$ROOT/build/ios-linuxkit-products/Debug-$SDK/LinuxkitEmbedded.framework"
INPUTS="$( { echo "$SDK"; cat "$0" "$PATCHES"/*; cat "$SOURCE/.berrry-stamp"; } | shasum -a 256)"
STAMP="$(dirname "$FRAMEWORK")/.berrry-inputs"
if [[ -f "$FRAMEWORK/LinuxkitEmbedded" && "$(cat "$STAMP" 2>/dev/null)" == "$INPUTS" ]]; then
  echo "LinuxkitEmbedded is up to date"
  exit 0
fi
rm -f "$STAMP"
SDK_PATH="$(xcrun --sdk "$SDK" --show-sdk-path)"
CLANG="$(xcrun --sdk "$SDK" -f clang)"
mkdir -p "$WORK"
cat > "$WORK/cross.txt" <<EOF
[binaries]
c = ['$CLANG', '-isysroot', '$SDK_PATH', '-target', '$CLANG_TARGET']
ar = '$(xcrun --sdk "$SDK" -f ar)'
[host_machine]
system = 'darwin'
cpu_family = 'aarch64'
cpu = 'aarch64'
endian = 'little'
[properties]
needs_exe_wrapper = true
EOF
# Same Meson options as the upstream iOS app target (app/xcode-meson.sh),
# release-optimized like the Mac CLI the timings were taken with.
rm -rf "${WORK:?}/out"
meson setup "$WORK/out" "$SOURCE" --cross-file "$WORK/cross.txt" -Dguest_arch=arm64 \
  -Djit=false -Djit_emit=false -Dcli_aot= -Dbuildtype=release -Dlog_handler=nslog >/dev/null
ninja -C "$WORK/out" libish.a libish_emu.a libfakefs.a >/dev/null
"$CLANG" -isysroot "$SDK_PATH" -target "$CLANG_TARGET" -O2 -Wall -fvisibility=hidden \
  -I "$SOURCE" -I "$WORK/out" -DGUEST_ARM64=1 -D_XOPEN_SOURCE=700 -D_DARWIN_C_SOURCE \
  -c "$PATCHES/berrry_linuxkit.c" -o "$WORK/berrry_linuxkit.o"
DYLIB="$WORK/LinuxkitEmbedded"
"$CLANG" -isysroot "$SDK_PATH" -target "$CLANG_TARGET" -dynamiclib -o "$DYLIB" \
  "$WORK/berrry_linuxkit.o" "$WORK/out/libish.a" "$WORK/out/libish_emu.a" "$WORK/out/libfakefs.a" \
  -lsqlite3 -framework CoreFoundation -framework Foundation \
  -install_name @rpath/LinuxkitEmbedded.framework/LinuxkitEmbedded -Wl,-headerpad,0x4000 \
  -Wl,-exported_symbol,_berrry_linuxkit_run
rm -rf "${FRAMEWORK:?}"
mkdir -p "$FRAMEWORK"
cp "$DYLIB" "$FRAMEWORK/LinuxkitEmbedded"
strip -x "$FRAMEWORK/LinuxkitEmbedded"
nm -gU "$FRAMEWORK/LinuxkitEmbedded" | grep -E "[[:space:]]_berrry_linuxkit_run$" >/dev/null \
  || { echo "LinuxkitEmbedded is missing berrry_linuxkit_run" >&2; exit 1; }
# The licenses travel with the binary (GPLv3, parts GPLv2, LICENSE.IOS).
cp "$SOURCE/LICENSE.md" "$FRAMEWORK/LICENSE.md"
cp "$SOURCE/LICENSE.IOS" "$FRAMEWORK/LICENSE.IOS"
cp "$PATCHES/LICENSE.md" "$FRAMEWORK/BERRRY-PATCHES.md"
REV="$(git -C "$SOURCE" rev-parse HEAD)"
cat > "$FRAMEWORK/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.berrry.linuxkit-embedded</string>
<key>CFBundleExecutable</key><string>LinuxkitEmbedded</string>
<key>CFBundleName</key><string>LinuxkitEmbedded</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>2.6.1</string>
<key>BerrryLinuxkitRevision</key><string>$REV</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
ls -l "$FRAMEWORK/LinuxkitEmbedded"
printf '%s\n' "$INPUTS" > "$STAMP"
