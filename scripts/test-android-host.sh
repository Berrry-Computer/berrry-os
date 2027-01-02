#!/bin/bash
# test-android-host.sh -- run the QuickJS Android host (hosts/android/jni/host_android.c)
# on this Mac under ASan + UBSan, against the real engine and widget tree.
# No device, no NDK toolchain: only the NDK's keycodes header is borrowed.
# Stand-ins and the checks: tools/android-host-harness/harness.c.
#
#   bash scripts/test-android-host.sh            # 600x800
#   HARNESS_W=1084 HARNESS_H=2412 HARNESS_DPI=420 bash scripts/test-android-host.sh   # A142
#   HARNESS_PROPS="ro.product.manufacturer=Minimal" bash scripts/test-android-host.sh
#       build props for the panel detection: an e-ink maker -> INK layer
#       cadence (logcat "Layer cadence: ink"); none -> VSYNC, like an LCD phone
#
# The widget tree is linked read-only into a scratch VIBE_ROOT; state, data,
# the claude-query files and screenshots stay there (printed at the end).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
H="$ROOT/tools/android-host-harness"
QJS_VERSION=2026-06-04
QJS="$ROOT/hosts/kindle/artifacts/quickjs-$QJS_VERSION"
SDK="${SDK:-${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}}"
NDK="${NDK:-$SDK/ndk/${NDK_VERSION:-28.0.13004108}}"
# keycodes.h barely changes between NDKs: fall back to any installed one (CI runners
# carry a different version than the pinned one). `|| true`: under pipefail a failed
# ls would otherwise end the script silently before the message below.
KC=toolchains/llvm/prebuilt/*/sysroot/usr/include/android/keycodes.h
KEYCODES=$(ls $NDK/$KC ${ANDROID_NDK_LATEST_HOME:+$ANDROID_NDK_LATEST_HOME/$KC} \
  ${ANDROID_NDK_HOME:+$ANDROID_NDK_HOME/$KC} $SDK/ndk/*/$KC 2>/dev/null | head -1 || true)
JAVA_HOME="${JAVA_HOME:-$(/usr/libexec/java_home 2>/dev/null || true)}"

[ -f "$QJS/quickjs.c" ] || make -C "$ROOT" "hosts/kindle/artifacts/quickjs-$QJS_VERSION/quickjs.c" >/dev/null
sh "$ROOT/hosts/kindle/patch-quickjs.sh" "$QJS"
[ -n "$KEYCODES" ] || { echo "need the NDK (android/keycodes.h); set NDK=..." >&2; exit 2; }
[ -f "$JAVA_HOME/include/jni.h" ] || { echo "need a JDK for jni.h; set JAVA_HOME=..." >&2; exit 2; }
JNI_MD=$(dirname "$(ls "$JAVA_HOME"/include/*/jni_md.h | head -1)")

WORK="${HARNESS_WORK:-$(mktemp -d "${TMPDIR:-/tmp}/android-host.XXXXXX")}"
VROOT="$WORK/vibe"
# The app-private files dir (paths.h VIBE_PRIVATE_DIR): mode file, boot
# guard, and Normal mode's home. Starts with no mode file, like an install
# from before modes existed (docs/security-modes.md).
PRIV="$WORK/private"
mkdir -p "$VROOT/state" "$VROOT/data" "$WORK/out" "$PRIV"
rm -f "${PRIV:?}/mode" "${PRIV:?}/boot-guard"
# Boot as an existing user: a fresh data dir would send the launcher to the
# first-run welcome screen instead of home.
[ -f "$VROOT/data/settings.json" ] || echo '{"onboarded":true}' > "$VROOT/data/settings.json"
# The terminal past its bootstrap screen (no $PREFIX bash at the device path
# here): its tabs run the fallback shell, /bin/sh (PTY_SYSTEM_SH below).
[ -f "$VROOT/state/app.terminal@full().json" ] || echo '{"setupMode":"skip"}' > "$VROOT/state/app.terminal@full().json"
ln -sfn "$ROOT/os" "$WORK/os"
# An old-template ~/.bashrc (no trailing newline): Terminal must append the
# tracked-rc source line once and keep what is there (checked at the end).
[ -f "$WORK/.bashrc" ] || printf 'alias harness_old=1' > "$WORK/.bashrc"
[ -d "$ROOT/vibe/fonts" ] && ln -sfn "$ROOT/vibe/fonts" "$VROOT/fonts"
# A stand-in bootstrap $PREFIX (pty_android.c PTY_PREFIX): terminal.run picks
# $PREFIX/bin/bash and finds its tools on the PATH the terminal gets.
mkdir -p "$WORK/usr/bin"
for t in bash sleep tr cat head env; do
  for d in /bin /usr/bin; do [ -x "$d/$t" ] && { ln -sfn "$d/$t" "$WORK/usr/bin/$t"; break; }; done
