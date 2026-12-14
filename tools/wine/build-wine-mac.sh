#!/bin/sh
# Build berrry.wine's guest as a static library for the Mac app:
#   tools/wine/build-wine-mac.sh [arm64|x86_64] [GL include dir]
# -> build/wine/mac-<arch>[-angle]/libberrry_wine.a. scripts/build-mac.sh
# calls it when BERRRY_WINE=1 and force-loads the result.
#
# Guard pages (wasm2c's default), not explicit bounds checks: a 64-bit Mac
# has the address space, nothing else in the app installs a SIGSEGV handler,
# and bounds checks cost +21-57% (docs/berrry-wine.md, "Re-run 2026-12-13").
#
# The GPU stream executor (gps_gles.c) compiles against the GL include dir
# when one is given (ANGLE's GLES3, which build-mac.sh links); without it
# against <OpenGL/gl3.h>, and the app links -framework OpenGL only to resolve
# the symbols: there is no context on the no-GL worker queue, so the service
# falls back to the CPU executor (gps_soft.c).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARCH="${1:-arm64}"
GLINC="${2:-}"
MIN_MACOS="${BERRRY_MAC_MIN:-14.0}"
DIR="$ROOT/build/wine/mac-$ARCH${GLINC:+-angle}"
mkdir -p "$DIR"
# -fvisibility=hidden: keep the split guest's ~21k global w2c_wa_* symbols
# (docs/wine-split-build.md) out of the app's export trie.
XF="-fvisibility=hidden ${WINE_CFLAGS:-}"
[ -n "$GLINC" ] && XF="$XF -I$GLINC"
OBJS="$(CC="xcrun clang -target $ARCH-apple-macos$MIN_MACOS" \
  WINE_CFLAGS="$XF" WINE_OBJ_DIR="$DIR" "$ROOT/tools/wine/build-wine.sh")"
lib="$DIR/libberrry_wine.a"
# shellcheck disable=SC2086
if [ ! -f "$lib" ] || [ -n "$(find $OBJS -newer "$lib" 2>/dev/null | head -1)" ]; then
  rm -f "$lib"
  xcrun libtool -static -o "$lib" $OBJS 2>/dev/null
fi
echo "$lib"
