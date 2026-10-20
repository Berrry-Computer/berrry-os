#!/bin/bash
# build-testbed.sh — compile the standalone offscreen testbed binary on-device.
#
# Produces an executable that renders one widget to a PNG in a separate process,
# reusing the real C renderer + JSC bridge, with a SANDBOXED state dir so it
# never touches the live app's saved state or screen. See app/testbed/.
#
# Run from any shell running as com.vibe.os (the built-in terminal, or claude).
#
# Usage:
#   bash scripts/build-testbed.sh                 # incremental build
#   bash scripts/build-testbed.sh --clean         # force full rebuild
#   bash scripts/build-testbed.sh --run <spec>    # build, then render <spec>
#
# Output binary: $PREFIX/bin/vibe-testbed   (PREFIX = app usr dir, exec-capable)

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"

JNI="$PROJECT_DIR/app/jni"
TB="$PROJECT_DIR/app/testbed"
SYSROOT="$PROJECT_DIR/app/sysroot"
GLUE="$SYSROOT/native_app_glue"

DATA_DIR="/data/data/com.vibe.os/files"
LIBDIR="$DATA_DIR/lib"
OBJ_DIR="$DATA_DIR/obj-testbed"
PREFIX="${PREFIX:-$DATA_DIR/usr}"
ELF="$PREFIX/bin/vibe-testbed.bin"   # the real executable
BIN="$PREFIX/bin/vibe-testbed"       # LD_LIBRARY_PATH wrapper
APK="$DATA_DIR/vibe-os.apk"

# Sandbox state dir — kept separate from the live app's state/ dir.
SANDBOX_STATE="/sdcard/berry-os/vibe/state-testbed/"

CLEAN=0
RUN=0
RUN_SPEC=""
for arg in "$@"; do
    case "$arg" in
        --clean) CLEAN=1 ;;
        --run)   RUN=1 ;;
        *)       if [ "$RUN" = "1" ] && [ -z "$RUN_SPEC" ]; then RUN_SPEC="$arg"; fi ;;
    esac
done

mkdir -p "$OBJ_DIR" "$(dirname "$BIN")"

# Reused app sources (self-contained; platform-bound ones are stubbed below).
JNI_SRC="
$JNI/jsc_bridge.c
$PROJECT_DIR/engine/layers/layer_model.c
$PROJECT_DIR/engine/layers/layer_cpu.c
$PROJECT_DIR/engine/layers/layer_gpu_none.c
$JNI/renderer.c
$JNI/font.c
$JNI/input.c
$JNI/widget.c
$JNI/image.c
$JNI/kvcache.c
$JNI/terminal.c
"
TB_SRC="
$TB/testbed_main.c
$TB/testbed_stubs.c
$TB/testbed_net.c
"
SRC_FILES="$JNI_SRC $TB_SRC"

# --- Ensure runtime libs are present next to the binary's lib path ---
if [ ! -f "$LIBDIR/libjsc.so" ]; then
    echo "ERROR: $LIBDIR/libjsc.so missing — run scripts/build-native.sh first"
    exit 1
fi
if [ ! -f "$LIBDIR/libc++_shared.so" ]; then
    if [ -f "$APK" ]; then
        echo "Extracting libc++_shared.so from APK..."
        unzip -p "$APK" lib/arm64-v8a/libc++_shared.so > "$LIBDIR/libc++_shared.so"
    else
        APK2=$(find /data/app -path "*com.vibe.os*/base.apk" 2>/dev/null | head -1)
        if [ -n "$APK2" ]; then
            unzip -p "$APK2" lib/arm64-v8a/libc++_shared.so > "$LIBDIR/libc++_shared.so"
        else
            echo "ERROR: libc++_shared.so missing and no APK found to extract it"
            exit 1
        fi
    fi
fi

[ "$CLEAN" = "1" ] && rm -f "$OBJ_DIR"/*.o

# Full recompile if any header changed (simple + correct for this project).
NEWEST_H=0
for h in "$JNI"/*.h "$GLUE"/*.h "$SYSROOT"/usr/include/JavaScriptCore/*.h; do
    [ -f "$h" ] || continue
    M=$(stat -c %Y "$h" 2>/dev/null || echo 0)
    [ "$M" -gt "$NEWEST_H" ] && NEWEST_H="$M"
done

# Pass STATE_DIR as a C string literal (quotes must survive into the compiler).
CFLAGS="-fPIC -O2 -I$JNI -I$PROJECT_DIR/engine/layers -I$GLUE -I$SYSROOT/usr/include -Wno-unused-command-line-argument"

echo "Compiling testbed (sandbox state: $SANDBOX_STATE)..."
LINK_NEEDED=0
for src in $SRC_FILES; do
    [ -f "$src" ] || { echo "  MISSING: $src"; exit 1; }
    OBJ="$OBJ_DIR/$(basename "${src%.c}.o")"
    NEED=0
    if [ ! -f "$OBJ" ]; then NEED=1
    else
        SM=$(stat -c %Y "$src" 2>/dev/null || echo 0)
        OM=$(stat -c %Y "$OBJ" 2>/dev/null || echo 0)
        { [ "$SM" -gt "$OM" ] || [ "$NEWEST_H" -gt "$OM" ]; } && NEED=1
    fi
    if [ "$NEED" = "1" ]; then
        echo "  $(basename "$src")"
        clang $CFLAGS -DSTATE_DIR="\"$SANDBOX_STATE\"" -c "$src" -o "$OBJ"
        LINK_NEEDED=1
    fi
done

if [ "$LINK_NEEDED" = "1" ] || [ ! -f "$ELF" ]; then
    OBJ_LIST=""
    for src in $SRC_FILES; do
        OBJ_LIST="$OBJ_LIST $OBJ_DIR/$(basename "${src%.c}.o")"
    done
    echo "Linking $ELF ..."
    clang -o "$ELF.tmp" $OBJ_LIST \
        -L"$LIBDIR" -ljsc \
        -L/system/lib64 -landroid -llog -lm -ldl \
        -Wl,-rpath,"$LIBDIR"
    mv -f "$ELF.tmp" "$ELF"
    chmod 0755 "$ELF"
    # Wrapper so users don't need to set LD_LIBRARY_PATH (rpath alone isn't
    # enough — the bionic linker otherwise pulls a mismatched /system lib).
    # LD_LIBRARY_PATH must be ONLY the app lib dir (libjsc + libc++_shared live
    # there). Appending the inherited path reintroduces a /system lib ordering
    # that makes the bionic linker pull a mismatched libunwindstack.
    cat > "$BIN" <<WRAP
#!$PREFIX/bin/bash
exec env LD_LIBRARY_PATH="$LIBDIR" "$ELF" "\$@"
WRAP
    chmod 0755 "$BIN"
    echo "Built $BIN"
    ls -lh "$ELF"
else
    echo "Nothing changed — skipping link"
fi

if [ "$RUN" = "1" ]; then
    [ -z "$RUN_SPEC" ] && { echo "usage: --run <spec>"; exit 2; }
    echo "Rendering $RUN_SPEC ..."
    "$BIN" "$RUN_SPEC"
fi
