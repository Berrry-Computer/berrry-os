#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/vibe-input-hold.XXXXXX")
trap 'rm -rf "$TMP"' EXIT HUP INT TERM

clang -std=c11 -D_DARWIN_C_SOURCE \
  -I"$ROOT/hosts/android/jni" \
  -idirafter "$ROOT/hosts/android/sysroot/usr/include" \
  "$ROOT/hosts/android/jni/input.c" \
  "$ROOT/testbed/input_hold_test.c" \
  -o "$TMP/input-hold-test"

"$TMP/input-hold-test"
