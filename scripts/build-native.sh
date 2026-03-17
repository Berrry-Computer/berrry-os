#!/bin/bash
# build-native.sh — Compile libvibe_real.so on-device
#
# Run from the app's built-in terminal or any shell running as com.vibe.os.
# Output goes to /data/data/com.vibe.os/files/lib/ where the loader can dlopen it.
#
# Usage:
#   bash scripts/build-native.sh          # full build
#   bash scripts/build-native.sh --restart  # build + restart app

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

JNI="$PROJECT_DIR/app/jni"
SYSROOT="$PROJECT_DIR/app/sysroot"
DATA_DIR="/data/data/com.vibe.os/files"
OUT="$DATA_DIR/lib"
GLUE="$SYSROOT/native_app_glue"

mkdir -p "$OUT"

# All C source files (must match Android.mk LOCAL_SRC_FILES)
SOURCES="
  $JNI/main.c
  $JNI/renderer.c
  $JNI/font.c
  $JNI/input.c
  $JNI/widget.c
  $JNI/hotreload.c
  $JNI/jsc_bridge.c
  $JNI/haptics.c
  $JNI/net.c
  $JNI/terminal.c
  $JNI/radio.c
  $JNI/intent.c
  $JNI/location.c
  $GLUE/android_native_app_glue.c
"

# Ensure libjsc.so is available for linking
if [ ! -f "$OUT/libjsc.so" ]; then
    # Try to copy from installed APK
    APK_LIB=$(find /data/app -path "*/com.vibe.os*/lib/arm64/libjsc.so" 2>/dev/null | head -1)
    if [ -n "$APK_LIB" ]; then
        cp "$APK_LIB" "$OUT/libjsc.so"
        echo "Copied libjsc.so from APK"
    else
        echo "ERROR: libjsc.so not found. Copy it to $OUT/libjsc.so"
        exit 1
    fi
fi

echo "Compiling..."
START=$(date +%s%N 2>/dev/null || date +%s)

clang \
  -target aarch64-linux-android34 \
  -fPIC -shared -O2 \
  -I"$JNI" \
  -I"$JNI/jsc" \
  -I"$GLUE" \
  -isystem "$SYSROOT/usr/include" \
  $SOURCES \
  -o "$OUT/libvibe_real.so" \
  -L/system/lib64 -landroid -llog -lm -ldl \
  -L"$OUT" -ljsc \
  -Wno-unused-command-line-argument

END=$(date +%s%N 2>/dev/null || date +%s)

# Calculate elapsed time
if [ ${#START} -gt 10 ]; then
    # Nanoseconds available
    ELAPSED=$(( (END - START) / 1000000 ))
    echo "Done (${ELAPSED}ms) → $OUT/libvibe_real.so"
else
    ELAPSED=$(( END - START ))
    echo "Done (~${ELAPSED}s) → $OUT/libvibe_real.so"
fi

ls -lh "$OUT/libvibe_real.so"

# Restart app if requested
if [ "$1" = "--restart" ] || [ "$1" = "-r" ]; then
    echo "Restarting app..."
    am force-stop com.vibe.os
    am start -n com.vibe.os/android.app.NativeActivity
fi
