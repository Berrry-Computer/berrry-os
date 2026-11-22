#!/bin/bash
# lg2 (libgit2's command-line example, Nicolas Holzschuch's iOS fork, the same
# one a-Shell ships) as lg2.framework; registered as both `lg2` and `git`.
# Optional: without the framework those commands are simply not registered.
#
# Built from pinned source instead of the published binary. The only release
# asset (holzschu/libgit2 ios_1.0, lg2.xcframework.zip, sha256 7d205a77...,
# built 2021 against libgit2 1.1) has no arm64 simulator slice and links
# libssh2.framework and openssl.framework as separate dynamic frameworks.
# This build uses SecureTransport for HTTPS and libssh2 for ssh:// and scp-style
# remotes; libssh2 runs on a static libcrypto from OpenSSL 3.5 LTS (mbedTLS
# would not do Ed25519 keys). Both are fetched as release tarballs, checked
# against pinned SHA-256 sums, built static and linked into lg2 itself.
# Usage: build-lg2-framework.sh [iphonesimulator|iphoneos]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SDK="${1:-iphonesimulator}"
case "$SDK" in
  iphoneos|iphonesimulator) ;;
  *) echo 'Usage: build-lg2-framework.sh [iphoneos|iphonesimulator]' >&2; exit 2 ;;
esac
REV=9287439f4cfea698f17f1b2dee7f86639b33e0d0  # holzschu/libgit2 main, libgit2 1.9.0
SOURCE="$ROOT/build/libgit2-src"
PATCH="$ROOT/tools/ios/patches/lg2-berrry.patch"
IOS_SYSTEM="$ROOT/build/ios-system"
PRODUCTS="$ROOT/build/ios-system-products/Debug-$SDK"
[[ -f "$IOS_SYSTEM/ios_error.h" && -d "$PRODUCTS/ios_system.framework" ]] || {
  echo 'Build ios_system first: tools/ios/build-command-frameworks.sh' >&2; exit 1; }
mkdir -p "$ROOT/build"
if [[ ! -d "$SOURCE/.git" ]]; then
  git clone --filter=blob:none --no-checkout https://github.com/holzschu/libgit2.git "$SOURCE"
  git -C "$SOURCE" checkout --detach "$REV"
fi
if [[ "$(git -C "$SOURCE" rev-parse HEAD)" != "$REV" ]]; then
  echo "libgit2 checkout is not at $REV; leaving it unchanged." >&2
  exit 1
fi
if ! git -C "$SOURCE" apply --reverse --check "$PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply --check "$PATCH"
  git -C "$SOURCE" apply "$PATCH"
fi

# --- OpenSSL (libcrypto only) and libssh2, static, per SDK -------------------
OPENSSL_VERSION=3.5.9
OPENSSL_SHA256=603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a
OPENSSL_URL="https://github.com/openssl/openssl/releases/download/openssl-$OPENSSL_VERSION/openssl-$OPENSSL_VERSION.tar.gz"
LIBSSH2_VERSION=1.11.1
LIBSSH2_SHA256=d9ec76cbe34db98eec3539fe2c899d26b0c837cb3eb466a56b0f109cabf658f7
LIBSSH2_URL="https://libssh2.org/download/libssh2-$LIBSSH2_VERSION.tar.gz"
DEPS="$ROOT/build/ios-lg2-deps"
PREFIX="$DEPS/$SDK"
JOBS="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"
fetch_source() {  # name url sha256 -> $DEPS/src/name
  local name="$1" url="$2" sum="$3" tarball="$DEPS/dl/$1.tar.gz"
  [[ -d "$DEPS/src/$name" ]] && return
  mkdir -p "$DEPS/dl" "$DEPS/src"
  [[ -f "$tarball" ]] || curl -fsSL --retry 3 -o "$tarball.part" "$url"
  [[ -f "$tarball" ]] || mv "$tarball.part" "$tarball"
  if [[ "$(shasum -a 256 "$tarball" | cut -d' ' -f1)" != "$sum" ]]; then
    echo "$tarball: SHA-256 mismatch (want $sum); deleting it." >&2
    rm -f "$tarball"; exit 1
  fi
  rm -rf "$DEPS/src/$name.tmp"; mkdir -p "$DEPS/src/$name.tmp"
  tar -xzf "$tarball" -C "$DEPS/src/$name.tmp" --strip-components 1
  mv "$DEPS/src/$name.tmp" "$DEPS/src/$name"
  rm -f "$tarball"
}
fetch_source "openssl-$OPENSSL_VERSION" "$OPENSSL_URL" "$OPENSSL_SHA256"
fetch_source "libssh2-$LIBSSH2_VERSION" "$LIBSSH2_URL" "$LIBSSH2_SHA256"
if [[ "$SDK" == iphoneos ]]; then
  OPENSSL_TARGET=ios64-xcrun; MIN_FLAG=-mios-version-min=16.0
