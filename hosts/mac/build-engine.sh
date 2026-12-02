#!/bin/bash
# The shared engine (engine/*.c + engine/layers + QuickJS + HarfBuzz) as one
# macOS static library, for every Mac-side build of hosts/ios/Runtime.m: the Mac
# host (scripts/build-mac.sh), tools/ios/app-sweep.sh and tools/ios/test-http.mjs.
# Incremental: an object is rebuilt when its source or any engine header is
# newer. Prints the archive's path on stdout (everything else goes to stderr).
#
#   hosts/mac/build-engine.sh [arch]      arch: arm64 (default) | x86_64
#
# The source list is a glob, not a copy: a new engine/*.c is picked up here
# as it is by the iOS project (hosts/ios/project.yml). hosts/ (other
# hosts), engine/wine/ (BERRRY_WINE only), tests and vendor sources other than
# the HarfBuzz unit stay out; engine/layers/gles/ is the app-GL executor,
# which needs GLES (M5, ANGLE).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ARCH="${1:-arm64}"
MIN_MACOS="${BERRRY_MAC_MIN:-14.0}"
QJS_VERSION=2026-06-04
QJS="$ROOT/hosts/kindle/artifacts/quickjs-$QJS_VERSION"
OUT="$ROOT/build/mac/engine-$ARCH"
LIB="$OUT/libberrry_engine.a"

if [[ ! -f "$QJS/quickjs.c" ]]; then
  echo "QuickJS missing: fetching it (hosts/kindle/build-berrry-js-runner.sh host)" >&2
  bash "$ROOT/hosts/kindle/build-berrry-js-runner.sh" host >&2
fi
sh "$ROOT/hosts/kindle/patch-quickjs.sh" "$QJS" >&2
mkdir -p "$OUT"

TARGET=(-target "$ARCH-apple-macos$MIN_MACOS")
# QuickJS on the quote-only path: its VERSION file would shadow libc++'s
# <version> in the C++ unit on a case-insensitive disk (hosts/ios/project.yml).
CFLAGS=("${TARGET[@]}" -O2 -g -fwrapv -D_GNU_SOURCE "-DCONFIG_VERSION=\"$QJS_VERSION\""
  -iquote "$QJS" -I"$ROOT/engine" -I"$ROOT/engine/layers" -I"$ROOT/hosts/android/jni"
  -I"$ROOT/engine/vendor/harfbuzz/src" -w)
HBFLAGS=("${TARGET[@]}" -O2 -g -std=c++11 -w -fno-exceptions -fno-rtti -fno-threadsafe-statics
  -DHAVE_CONFIG_OVERRIDE_H -I"$ROOT/engine/vendor/harfbuzz" -I"$ROOT/engine/vendor/harfbuzz/src")

sources=("$ROOT"/engine/*.c
  "$ROOT"/engine/layers/{layer_model,layer_cpu,layer_gpu_none,layer_scene}.c
  "$QJS"/{quickjs,libregexp,libunicode,cutils,dtoa}.c)
# Newest header any engine unit can include: a change rebuilds everything.
newest_header=$(ls -t "$ROOT"/engine/*.h "$ROOT"/engine/layers/*.h "$ROOT"/hosts/android/jni/*.h \
  "$QJS"/*.h 2>/dev/null | head -1)

stale=()
objects=()
for src in "${sources[@]}"; do
  rel=${src#"$ROOT"/}
  obj="$OUT/obj/${rel//\//_}.o"
  objects+=("$obj")
  if [[ ! -f "$obj" || "$src" -nt "$obj" || "$newest_header" -nt "$obj" ]]; then stale+=("$src"); fi
done
hb_src="$ROOT/engine/vendor/harfbuzz/src/harfbuzz.cc"
hb_obj="$OUT/obj/harfbuzz.o"
objects+=("$hb_obj")
mkdir -p "$OUT/obj"
if [[ ! -f "$hb_obj" || -n "$(find "$ROOT/engine/vendor/harfbuzz" -newer "$hb_obj" -type f | head -1)" ]]; then
  echo "engine: harfbuzz ($ARCH)" >&2
  xcrun clang++ "${HBFLAGS[@]}" -c "$hb_src" -o "$hb_obj.tmp" >&2 && mv "$hb_obj.tmp" "$hb_obj"
fi
if (( ${#stale[@]} )); then
  echo "engine: compiling ${#stale[@]} unit(s) ($ARCH)" >&2
  export ROOT OUT
  printf '%s\0' "${stale[@]}" | xargs -0 -n1 -P"$(sysctl -n hw.ncpu)" bash -c '
    src=${*: -1}; set -- "${@:1:$#-1}"; rel=${src#"$ROOT"/}; obj="$OUT/obj/${rel//\//_}.o"
    xcrun clang "$@" -c "$src" -o "$obj.tmp" && mv "$obj.tmp" "$obj"' _ "${CFLAGS[@]}" >&2
fi
# Objects for engine files that were deleted would linger in the archive.
if [[ ! -f "$LIB" || ${#stale[@]} -gt 0 || "$hb_obj" -nt "$LIB" ]]; then
  rm -f "${LIB:?}"
  xcrun libtool -static -o "$LIB" "${objects[@]}" 2>/dev/null
fi
echo "$LIB"
