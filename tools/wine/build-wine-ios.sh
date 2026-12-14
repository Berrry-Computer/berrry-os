#!/bin/sh
# Build berrry.wine's guest as a static library for the iOS app:
#   tools/wine/build-wine-ios.sh iphoneos|iphonesimulator
# -> build/wine/ios-<sdk>/libberrry_wine.a (arm64). scripts/build-ios.sh
# calls it when BERRRY_WINE=1 and force-loads the result (project.yml
# BERRRY_WINE_LDFLAGS). Prebuilt rather than an Xcode source: wa.c is ~30 MB
# of C and would recompile with every clean app build.
#
# Explicit bounds checks, not guard pages: iOS caps an app's virtual address
# space well below the 8 GB guard reservation (without the extended-virtual-
# addressing entitlement), and the guard-page mode installs a process-wide
# SIGSEGV handler. docs/berrry-wine.md has the measured cost (~5-8%).
# -fvisibility=hidden: the split guest (docs/wine-split-build.md) has ~21k
# global w2c_wa_* symbols; -force_load resolves them, the app exports none.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
SDK="${1:-iphoneos}"
case "$SDK" in
  iphoneos) TRIPLE="arm64-apple-ios16.0" ;;
  iphonesimulator) TRIPLE="arm64-apple-ios16.0-simulator" ;;
  *) echo "usage: $0 iphoneos|iphonesimulator" >&2; exit 2 ;;
esac
SYSROOT="$(xcrun --sdk "$SDK" --show-sdk-path)"
DIR="$ROOT/build/wine/ios-$SDK"
mkdir -p "$DIR"
OBJS="$(CC="xcrun --sdk $SDK clang -target $TRIPLE -isysroot $SYSROOT" \
  WINE_CFLAGS="-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1 -fvisibility=hidden ${WINE_CFLAGS:-}" \
  WINE_OBJ_DIR="$DIR" "$ROOT/tools/wine/build-wine.sh")"
rm -f "$DIR/libberrry_wine.a"
# shellcheck disable=SC2086
xcrun --sdk "$SDK" libtool -static -o "$DIR/libberrry_wine.a" $OBJS
echo "$DIR/libberrry_wine.a"