else
  OPENSSL_TARGET=iossimulator-arm64-xcrun; MIN_FLAG=-mios-simulator-version-min=16.0
fi
if [[ ! -f "$PREFIX/lib/libcrypto.a" || ! -f "$PREFIX/.openssl-$OPENSSL_VERSION" ]]; then
  rm -rf "$DEPS/build-$SDK/openssl"; mkdir -p "$DEPS/build-$SDK/openssl"
  # libcrypto is all libssh2 needs; no apps, tests, engines or loadable modules.
  (cd "$DEPS/build-$SDK/openssl" &&
    perl "$DEPS/src/openssl-$OPENSSL_VERSION/Configure" "$OPENSSL_TARGET" \
      --prefix="$PREFIX" --libdir=lib no-shared no-module no-dso no-engine \
      no-tests no-apps no-docs no-ui-console no-quic "$MIN_FLAG" \
      > "$DEPS/build-$SDK/openssl-configure.log" &&
    make -j"$JOBS" build_libs > "$DEPS/build-$SDK/openssl-build.log" &&
    make install_dev > "$DEPS/build-$SDK/openssl-install.log")
  rm -rf "$DEPS/build-$SDK/openssl"  # ~130 MB of objects; the installed .a is kept
  touch "$PREFIX/.openssl-$OPENSSL_VERSION"
fi
if [[ ! -f "$PREFIX/lib/libssh2.a" || ! -f "$PREFIX/.libssh2-$LIBSSH2_VERSION" ]]; then
  rm -rf "$DEPS/build-$SDK/libssh2"
  cmake -S "$DEPS/src/libssh2-$LIBSSH2_VERSION" -B "$DEPS/build-$SDK/libssh2" -G Ninja \
    -DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_SYSROOT="$SDK" -DCMAKE_OSX_ARCHITECTURES=arm64 \
    -DCMAKE_OSX_DEPLOYMENT_TARGET=16.0 -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$PREFIX" -DCMAKE_FIND_ROOT_PATH="$PREFIX" \
    -DBUILD_SHARED_LIBS=OFF -DBUILD_STATIC_LIBS=ON -DBUILD_EXAMPLES=OFF -DBUILD_TESTING=OFF \
    -DCRYPTO_BACKEND=OpenSSL -DOPENSSL_ROOT_DIR="$PREFIX" -DOPENSSL_USE_STATIC_LIBS=ON \
    -DENABLE_ZLIB_COMPRESSION=OFF -DLIBSSH2_NO_DEPRECATED=OFF \
    > "$DEPS/build-$SDK/libssh2-configure.log"
  cmake --build "$DEPS/build-$SDK/libssh2" --target install > "$DEPS/build-$SDK/libssh2-build.log"
  rm -rf "$DEPS/build-$SDK/libssh2"
  touch "$PREFIX/.libssh2-$LIBSSH2_VERSION"
fi

CMAKE_BUILD="$ROOT/build/ios-lg2-cmake/$SDK"
mkdir -p "$CMAKE_BUILD"
# lg2 is an executable target in libgit2's CMake; link it as a dylib instead
# (its entry points are lg2_main and ssh_keygen_main, the only exports, so the
# static libcrypto/libssh2 can be dead-stripped). Header padding leaves room
# for re-signing.
# The exports go on the lg2 target alone (a deferred target_link_options from
# a project include): in CMAKE_EXE_LINKER_FLAGS they break every configure
# check (no lg2_main in the probe), so a fresh cache picks no HTTPS backend.
# The virtual-path libc shim (tools/ios/vfs) goes in as one object, linked
# into lg2 alone: its hidden stand-ins capture lg2's, libssh2's and
# libcrypto's libc path calls. chdir stays ios_system's (session-aware, maps
# its argument), so the shim is built without one.
VFS_OBJ="$CMAKE_BUILD/berrry_vfs_libc.o"
if [[ "$SDK" == iphoneos ]]; then VFS_TARGET=arm64-apple-ios16.0; else VFS_TARGET=arm64-apple-ios16.0-simulator; fi
xcrun --sdk "$SDK" clang -target "$VFS_TARGET" -std=gnu11 -O2 -g -Wall -Wextra -Werror \
  -DBERRRY_VFS_NO_CHDIR -I "$ROOT/tools/ios/vfs" \
  -c "$ROOT/tools/ios/vfs/berrry_vfs_libc.c" -o "$VFS_OBJ.new"
