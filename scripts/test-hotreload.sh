#!/bin/bash
# test-hotreload.sh — regression test for inotify watch management.
#
# Guards the bug where a NEW widget directory never hot-reloaded: watches were
# installed once at hotreload_init, so `mkdir apps/tools/foo@full/` followed by
# writing index.js inside it produced no inotify event at all and the widget
# stayed invisible with no error. Also guards the watch-slot leak that the fix
# for that introduced (deleted dirs left stale WatchEntry rows).
#
# Compiles hosts/android/jni/hotreload.c against a harness and runs it on the device
# against real inotify — it needs a Linux kernel, so it cannot run on macOS.
# It does NOT touch the installed app: the binary runs from /data/local/tmp
# with its own scratch directory.
#
# Usage:
#   bash scripts/test-hotreload.sh              # build + run on device via adb
#   bash scripts/test-hotreload.sh --on-device  # already on the phone
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/hosts/android/jni/hotreload.c"
TEST="$ROOT/hosts/android/jni/tests/hotreload_test.c"
SCRATCH="/data/local/tmp/hrtest-$$"

if [ "$1" = "--on-device" ]; then
    BIN="/data/local/tmp/hotreload_test"
    cc -I"$ROOT/hosts/android/jni" -Wall -o "$BIN" "$TEST" "$SRC" -llog
    exec "$BIN" "$SCRATCH"
fi

NDK="${NDK:-$HOME/Library/Android/sdk/ndk/28.0.13004108}"
HOST="$(uname | tr 'A-Z' 'a-z')-x86_64"
CC="$NDK/toolchains/llvm/prebuilt/$HOST/bin/aarch64-linux-android28-clang"

if [ ! -x "$CC" ]; then
    echo "NDK clang not found at $CC" >&2
    echo "Set NDK=/path/to/ndk, or run with --on-device." >&2
    exit 2
fi

OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

echo "-> building aarch64 test binary"
"$CC" -I"$ROOT/hosts/android/jni" -Wall -o "$OUT/hotreload_test" "$TEST" "$SRC" -llog

echo "-> pushing to device"
adb push -q "$OUT/hotreload_test" /data/local/tmp/ >/dev/null
adb shell chmod 755 /data/local/tmp/hotreload_test

echo "-> running"
adb shell /data/local/tmp/hotreload_test "$SCRATCH"
