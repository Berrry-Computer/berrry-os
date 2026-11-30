#!/bin/bash
# build-testbed.sh — build the standalone offscreen testbed on-device.
#
# vibe-testbed is the shared engine runner (engine/*.c + engine/hosts/kindle.c
# on QuickJS, the same binary as the Mac host runner and the Kindle runner)
# built with the bootstrap clang. It renders one widget to a PNG in a separate
# process with a SANDBOXED state dir, so it never touches the live app's
# screen or saved state.
#
# Run from any shell running as com.vibe.os (the built-in terminal, or claude).
#
# Usage:
#   bash scripts/build-testbed.sh                 # build if sources changed
#   bash scripts/build-testbed.sh --clean         # force rebuild
#   bash scripts/build-testbed.sh --run <spec>    # build, then render <spec>
#
# Output: $PREFIX/bin/vibe-testbed (wrapper) + vibe-testbed.bin (the runner)
#
#   vibe-testbed SPEC [--params JSON] [--state F] [--fakes F] [--out F.png]
#                     [--w N] [--h N] [extra runner flags...]
#
# SPEC is a widget spec (app.weather@full()) or a path to an index.js.

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
ENGINE="$PROJECT_DIR/engine"
ARTIFACT_DIR="$PROJECT_DIR/tools/kindle/artifacts"
QJS_VERSION="2026-06-04"
QJS_DIR="$ARTIFACT_DIR/quickjs-$QJS_VERSION"
QJS_TARBALL="$ARTIFACT_DIR/quickjs-$QJS_VERSION.tar.xz"
QJS_URL="https://bellard.org/quickjs/quickjs-$QJS_VERSION.tar.xz"

DATA_DIR="/data/data/com.vibe.os/files"
PREFIX="${PREFIX:-$DATA_DIR/usr}"
ELF="$PREFIX/bin/vibe-testbed.bin"   # the runner
BIN="$PREFIX/bin/vibe-testbed"       # spec-resolving wrapper

VIBE="/sdcard/berry-os/vibe"
JS_ROOT="$VIBE/android/eink/minimal_phone"
# Sandbox state dir — kept separate from the live app's state/ dir.
SANDBOX_STATE="$VIBE/state-testbed"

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

mkdir -p "$ARTIFACT_DIR" "$(dirname "$BIN")" "$SANDBOX_STATE"

if [ ! -d "$QJS_DIR" ]; then
    [ -f "$QJS_TARBALL" ] || curl -fL "$QJS_URL" -o "$QJS_TARBALL"
    tar -xf "$QJS_TARBALL" -C "$ARTIFACT_DIR"
fi
sh "$PROJECT_DIR/tools/kindle/patch-quickjs.sh" "$QJS_DIR"

# Same source list as tools/kindle/build-berrry-js-runner.sh.
SRC="
$ENGINE/hosts/kindle.c
$ENGINE/util.c $ENGINE/modules.c $ENGINE/raster.c $ENGINE/canvas.c $ENGINE/canvas_ext.c
$ENGINE/terminal.c $ENGINE/input.c $ENGINE/env.c $ENGINE/fs.c
$ENGINE/widgets.c $ENGINE/state.c $ENGINE/runtime.c $ENGINE/bridge_net.c $ENGINE/layers_env.c
$ENGINE/layers/layer_model.c $ENGINE/layers/layer_cpu.c
$ENGINE/layers/layer_gpu_none.c $ENGINE/layers/layer_scene.c $ENGINE/shape.c $ENGINE/bidi.c
$ENGINE/midi.c $ENGINE/services.c $ENGINE/trace.c
$QJS_DIR/quickjs.c $QJS_DIR/libregexp.c $QJS_DIR/libunicode.c
$QJS_DIR/cutils.c $QJS_DIR/dtoa.c
"

# Rebuild when any engine/QuickJS source or header is newer than the binary.
NEED=$CLEAN
[ -f "$ELF" ] || NEED=1
if [ "$NEED" = "0" ]; then
    NEWER=$(find "$ENGINE" "$PROJECT_DIR/app/testbed/fake_jni_prelude.h" \
        -name '*.[ch]' -newer "$ELF" 2>/dev/null | head -1)
    [ -n "$NEWER" ] && NEED=1
fi

