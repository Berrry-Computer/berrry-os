#!/bin/bash
# build-native.sh — Compile libvibe_real.so on-device (incremental)
#
# Run from the app's built-in terminal or any shell running as com.vibe.os.
# Output goes to /data/data/com.vibe.os/files/lib/ where the loader can dlopen it.
#
# Usage:
#   bash scripts/build-native.sh              # incremental build
#   bash scripts/build-native.sh --restart    # build + restart app
#   bash scripts/build-native.sh --clean      # force full rebuild
#   bash scripts/build-native.sh --clean -r   # full rebuild + restart

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

JNI="$PROJECT_DIR/app/jni"
SYSROOT="$PROJECT_DIR/app/sysroot"
DATA_DIR="/data/data/com.vibe.os/files"
OUT="$DATA_DIR/lib"
OBJ_DIR="$DATA_DIR/obj"
GLUE="$SYSROOT/native_app_glue"

RESTART=0
CLEAN=0
for arg in "$@"; do
    case "$arg" in
        --restart|-r) RESTART=1 ;;
        --clean)      CLEAN=1 ;;
    esac
done

mkdir -p "$OUT" "$OBJ_DIR"

# All C source files (must match Android.mk LOCAL_SRC_FILES)
SRC_FILES="
$JNI/main.c
$JNI/renderer.c
$JNI/font.c
$JNI/input.c
$JNI/widget.c
$JNI/hotreload.c
$JNI/jsc_bridge.c
$PROJECT_DIR/engine/layers/layer_model.c
$PROJECT_DIR/engine/layers/layer_cpu.c
$JNI/layer_gpu.c
$JNI/jni_bridge.c
$JNI/haptics.c
$JNI/net.c
$JNI/terminal.c
$JNI/webview.c
$JNI/image.c
$JNI/kvcache.c
$JNI/radio.c
$JNI/intent.c
$JNI/location.c
$GLUE/android_native_app_glue.c
"

# Ensure libjsc.so is available for linking
if [ ! -f "$OUT/libjsc.so" ]; then
    APK_LIB=$(find /data/app -path "*/com.vibe.os*/lib/arm64/libjsc.so" 2>/dev/null | head -1)
    if [ -n "$APK_LIB" ]; then
        cp "$APK_LIB" "$OUT/libjsc.so"
        echo "Copied libjsc.so from APK"
    else
        echo "ERROR: libjsc.so not found. Copy it to $OUT/libjsc.so"
        exit 1
    fi
fi

# Clean if requested
if [ "$CLEAN" = "1" ]; then
    echo "Cleaning object files..."
    rm -f "$OBJ_DIR"/*.o
fi

# --- Header dependency tracking ---
# If any .h file is newer than any existing .o, recompile everything.
# Simple but correct for a 14-file project.
NEWEST_H=0
for h in "$JNI"/*.h "$GLUE"/*.h "$SYSROOT"/usr/include/JavaScriptCore/*.h; do
    [ -f "$h" ] || continue
    H_MTIME=$(stat -c %Y "$h" 2>/dev/null || stat -f %m "$h" 2>/dev/null || echo 0)
    if [ "$H_MTIME" -gt "$NEWEST_H" ]; then
        NEWEST_H="$H_MTIME"
    fi
done

OLDEST_O=999999999999
ANY_O=0
for src in $SRC_FILES; do
    [ -f "$src" ] || continue
    OBJ="$OBJ_DIR/$(basename "${src%.c}.o")"
    if [ -f "$OBJ" ]; then
        ANY_O=1
        O_MTIME=$(stat -c %Y "$OBJ" 2>/dev/null || stat -f %m "$OBJ" 2>/dev/null || echo 0)
        if [ "$O_MTIME" -lt "$OLDEST_O" ]; then
            OLDEST_O="$O_MTIME"
        fi
    fi
done

HEADER_CHANGED=0
if [ "$ANY_O" = "1" ] && [ "$NEWEST_H" -gt "$OLDEST_O" ]; then
    HEADER_CHANGED=1
    echo "Header changed — full recompile"
fi

# --- Compile changed files ---
echo "Compiling..."
START=$(date +%s%N 2>/dev/null || date +%s)

COMPILED=0
SKIPPED=0
LINK_NEEDED=0

# Common compiler flags
CFLAGS="-fPIC -O2 -fvisibility=default -I$JNI -I$PROJECT_DIR/engine/layers -I$GLUE -I$SYSROOT/usr/include -Wno-unused-command-line-argument"

for src in $SRC_FILES; do
    [ -f "$src" ] || continue
    OBJ="$OBJ_DIR/$(basename "${src%.c}.o")"

    NEED_COMPILE=0
    if [ ! -f "$OBJ" ]; then
        NEED_COMPILE=1
    elif [ "$HEADER_CHANGED" = "1" ]; then
        NEED_COMPILE=1
    else
        # Check if source is newer than object
        SRC_MTIME=$(stat -c %Y "$src" 2>/dev/null || stat -f %m "$src" 2>/dev/null || echo 0)
        OBJ_MTIME=$(stat -c %Y "$OBJ" 2>/dev/null || stat -f %m "$OBJ" 2>/dev/null || echo 0)
        if [ "$SRC_MTIME" -gt "$OBJ_MTIME" ]; then
            NEED_COMPILE=1
        fi
    fi

    if [ "$NEED_COMPILE" = "1" ]; then
        echo "  $(basename "$src")"
        clang $CFLAGS -c "$src" -o "$OBJ"
        COMPILED=$((COMPILED + 1))
        LINK_NEEDED=1
    else
        SKIPPED=$((SKIPPED + 1))
    fi
done

# --- Link ---
SO="$OUT/libvibe_real.so"
if [ "$LINK_NEEDED" = "1" ] || [ ! -f "$SO" ]; then
    # Gather all .o files
    OBJ_LIST=""
    for src in $SRC_FILES; do
        [ -f "$src" ] || continue
        OBJ_LIST="$OBJ_LIST $OBJ_DIR/$(basename "${src%.c}.o")"
    done

    # Link to temp file, then atomically move into place.
    # This prevents corrupting the .so the loader has dlopen'd and
    # ensures inotify sees a single clean MOVED_TO event.
    SO_TMP="$OUT/libvibe_real.so.tmp"
    clang -shared -o "$SO_TMP" $OBJ_LIST \
        -L/system/lib64 -landroid -llog -lm -ldl \
        -L"$OUT" -ljsc \
        -Wl,--export-dynamic \
        -Wl,-u,vibe_get_api
    mv -f "$SO_TMP" "$SO"

    END=$(date +%s%N 2>/dev/null || date +%s)
    if [ ${#START} -gt 10 ]; then
        ELAPSED=$(( (END - START) / 1000000 ))
        echo "Done (${ELAPSED}ms) — compiled $COMPILED, skipped $SKIPPED"
    else
        ELAPSED=$(( END - START ))
        echo "Done (~${ELAPSED}s) — compiled $COMPILED, skipped $SKIPPED"
    fi
    ls -lh "$SO"
else
    echo "Nothing changed — skipping link"
fi

# Restart app if requested
if [ "$RESTART" = "1" ]; then
    echo "Restarting app..."
    am force-stop com.vibe.os
    am start -n com.vibe.os/android.app.NativeActivity
fi
