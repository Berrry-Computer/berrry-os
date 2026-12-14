#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="${ARTIFACT_DIR:-$ROOT/hosts/kindle/artifacts}"
QJS_VERSION="2026-06-04"
QJS_TARBALL="$ARTIFACT_DIR/quickjs-$QJS_VERSION.tar.xz"
QJS_DIR="$ARTIFACT_DIR/quickjs-$QJS_VERSION"
QJS_URL="https://bellard.org/quickjs/quickjs-$QJS_VERSION.tar.xz"
# The widget engine (engine/*.c) plus the Kindle host; see docs/architecture.md.
ENGINE_DIR="$ROOT/engine"
SRC="
$ROOT/hosts/kindle/kindle.c
$ROOT/hosts/pty_posix.c
$ENGINE_DIR/util.c
$ENGINE_DIR/modules.c
$ENGINE_DIR/raster.c
$ENGINE_DIR/shape.c
$ENGINE_DIR/bidi.c
$ENGINE_DIR/canvas.c
$ENGINE_DIR/canvas_ext.c
$ENGINE_DIR/terminal.c
$ENGINE_DIR/input.c
$ENGINE_DIR/env.c
$ENGINE_DIR/fs.c
$ENGINE_DIR/widgets.c
$ENGINE_DIR/state.c
$ENGINE_DIR/runtime.c
$ENGINE_DIR/bridge_net.c
$ENGINE_DIR/bcp.c
$ENGINE_DIR/boot.c
$ENGINE_DIR/services.c
$ENGINE_DIR/trace.c
$ENGINE_DIR/layers_env.c
$ENGINE_DIR/layers/layer_model.c
$ENGINE_DIR/layers/layer_cpu.c
$ENGINE_DIR/layers/layer_gpu_none.c
$ENGINE_DIR/layers/layer_scene.c
"
RUNNER_SRC="$ROOT/hosts/kindle/berrry-js-run.sh"
USB_RUNNER_OUT="$ARTIFACT_DIR/berrry-js-run.sh"
OUT="$ARTIFACT_DIR/berrry-js-runner"
HOST_OUT="$ARTIFACT_DIR/berrry-js-runner-host"
STDLIB_SRC="$ROOT/os/lib/_stdlib.js"
# The input kernel is loaded from next to the stdlib (engine/input.c kernel_load).
RUNTIME_SRC="$ROOT/os/lib/_runtime.js"
ANDROID_SRC="$ROOT/os/lib/_android.js"
STOPWATCH_SRC="$ROOT/os/apps/time/stopwatch@full/index.js"
CLOCK_APP_SRC="$ROOT/os/apps/time/clock@full/index.js"
CLOCK_SRC="$ROOT/os/widgets/display/clock@small__format~str/index.js"
DATE_SRC="$ROOT/os/widgets/display/date@small__format~str/index.js"

mkdir -p "$ARTIFACT_DIR"

if [ ! -f "$QJS_TARBALL" ]; then
  curl -L "$QJS_URL" -o "$QJS_TARBALL"
fi

if [ ! -d "$QJS_DIR" ]; then
  tar -xf "$QJS_TARBALL" -C "$ARTIFACT_DIR"
fi
sh "$ROOT/hosts/kindle/patch-quickjs.sh" "$QJS_DIR"

QJS_SRCS="
$QJS_DIR/quickjs.c
$QJS_DIR/libregexp.c
$QJS_DIR/libunicode.c
$QJS_DIR/cutils.c
$QJS_DIR/dtoa.c
"

# Text shaping (engine/shape.c): HarfBuzz (C++, one amalgamated unit),
# vendored under engine/vendor/ (NOTICE.md). It is compiled once per target
# into $ARTIFACT_DIR/obj-text-<target>/ and relinked after; it builds without
# exceptions or RTTI and links without libc++. Bidi is engine/bidi.c.
VENDOR_DIR="$ENGINE_DIR/vendor"
HB_UNIT="$VENDOR_DIR/harfbuzz/src/harfbuzz.cc"
HB_CXXFLAGS="-std=c++11 -Os -ffunction-sections -fdata-sections -fno-exceptions -fno-rtti -fno-threadsafe-statics -DHAVE_CONFIG_OVERRIDE_H -I$VENDOR_DIR/harfbuzz"

# text_objs <target> <c++-compiler...>: print the vendored objects for
# target, compiling the ones older than their sources. Compile only: the
# final link stays a C link, so no C++ runtime comes in.
text_objs() {
  target="$1"; shift
  dir="$ARTIFACT_DIR/obj-text-$target"
  mkdir -p "$dir"
  hb_obj="$dir/harfbuzz.o"
  if [ ! -f "$hb_obj" ] || [ -n "$(find "$VENDOR_DIR/harfbuzz" -newer "$hb_obj" -type f | head -1)" ]; then
    "$@" $HB_CXXFLAGS -c "$HB_UNIT" -o "$hb_obj.tmp" >&2 && mv "$hb_obj.tmp" "$hb_obj"
  fi
  printf '%s\n' "$hb_obj"
}