done
[ -f "$ROOT/vibe/boot" ] && cp "$ROOT/vibe/boot" "$VROOT/boot"

E="$ROOT/engine"
SRC="$E/util.c $E/modules.c $E/raster.c $E/canvas.c $E/canvas_ext.c $E/terminal.c $E/input.c $E/env.c $E/fs.c
     $E/widgets.c $E/state.c $E/runtime.c $E/bridge_net.c $E/bcp.c $E/boot.c $E/layers_env.c $E/layers/layer_model.c
     $E/layers/layer_cpu.c $E/layers/layer_scene.c $E/layers/layer_gpu_none.c $E/shape.c $E/bidi.c $E/midi.c $E/services.c $E/trace.c
     $QJS/quickjs.c $QJS/libregexp.c $QJS/libunicode.c $QJS/cutils.c $QJS/dtoa.c
     $ROOT/hosts/android/jni/host_android.c $ROOT/hosts/android/jni/host_android_keys.c $ROOT/hosts/android/jni/host_android_boot.c
     $ROOT/hosts/android/jni/paths.c $ROOT/hosts/android/jni/input.c
     $ROOT/hosts/android/jni/kvcache.c $ROOT/hosts/android/jni/pty_android.c
     $H/harness.c $H/harness_ime.c"
BIN="$WORK/android-host-harness"
# Text shaping: HarfBuzz (one C++ unit), built without sanitizers
# and cached in the work dir; the flags match Android.mk.
V="$E/vendor"; TOBJ="$WORK/obj-text"; mkdir -p "$TOBJ"
[ -f "$TOBJ/harfbuzz.o" ] || c++ -std=c++11 -O1 -w -fno-exceptions -fno-rtti -fno-threadsafe-statics \
  -DHAVE_CONFIG_OVERRIDE_H -I"$V/harfbuzz" -c "$V/harfbuzz/src/harfbuzz.cc" -o "$TOBJ/harfbuzz.o"
TEXT_OBJS="$TOBJ/harfbuzz.o"
# HARNESS_WINE=1: link berrry.wine's guest the way a BERRRY_WINE=1 libvibe.so
# does (explicit bounds checks; docs/berrry-wine.md). Built without
# sanitizers: 30 MB of generated C under ASan is too slow to be useful.
if [ "${HARNESS_WINE:-0}" = "1" ]; then
  TEXT_OBJS="$TEXT_OBJS $(QJS_DIR="$QJS" WINE_CFLAGS=-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1 \
    WINE_OBJ_DIR="$ROOT/build/wine/harness" "$ROOT/tools/wine/build-wine.sh")"
fi
# -include stdio.h: input.c leans on bionic pulling it in transitively.
cc -std=gnu11 -g -O1 -fno-omit-frame-pointer -fsanitize=address,undefined \
   -fno-sanitize=function -Wno-everything -fwrapv -D_GNU_SOURCE \
   -DCONFIG_VERSION="\"$QJS_VERSION\"" -DVIBE_ROOT="\"$VROOT\"" -DVIBE_PRIVATE_DIR="\"$PRIV\"" \
   -DAPP_PRIVATE_DIR="\"$WORK/private\"" -DBCP_SOCKET_NAME="\"bcp.sock\"" -DPTY_PREFIX="\"$WORK/usr\"" -DPTY_SYSTEM_SH="\"/bin/sh\"" \
   -DNDK_KEYCODES_H="\"$KEYCODES\"" -DBERRRY_GIT_SHA="\"$(sh "$ROOT/scripts/git-sha.sh" "$ROOT")\"" \
   -I"$H/stubs" -I"$E" -I"$E/layers" -I"$QJS" -I"$ROOT/hosts/android/jni" \
   -I"$V/harfbuzz/src" \
   -I"$JAVA_HOME/include" -I"$JNI_MD" \
   $SRC $TEXT_OBJS -lm -o "$BIN"

