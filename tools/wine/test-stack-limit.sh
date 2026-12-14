#!/bin/sh
# Native stack overflow under -DWASM_RT_STACK_LIMIT_CHECK=1
# (tools/wine/patches/wabt-stack-limit.patch): unbounded recursion in a wasm
# module (test-stack-limit.wat) must trap cleanly, on the main thread, on a
# 512 KB pthread and with two threads in one instance (test-stack-limit.c).
# Built with the stack-limit check under the bounds and mask memory checks,
# and once with wasm2c's stock depth counter for comparison (it traps a
# legitimate 10000-deep recursion at WASM_RT_MAX_CALL_STACK_DEPTH).
# Needs the patched wabt (tools/wine/build-wine.sh builds it).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
TP="$ROOT/build/third_party"
W2C="$TP/wabt/wasm2c"
WABT="$TP/wabt/out"
OUT="$ROOT/build/wine/stack-limit-test"
case " $(cat "$TP/wabt/.berrry-patches" 2>/dev/null) " in
  *" wabt-stack-limit "*) ;;
  *) echo "wasm2c lacks wabt-stack-limit.patch: run tools/wine/build-wine.sh first" >&2; exit 1 ;;
esac
mkdir -p "$OUT"
"$WABT/wat2wasm" "$ROOT/tools/wine/test-stack-limit.wat" -o "$OUT/sl.wasm"
"$WABT/wasm2c" "$OUT/sl.wasm" -o "$OUT/sl.c" -n sl
MODES="bounds-sl mask-sl bounds-counter"
[ "$(getconf LONG_BIT)" = 64 ] || MODES="bounds-sl bounds-counter"
rc=0
for m in $MODES; do
  case "$m" in
    bounds-sl) CF="-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1 -DWASM_RT_STACK_LIMIT_CHECK=1" ;;
    mask-sl) CF="-DWASM_RT_MEMCHECK_MASK=1 -DWASM_RT_MEM_MASK_SOURCE=1 -DWASM_RT_STACK_LIMIT_CHECK=1" ;;
    bounds-counter) CF="-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1" ;;
  esac
  echo "== $m ($CF)"
  # shellcheck disable=SC2086
  ${CC:-cc} -O2 -Wall -Wno-unused-function -pthread $CF -I"$OUT" -I"$W2C" -I"$TP/simde" \
    "$ROOT/tools/wine/test-stack-limit.c" "$OUT/sl.c" "$W2C/wasm-rt-impl.c" "$W2C/wasm-rt-mem-impl.c" \
    -lm -o "$OUT/test-$m"
  "$OUT/test-$m" || rc=1
done
exit $rc