if cmp -s "$VFS_OBJ.new" "$VFS_OBJ"; then rm -f "$VFS_OBJ.new"; else mv "$VFS_OBJ.new" "$VFS_OBJ"; fi
cat > "$CMAKE_BUILD/lg2-exports.cmake" <<CMAKE
cmake_language(DEFER DIRECTORY \${CMAKE_SOURCE_DIR} CALL target_link_options lg2 PRIVATE
  -Wl,-exported_symbol,_lg2_main -Wl,-exported_symbol,_ssh_keygen_main "$VFS_OBJ")
cmake_language(DEFER DIRECTORY \${CMAKE_SOURCE_DIR} CALL set_property TARGET lg2 APPEND PROPERTY LINK_DEPENDS "$VFS_OBJ")
CMAKE
# pkg-config is pointed at an empty directory so a host libssh2 (Homebrew)
# can't be picked up; FindLibSSH2 then gets the static build's exact paths.
mkdir -p "$DEPS/no-pkgconfig"
PKG_CONFIG_LIBDIR="$DEPS/no-pkgconfig" PKG_CONFIG_PATH= \
cmake -S "$SOURCE" -B "$CMAKE_BUILD" -G Ninja \
  -DCMAKE_SYSTEM_NAME=iOS -DCMAKE_OSX_SYSROOT="$SDK" -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=16.0 -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF -DBUILD_TESTS=OFF -DBUILD_CLI=OFF -DBUILD_EXAMPLES=ON \
  -DUSE_SSH=libssh2 -DLIBSSH2_INCLUDE_DIR="$PREFIX/include" -DLIBSSH2_LIBRARY="$PREFIX/lib/libssh2.a" \
  -DUSE_HTTPS=SecureTransport -DUSE_NTLMCLIENT=OFF -DUSE_GSSAPI=OFF \
  -DREGEX_BACKEND=builtin -DUSE_BUNDLED_ZLIB=OFF \
  -DCMAKE_C_FLAGS="-I$IOS_SYSTEM" \
  -DCMAKE_EXE_LINKER_FLAGS="-dynamiclib -F$PRODUCTS -framework ios_system $PREFIX/lib/libcrypto.a -install_name @rpath/lg2.framework/lg2 -Wl,-headerpad,0x4000 -Wl,-dead_strip" \
  -DCMAKE_PROJECT_INCLUDE="$CMAKE_BUILD/lg2-exports.cmake" \
  > "$ROOT/build/ios-lg2-cmake/$SDK-configure.log"
cmake --build "$CMAKE_BUILD" --target lg2
# CMake wraps iOS executables in an .app bundle; only the Mach-O is used.
DYLIB="$CMAKE_BUILD/examples/lg2.app/lg2"
file "$DYLIB" | grep -q 'shared library' || { echo "$DYLIB is not a dylib" >&2; exit 1; }
EXPORTS="$(nm -gU "$DYLIB")"
for sym in _lg2_main _ssh_keygen_main; do
  grep -qE "[[:space:]]$sym\$" <<<"$EXPORTS" || { echo "lg2 is missing $sym" >&2; exit 1; }
done
grep -q 'GIT_SSH_LIBSSH2 1' "$CMAKE_BUILD/src/util/git2_features.h" || { echo 'lg2 built without libssh2' >&2; exit 1; }
FRAMEWORK="$ROOT/build/ios-lg2-products/Debug-$SDK/lg2.framework"
rm -rf "$FRAMEWORK"; mkdir -p "$FRAMEWORK"
cp "$DYLIB" "$FRAMEWORK/lg2"
cp "$SOURCE/COPYING" "$FRAMEWORK/LICENSE.txt"
cp "$DEPS/src/openssl-$OPENSSL_VERSION/LICENSE.txt" "$FRAMEWORK/LICENSE-OpenSSL.txt"
cp "$DEPS/src/libssh2-$LIBSSH2_VERSION/COPYING" "$FRAMEWORK/LICENSE-libssh2.txt"
cat > "$FRAMEWORK/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.berrry.lg2</string>
<key>CFBundleExecutable</key><string>lg2</string>
<key>CFBundleName</key><string>lg2</string>
<key>CFBundlePackageType</key><string>FMWK</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.9.0</string>
<key>MinimumOSVersion</key><string>16.0</string>
</dict></plist>
PLIST
ls -l "$FRAMEWORK/lg2"