cd "$WORK"
set +e
# BERRRY_ASSERT_OFF_MAIN: any JS on the harness main thread aborts the run.
# The control protocol: a unix socket at $WORK/bcp.sock (on a device an
# abstract one) and the TCP bridge on a port, with no bind given so the run
# proves the loopback default (engine/bcp.c, engine/bridge_net.c).
BRIDGE_PROPS="debug.vibe.bridge_port=$((20000 + $$ % 20000))"
HARNESS_PROPS="${HARNESS_PROPS:+$HARNESS_PROPS;}$BRIDGE_PROPS" \
HARNESS_GIT_HEAD="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)" \
HARNESS_LOG="$WORK/logcat.txt" HARNESS_OUT="$WORK/out" BERRRY_ASSERT_OFF_MAIN=1 \
  ASAN_OPTIONS="detect_leaks=0:abort_on_error=0" UBSAN_OPTIONS="print_stacktrace=1" \
  "$BIN" 2>"$WORK/stderr.txt"
rc=$?

# The D1 boot path, one cold start each (HARNESS_PHASE in harness.c):
#   normal     mode file says normal -> code and state from the private root
#   crashloop  3 recent unhealthy starts in the guard -> built-in rescue
#   loadfail   a Normal root whose code throws at load -> rescue
#   reset      from that rescue, "reset to shipped" untars a git archive
#              over the broken tree (moved aside) and restarts into it
#   healthy    BERRRY_BOOT_HEALTHY_MS after a clean load -> guard reset,
#              last-good commit recorded (the checkout's HEAD)
#   nostorage  Dev without the storage permission: rescue's Grant, then
#              the grant goes on into the code tree
#   idle       home swiped to page -1 on a touch-only phone, then at rest:
#              (almost) no frames
NHOME="$PRIV/berry-os"
mkdir -p "$NHOME/vibe/state" "$NHOME/vibe/data"
echo '{"onboarded":true}' > "$NHOME/vibe/data/settings.json"
ln -sfn "$ROOT/os" "$NHOME/os"
[ -d "$ROOT/vibe/fonts" ] && ln -sfn "$ROOT/vibe/fonts" "$NHOME/vibe/fonts"
phase() {
  HARNESS_PHASE="$1" HARNESS_LOG="$WORK/logcat-$1.txt" HARNESS_OUT="$WORK/out" \
    BERRRY_ASSERT_OFF_MAIN=1 BERRRY_BOOT_HEALTHY_MS="${2:-60000}" \
    ASAN_OPTIONS="detect_leaks=0:abort_on_error=0" UBSAN_OPTIONS="print_stacktrace=1" \
    "$BIN" 2>"$WORK/stderr-$1.txt" || rc=1
  cat "$WORK/stderr-$1.txt" >> "$WORK/stderr.txt"
  cat "$WORK/logcat-$1.txt" >> "$WORK/logcat.txt"
}
# check LABEL CMD...: ok/FAIL line, and a failure fails the run
check() { local what="$1"; shift; if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; rc=1; fi; }
NOW=$(date +%s)
echo normal > "$PRIV/mode"
rm -f "${PRIV:?}/boot-guard"
BERRRY_GUIDE_DIR="$ROOT" phase normal
for guide in CLAUDE.md AGENTS.md .agents/skills/berrry-app/SKILL.md; do
  check "guides: $guide written to a fresh Normal home" cmp -s "$ROOT/$guide" "$NHOME/$guide"