if [ "$NEED" = "1" ]; then
    echo "Compiling vibe-testbed (engine + QuickJS + HarfBuzz; takes a few minutes)..."
    # Text shaping: HarfBuzz is one C++ unit (no exceptions/RTTI, so no
    # libc++ at link time). Same flags as the runner build.
    TEXT_OBJ="$ARTIFACT_DIR/obj-text-testbed"
    mkdir -p "$TEXT_OBJ"
    V="$ENGINE/vendor"
    clang++ -std=c++11 -Os -w -fno-exceptions -fno-rtti -fno-threadsafe-statics \
        -DHAVE_CONFIG_OVERRIDE_H -I"$V/harfbuzz" -c "$V/harfbuzz/src/harfbuzz.cc" -o "$TEXT_OBJ/harfbuzz.o"
    TEXT_OBJS="$TEXT_OBJ/harfbuzz.o"
    # shellcheck disable=SC2086
    clang -D_GNU_SOURCE -I"$QJS_DIR" -I"$ENGINE" -I"$ENGINE/layers" \
        -I"$V/harfbuzz/src" \
        -I"$PROJECT_DIR/app/jni" -O2 -fwrapv \
        -DCONFIG_VERSION="\"$QJS_VERSION\"" -Wno-unused-command-line-argument \
        $SRC $TEXT_OBJS -lm -o "$ELF.tmp"
    mv -f "$ELF.tmp" "$ELF"
    chmod 0755 "$ELF"
    ls -lh "$ELF"
else
    echo "Nothing changed — skipping build"
fi

cat > "$BIN" <<'WRAP'
#!/data/data/com.vibe.os/files/usr/bin/bash
# vibe-testbed SPEC [--params J] [--state F] [--fakes F] [--out F.png] [--w N] [--h N]
set -e
VIBE=/sdcard/berry-os/vibe
JS_ROOT=$VIBE/android/eink/minimal_phone
SANDBOX=$VIBE/state-testbed
ELF=/data/data/com.vibe.os/files/usr/bin/vibe-testbed.bin

resolve_spec() {
    bare="${1%%(*}"
    case "$bare" in
        app.*) dir="$(printf '%s' "${bare#app.}" | tr '.' '_')"
               found="$(find "$JS_ROOT/apps" -maxdepth 3 -type d -name "$dir*" 2>/dev/null | head -1)"
               [ -n "$found" ] || found="$(find "$JS_ROOT/dev" -maxdepth 2 -type d -name "$dir*" 2>/dev/null | head -1)" ;;
        *.*)   dir="$(printf '%s' "${bare#*.}" | tr '.' '_')"
               found="$(find "$JS_ROOT/widgets" "$JS_ROOT/controls" "$JS_ROOT/dev" \
                   -maxdepth 3 -type d -name "$dir*" 2>/dev/null | head -1)" ;;
        *)     return 1 ;;
    esac
    [ -n "$found" ] && [ -f "$found/index.js" ] || return 1
    printf '%s\n' "$found/index.js"
}

[ $# -ge 1 ] || { echo "usage: vibe-testbed SPEC [--params J] [--state F] [--fakes F] [--out F.png] [--w N] [--h N]" >&2; exit 2; }
SPEC="$1"; shift
case "$SPEC" in
    */*) WIDGET="$SPEC" ;;
    *)   WIDGET="$(resolve_spec "$SPEC")" || { echo "cannot resolve spec: $SPEC" >&2; exit 2; } ;;
esac

NAME="$(printf '%s' "$SPEC" | tr -c 'A-Za-z0-9._@+-' '_')"
OUT="$VIBE/testbed-output.png"
STATE=""
W=600; H=800
EXTRA=()
while [ $# -gt 0 ]; do
    case "$1" in
        --out)   OUT="$2"; shift 2 ;;
        --state) STATE="$2"; shift 2 ;;
        --w)     W="$2"; shift 2 ;;
        --h)     H="$2"; shift 2 ;;
        *)       EXTRA+=("$1"); shift ;;
    esac
done

# Every render stands alone: copy a seed into the sandbox (the runner writes
# state back) and drop any route a previous render left behind.
mkdir -p "$SANDBOX"
SB_STATE="$SANDBOX/$NAME.json"
rm -f "$SB_STATE" "$SANDBOX/$NAME.routes.json"
[ -n "$STATE" ] && cp "$STATE" "$SB_STATE"

exec "$ELF" \
    --stdlib "$JS_ROOT/lib/_stdlib.js" \
    --module-root "$JS_ROOT" \
    --font "$VIBE/fonts/Inter-Regular.ttf" \
    --data-root "$VIBE/data" \
    --w "$W" --h "$H" \
    --state "$SB_STATE" \
    --no-restore \
    --out-png "$OUT" \
    "${EXTRA[@]}" \
    "$WIDGET"
WRAP
chmod 0755 "$BIN"
echo "Wrapper: $BIN"

if [ "$RUN" = "1" ]; then
    [ -z "$RUN_SPEC" ] && { echo "usage: --run <spec>"; exit 2; }
    echo "Rendering $RUN_SPEC ..."
    "$BIN" "$RUN_SPEC"
fi
