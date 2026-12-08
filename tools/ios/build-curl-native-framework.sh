#!/bin/bash
# BENCHMARK ONLY: native curl for iOS, to compare against the bundled WASIX
# curl (docs/ios-berrry-os.md, "Speed"). Not part of the default app build:
# nothing links or embeds it unless tools/ios/embed-curl-native.sh is run on a
# built app.
#
# Builds ios_system's curl_ios (Apple's curl 8.1.2 fork, Secure Transport TLS,
# libssh2 for scp/sftp) as a dynamic curl_ios.framework exporting curl_main,
# the way a-Shell ships it. Its Xcode project lists files the 8.1.2 tree no
# longer has, so this compiles the Makefile.inc file lists directly.
# Dependencies: holzschu's prebuilt libssh2 1.11.0 and OpenSSL 1.1.1w dynamic
# xcframeworks (the URLs and SwiftPM sha256 checksums from
# build/ios-system/xcfs/Package.swift), downloaded into build/curl-native-deps.
#
#   bash tools/ios/build-curl-native-framework.sh      # iphoneos only
# Output: build/curl-native-products/{curl_ios,openssl,libssh2}.framework
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SOURCE="$ROOT/build/ios-system"
[[ -d "$SOURCE/curl/curl/lib" ]] || bash "$ROOT/tools/ios/build-command-frameworks.sh" iphoneos
DEPS="$ROOT/build/curl-native-deps"
OUT="$ROOT/build/curl-native-products"
OBJ="$DEPS/obj"
mkdir -p "$DEPS/downloads" "$OUT" "$OBJ"

fetch() {  # name url sha256
  local zip="$DEPS/downloads/$1.xcframework.zip"
  if [[ ! -f "$zip" ]] || ! echo "$3  $zip" | shasum -a 256 -c - >/dev/null 2>&1; then
    curl -fsSL "$2" -o "$zip.tmp" && mv "$zip.tmp" "$zip"
  fi
  echo "$3  $zip" | shasum -a 256 -c - >/dev/null || { echo "$1: sha256 mismatch" >&2; exit 1; }
  rm -rf "${DEPS:?}/x/$1.xcframework"
  mkdir -p "$DEPS/x" && unzip -q -o "$zip" -d "$DEPS/x"
}
fetch libssh2 https://github.com/holzschu/libssh2-apple/releases/download/v1.11.0/libssh2-dynamic.xcframework.zip \
  cacfe1789b197b727119f7e32f561eaf9acc27bf38cd19975b74fce107f868a6
fetch openssl https://github.com/holzschu/openssl-apple/releases/download/v1.1.1w/openssl-dynamic.xcframework.zip \
  329e8317cf9bee8e138da5d032330a7a1bd2473cf44c9c083cb2f0636abb8b80
rm -rf "${OUT:?}/libssh2.framework" "${OUT:?}/openssl.framework"
cp -R "$DEPS/x/libssh2.xcframework/ios-arm64_arm64e/libssh2.framework" "$OUT/"
cp -R "$DEPS/x/openssl.xcframework/ios-arm64/openssl.framework" "$OUT/"

ios_system_fw="$ROOT/build/ios-system-products/Debug-iphoneos"
[[ -f "$ios_system_fw/ios_system.framework/ios_system" ]] || bash "$ROOT/tools/ios/build-command-frameworks.sh" iphoneos

CURL="$SOURCE/curl/curl"
list() {  # Makefile.inc VARIABLE -> its .c files
  awk -v var="$2" '$1 == var && $2 == "=" {on = 1; next} on {for (i = 1; i <= NF; i++) if ($i ~ /\.c$/) print $i; if ($NF != "\\") on = 0}' "$1"
}
CC=(xcrun --sdk iphoneos clang -target arm64-apple-ios16.0 -O2 -g0 -fvisibility=hidden -w
    -include TargetConditionals.h -DHAVE_CONFIG_H '-DOS="arm64-apple-ios"'
    -I "$SOURCE/curl/config_iphone" -I "$CURL/include" -I "$CURL/lib" -I "$SOURCE"
    -I "$OUT/libssh2.framework/Headers" -F "$OUT")
objects=()
compile() {  # source object [flags...]
  local src=$1 obj=$2; shift 2
  if [[ ! -f "$obj" || "$src" -nt "$obj" ]]; then "${CC[@]}" "$@" -c "$src" -o "$obj"; fi
  objects+=("$obj")
}
for var in LIB_CFILES LIB_VAUTH_CFILES LIB_VTLS_CFILES LIB_VQUIC_CFILES LIB_VSSH_CFILES; do
  for f in $(list "$CURL/lib/Makefile.inc" "$var"); do
    compile "$CURL/lib/$f" "$OBJ/lib_${f//\//_}.o" -DBUILDING_LIBCURL -DCURL_HIDDEN_SYMBOLS
  done
done
# The tool's curlx_dyn_* copy of dynbuf.c; libcurl's other curlx_* already
# live in the lib objects above.
compile "$CURL/lib/dynbuf.c" "$OBJ/curlx_dynbuf.o"
for f in $(list "$CURL/src/Makefile.inc" CURL_CFILES); do
  # tool_operate.c imports Foundation (iOS file sharing); the tool is ObjC.
  compile "$CURL/src/$f" "$OBJ/src_$f.o" -I "$CURL/src" -x objective-c -fobjc-arc -fvisibility=default
done
FW="$OUT/curl_ios.framework"
mkdir -p "$FW"
# The virtual-path libc shim, as in the other command frameworks: jobs hand
# commands virtual paths (/Documents, CURL_CA_BUNDLE=/opt/berrry/app/...).
VFS_OBJ="$ROOT/build/ios-system-products/berrry-vfs-iphoneos/berrry_vfs_libc.o"
[[ -f "$VFS_OBJ" ]] || bash "$ROOT/tools/ios/build-command-frameworks.sh" iphoneos
xcrun --sdk iphoneos clang -target arm64-apple-ios16.0 -dynamiclib "${objects[@]}" "$VFS_OBJ" -o "$FW/curl_ios" \
  -install_name @rpath/curl_ios.framework/curl_ios -Wl,-exported_symbol,_curl_main \
  -F "$OUT" -F "$ios_system_fw" -framework ios_system -framework libssh2 -framework openssl \
  -framework Foundation -framework Security -framework CoreFoundation -framework SystemConfiguration -lz
cat > "$FW/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>curl_ios</string>
<key>CFBundleIdentifier</key><string>com.berrry.os.curl-ios-bench</string>
<key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
<key>CFBundleName</key><string>curl_ios</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleShortVersionString</key><string>8.1.2</string>
<key>CFBundleVersion</key><string>1</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
nm -gU "$FW/curl_ios" | grep -q ' _curl_main$' || { echo "curl_ios.framework does not export curl_main" >&2; exit 1; }
ls -l "$FW/curl_ios"