done
echo local > "$NHOME/CLAUDE.md"
printf 'start %s\nstart %s\nstart %s\n' "$NOW" "$NOW" "$NOW" > "$PRIV/boot-guard"
phase crashloop
rm -f "${PRIV:?}/boot-guard" "${NHOME:?}/os"
mkdir -p "$NHOME/os/lib"
echo 'throw new Error("harness: broken stdlib");' > "$NHOME/os/lib/_stdlib.js"
phase loadfail
# reset: Rescue's "reset to shipped" from a git archive (the APK's payload.tar)
git -C "$ROOT" archive --format=tar -o "$WORK/payload.tar" HEAD os
rm -f "${PRIV:?}/boot-guard"
# a newer APK: an unedited guide is updated, the user's edited CLAUDE.md is kept
GNEW="$WORK/guides-new"
mkdir -p "$GNEW/.agents/skills/berrry-app"
cp "$ROOT/CLAUDE.md" "$ROOT/.agents/skills/berrry-app/SKILL.md" "$GNEW/" 2>/dev/null
mv "$GNEW/SKILL.md" "$GNEW/.agents/skills/berrry-app/SKILL.md"
{ cat "$ROOT/AGENTS.md"; echo "newer"; } > "$GNEW/AGENTS.md"
BERRRY_GUIDE_DIR="$GNEW" BERRRY_PAYLOAD_TAR="$WORK/payload.tar" phase reset
check "guides: an edited CLAUDE.md survives reset and a newer APK" grep -qx local "$NHOME/CLAUDE.md"
check "guides: an unedited AGENTS.md follows a newer APK" cmp -s "$GNEW/AGENTS.md" "$NHOME/AGENTS.md"
echo dev > "$PRIV/mode"
rm -f "${PRIV:?}/boot-guard"
# a Dev home that is a git checkout gets no guides (its own are tracked)
mkdir -p "$WORK/.git"
BERRRY_GUIDE_DIR="$ROOT" phase healthy 400
check "guides: none written into a Dev git checkout" test ! -e "$WORK/CLAUDE.md" -a ! -e "$WORK/.agents"
rmdir "$WORK/.git"
rm -f "${PRIV:?}/boot-guard" "${PRIV:?}/storage-pending"
HARNESS_STORAGE=0 phase nostorage
HARNESS_HWKBD=0 phase idle
check "guides: an APK without guides creates nothing" test ! -e "$WORK/.agents"
# Terminal's shell files (pty_android_write_shell_files): ~/.bashrc carries
# the tracked-rc source line exactly once however many shells started, and
# $PREFIX/bin/claude is the stub that execs the tracked wrapper.
nrc=$(grep -c '# berrry-rc' "$WORK/.bashrc" 2>/dev/null)
if [ "$nrc" = 1 ] && grep -qx 'alias harness_old=1' "$WORK/.bashrc" && grep -q 'claude-node/claude' "$WORK/usr/bin/claude" 2>/dev/null; then
  echo "ok    shell files: ~/.bashrc sources the tracked rc once, claude stub written"
else
  echo "FAIL  shell files: berrry-rc lines in ~/.bashrc: ${nrc:-none}; claude stub: $(head -3 "$WORK/usr/bin/claude" 2>&1 | tr '\n' ' ')"
  rc=1
fi
set -e
if grep -qE "JS on the main thread|JS under (the layers|a host) lock|terminal work on the main thread" "$WORK/stderr.txt" "$WORK/logcat.txt" 2>/dev/null; then
  echo "FAIL  JS ran on main or under the layers lock:"
  grep -hE "JS on the main thread|JS under (the layers|a host) lock|terminal work on the main thread" "$WORK/stderr.txt" "$WORK/logcat.txt" | head -5
  rc=1
fi
if grep -qE "ERROR: AddressSanitizer|runtime error:" "$WORK/stderr.txt" "$WORK/logcat.txt" 2>/dev/null; then
  echo "FAIL  sanitizer report:"
  grep -hE -A12 "ERROR: AddressSanitizer|runtime error:" "$WORK/stderr.txt" "$WORK/logcat.txt" | head -40
  rc=1
fi
echo "work dir: $WORK (logcat.txt, out/*.png)"
exit $rc
