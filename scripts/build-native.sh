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

JNI="$PROJECT_DIR/hosts/android/jni"
SYSROOT="$PROJECT_DIR/hosts/android/sysroot"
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

# All C source files (must match Android.mk LOCAL_SRC_FILES): the engine core,
# QuickJS, and the Android host.
ENGINE="$PROJECT_DIR/engine"
QJS_VERSION="2026-06-04"
QJS_DIR="$PROJECT_DIR/hosts/kindle/artifacts/quickjs-$QJS_VERSION"
if [ ! -d "$QJS_DIR" ]; then
    mkdir -p "$(dirname "$QJS_DIR")"
    curl -fL "https://bellard.org/quickjs/quickjs-$QJS_VERSION.tar.xz" \
        -o "$QJS_DIR.tar.xz"
    tar -xf "$QJS_DIR.tar.xz" -C "$(dirname "$QJS_DIR")"
fi
sh "$PROJECT_DIR/hosts/kindle/patch-quickjs.sh" "$QJS_DIR"
# engine/input.c and hosts/android/jni/input.c share a basename: name objects by path.
obj_name() { local p="${1#$PROJECT_DIR/}"; p="${p%.c}"; printf "%s.o" "${p//\//_}"; }
SRC_FILES="
$ENGINE/util.c $ENGINE/modules.c $ENGINE/raster.c $ENGINE/canvas.c $ENGINE/canvas_ext.c
$ENGINE/terminal.c $ENGINE/input.c $ENGINE/env.c $ENGINE/fs.c
$ENGINE/widgets.c $ENGINE/state.c $ENGINE/runtime.c $ENGINE/bridge_net.c $ENGINE/bcp.c $ENGINE/boot.c $ENGINE/layers_env.c
$ENGINE/layers/layer_model.c $ENGINE/layers/layer_cpu.c
$ENGINE/layers/layer_scene.c $ENGINE/shape.c $ENGINE/bidi.c $ENGINE/midi.c $ENGINE/services.c $ENGINE/trace.c
$ENGINE/vendor/harfbuzz/src/harfbuzz.cc
$QJS_DIR/quickjs.c $QJS_DIR/libregexp.c $QJS_DIR/libunicode.c
$QJS_DIR/cutils.c $QJS_DIR/dtoa.c
$JNI/host_android.c $JNI/host_android_keys.c $JNI/jni_bridge_qjs.c
$JNI/input.c $JNI/layer_gpu.c $JNI/webview.c $JNI/net.c $JNI/pty_android.c
$JNI/hotreload.c $JNI/kvcache.c $ENGINE/layers/gles/layer_app_gl.c
$GLUE/android_native_app_glue.c
"

# Clean if requested
if [ "$CLEAN" = "1" ]; then
    echo "Cleaning object files..."
    rm -f "$OBJ_DIR"/*.o
fi

# --- Header dependency tracking ---
# If any .h file is newer than any existing .o, recompile everything.
# Simple but correct for a project this size.
NEWEST_H=0
for h in "$JNI"/*.h "$GLUE"/*.h "$ENGINE"/*.h "$ENGINE"/layers/*.h; do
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
    OBJ="$OBJ_DIR/$(obj_name "$src")"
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
CFLAGS="-fPIC -O2 -fvisibility=default -std=gnu11 -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION=\"$QJS_VERSION\" -I$ENGINE -I$ENGINE/layers -I$ENGINE/vendor/harfbuzz/src -I$QJS_DIR -I$JNI -I$GLUE -I$SYSROOT/usr/include -Wno-unused-command-line-argument"
# Text shaping (engine/shape.c): HarfBuzz as one amalgamated C++ unit (no
# exceptions/RTTI, so nothing links libc++; same flags as Android.mk).
HB_FLAGS="-fPIC -Os -w -fvisibility=hidden -std=c++11 -fno-exceptions -fno-rtti -fno-threadsafe-statics -DHAVE_CONFIG_OVERRIDE_H -I$ENGINE/vendor/harfbuzz"

for src in $SRC_FILES; do
    [ -f "$src" ] || continue
    OBJ="$OBJ_DIR/$(obj_name "$src")"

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
        case "$src" in
            *.cc)       clang++ $HB_FLAGS -c "$src" -o "$OBJ" ;;
            *)          clang $CFLAGS -c "$src" -o "$OBJ" ;;
        esac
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
        OBJ_LIST="$OBJ_LIST $OBJ_DIR/$(obj_name "$src")"
    done

    # Link to temp file, then atomically move into place.
    # This prevents corrupting the .so the loader has dlopen'd and
    # ensures inotify sees a single clean MOVED_TO event.
    SO_TMP="$OUT/libvibe_real.so.tmp"
    clang -shared -o "$SO_TMP" $OBJ_LIST \
        -L/system/lib64 -landroid -llog -ljnigraphics -lEGL -lGLESv3 -lm -ldl \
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
    am start -n com.vibe.os/com.vibe.os.VibeNativeActivity
fi