COMMON_CFLAGS="
-D_GNU_SOURCE
-I$QJS_DIR
-I$ENGINE_DIR
-I$ENGINE_DIR/layers
-I$ROOT/hosts/android/jni
-I$VENDOR_DIR/harfbuzz/src
-Os
-fwrapv
-DBERRRY_VERSION_NAME=\"$(git -C "$ROOT" describe --tags --always --dirty 2>/dev/null || echo dev)\"
-DBERRRY_VERSION_CODE=$(git -C "$ROOT" rev-list --count HEAD 2>/dev/null || echo 0)
-DBERRRY_GIT_SHA=\"$(sh "$ROOT/scripts/git-sha.sh" "$ROOT")\"
"
CONFIG_VERSION_FLAG="-DCONFIG_VERSION=\"$QJS_VERSION\""

# env.midi (engine/midi.c, TinySoundFont from engine/vendor/tinysoundfont/):
# its own object at -O2 (the rest of the runner is -Os), since the voice
# render loop is the per-block hot path. midi_obj <target> <c-compiler...>
# prints the object, rebuilding it when midi.c or the vendored headers change.
midi_obj() {
  target="$1"; shift
  dir="$ARTIFACT_DIR/obj-midi-$target"
  mkdir -p "$dir"
  obj="$dir/midi.o"
  if [ ! -f "$obj" ] || [ -n "$(find "$ENGINE_DIR/midi.c" "$ENGINE_DIR/engine.h" "$VENDOR_DIR/tinysoundfont" -newer "$obj" -type f | head -1)" ]; then
    "$@" $COMMON_CFLAGS -O2 -c "$ENGINE_DIR/midi.c" -o "$obj.tmp" >&2 && mv "$obj.tmp" "$obj"
  fi
  printf '%s\n' "$obj"
}

build_kind="${1:-kindle}"
HOST_LIBS="-lm"
case "$(uname -s 2>/dev/null || echo unknown)" in
  Darwin)
    HOST_LIBS="$HOST_LIBS -lutil"
    ;;
esac

# BERRRY_WINE=1: link the wasm2c-compiled Windows guest (env.wine,
# docs/berrry-wine.md) into a second host binary, berrry-js-runner-host-wine.
# tools/wine/build-wine.sh builds it and prints the objects; the plain runner
# is untouched (hosts/kindle.c's weak berrry_wine_install is the no-op).
# The Kindle (32-bit armv7, no room for guard pages) is cross-compiled with
# zig into build/wine/kindle-<mode>/ and links berrry-js-runner-wine
# (+ BERRRY_WINE_SUFFIX). WINE_MEMCHECK picks the memory check:
#   mask    (default) every access is base[(addr + off) & mask] in a 512 MB
#           mmap reservation (engine/wine/wine_env.c creates the memory with
#           max = initial pages), plus the native stack-limit check
#           (tools/wine/patches/wabt-memcheck-mask.patch, wabt-stack-limit.patch)
#   bounds  wasm2c's explicit compare-and-trap per access and its per-call
#           depth counter (the build before 2026-12-13; for A/B)
# -U__ARM_FEATURE_CRYPTO: SIMDe would use poly128_t, which 32-bit arm_neon.h
# does not have. -g0: zig cc emits full debug info by default, which doubles
# the guest's compile CPU and the link strips anyway (-s;
# docs/wine-split-build.md 2e).
WINE_OBJS=""
KINDLE_WINE_OBJS=""
if [ "${BERRRY_WINE:-0}" = "1" ] && [ "$build_kind" = "host" ]; then
  WINE_OBJS="$(QJS_DIR="$QJS_DIR" "$ROOT/tools/wine/build-wine.sh")"
  HOST_OUT="$ARTIFACT_DIR/berrry-js-runner-host-wine${BERRRY_WINE_SUFFIX:-}"
  # The guest's GPU stream executor (engine/wine/gps/) needs a GL thread:
  # on the Mac an offscreen CGL 3.3 core context (BERRRY_GPS=0 turns it off).
  case "$(uname -s 2>/dev/null)" in
    Darwin) WINE_OBJS="$WINE_OBJS $ROOT/hosts/kindle/gl_worker_cgl.c -framework OpenGL" ;;
  esac
fi
if [ "${BERRRY_WINE:-0}" = "1" ] && [ "$build_kind" = "kindle" ]; then
  case "${WINE_MEMCHECK:-mask}" in
    mask) KINDLE_MEMCHECK="-DWASM_RT_MEMCHECK_MASK=1 -DWASM_RT_NONCONFORMING_UNCHECKED_STACK_EXHAUSTION=1 -DWASM_RT_STACK_LIMIT_CHECK=1" ;;
    bounds) KINDLE_MEMCHECK="-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1" ;;
    *) echo "WINE_MEMCHECK=${WINE_MEMCHECK} (mask or bounds)" >&2; exit 1 ;;
  esac
  KINDLE_WINE_OBJS="$(QJS_DIR="$QJS_DIR" CC="zig cc -target arm-linux-musleabihf -mcpu=cortex_a53 -mfloat-abi=hard" \
    WINE_CFLAGS="$KINDLE_MEMCHECK -U__ARM_FEATURE_CRYPTO -g0 ${WINE_CFLAGS:-}" WINE_OBJ_DIR="$ROOT/build/wine/kindle-${WINE_MEMCHECK:-mask}" \
    "$ROOT/tools/wine/build-wine.sh")"
  OUT="$ARTIFACT_DIR/berrry-js-runner-wine${BERRRY_WINE_SUFFIX:-}"
fi

if [ "$build_kind" = "host" ] || [ "$build_kind" = "all" ]; then
  HOST_TEXT_OBJS="$(text_objs host c++) $(midi_obj host cc)"
  cc $COMMON_CFLAGS "$CONFIG_VERSION_FLAG" $SRC $QJS_SRCS $HOST_TEXT_OBJS $WINE_OBJS $HOST_LIBS -o "$HOST_OUT"
  chmod +x "$HOST_OUT"
fi

# Android aarch64 (bionic): the same headless runner for on-device widget
# renders (--out-pgm), replacing the old JSC vibe-testbed. Needs the NDK.
ANDROID_OUT="$ARTIFACT_DIR/berrry-js-runner-android"
if [ "$build_kind" = "android" ]; then
  NDK_ROOT="${ANDROID_NDK_HOME:-$HOME/Library/Android/sdk/ndk/28.0.13004108}"
  NDK_CC="$(ls "$NDK_ROOT"/toolchains/llvm/prebuilt/*/bin/aarch64-linux-android28-clang | head -1)"
  ANDROID_TEXT_OBJS="$(text_objs android "$NDK_CC++") $(midi_obj android "$NDK_CC")"
  "$NDK_CC" $COMMON_CFLAGS "$CONFIG_VERSION_FLAG" $SRC $QJS_SRCS $ANDROID_TEXT_OBJS -lm -Wl,--gc-sections -s -o "$ANDROID_OUT"
  chmod +x "$ANDROID_OUT"
fi

if [ "$build_kind" = "kindle" ] || [ "$build_kind" = "all" ]; then
  KINDLE_TARGET="-target arm-linux-musleabihf -mcpu=cortex_a53 -mfloat-abi=hard"
  KINDLE_TEXT_OBJS="$(text_objs kindle zig c++ $KINDLE_TARGET) $(midi_obj kindle zig cc $KINDLE_TARGET)"
  zig cc \
    -target arm-linux-musleabihf \
    -mcpu=cortex_a53 \
    -mfloat-abi=hard \
    -static \
    -Wl,--gc-sections \
    -s \
    $COMMON_CFLAGS \
    "$CONFIG_VERSION_FLAG" \
    $SRC \
    $QJS_SRCS \
    $KINDLE_TEXT_OBJS \
    $KINDLE_WINE_OBJS \
    -lm \
    -o "$OUT"
  chmod +x "$OUT"
fi

cp "$RUNNER_SRC" "$USB_RUNNER_OUT"
chmod +x "$USB_RUNNER_OUT"
cp "$STDLIB_SRC" "$ARTIFACT_DIR/berrry-js-stdlib.js"
cp "$RUNTIME_SRC" "$ARTIFACT_DIR/_runtime.js"
cp "$ANDROID_SRC" "$ARTIFACT_DIR/_android.js"
cp "$STOPWATCH_SRC" "$ARTIFACT_DIR/berrry-js-stopwatch.js"
cp "$CLOCK_APP_SRC" "$ARTIFACT_DIR/berrry-js-clock-app.js"
cp "$CLOCK_SRC" "$ARTIFACT_DIR/berrry-js-clock.js"
cp "$DATE_SRC" "$ARTIFACT_DIR/berrry-js-date.js"

if [ "$build_kind" = "host" ] || [ "$build_kind" = "all" ]; then
  "$HOST_OUT" \
    --stdlib "$ARTIFACT_DIR/berrry-js-stdlib.js" \
    --module-root "$ARTIFACT_DIR" \
    --out-pgm "$ARTIFACT_DIR/berrry-js-clock-app-host.pgm" \
    --font "$ROOT/testbed/fonts/default.ttf" \
    --w 600 \
    --h 800 \
    "$ARTIFACT_DIR/berrry-js-clock-app.js"
fi

if command -v file >/dev/null 2>&1; then
  [ "$build_kind" = "android" ] && file "$ANDROID_OUT"
  if [ -f "$OUT" ]; then file "$OUT"; fi
  if [ -f "$HOST_OUT" ]; then file "$HOST_OUT"; fi
else
  if [ -f "$OUT" ]; then echo "$OUT"; fi
  if [ -f "$HOST_OUT" ]; then echo "$HOST_OUT"; fi
fi
