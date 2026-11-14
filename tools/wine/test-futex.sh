#!/bin/sh
# Unit test for the futex table (engine/wine/berrry_wasm_atomics.c): wait /
# notify, not-equal, timeouts, many waiters, a ping-pong stress run. Also
# compiles a small shared-memory SIMD + atomic.wait module through the
# patched wasm2c (tools/wine/patches/), which is what the guest needs.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
W2C="$ROOT/build/third_party/wabt/wasm2c"
OUT="$ROOT/build/wine/futex-test"
mkdir -p "$OUT"
${CC:-cc} -O2 -Wall -pthread -I"$ROOT/engine/wine" -I"$W2C" \
  "$ROOT/tools/wine/test-futex.c" "$ROOT/engine/wine/berrry_wasm_atomics.c" -o "$OUT/test-futex"
"$OUT/test-futex"
WABT="$ROOT/build/third_party/wabt/out"
if [ -x "$WABT/wat2wasm" ]; then
  cat > "$OUT/t.wat" <<'WAT'
(module
  (memory (export "mem") 1 1 shared)
  (func (export "go") (param $a i32) (result i32)
    (v128.store (i32.const 64) (v128.load (local.get $a)))
    (v128.store (i32.const 80) (v128.load8_splat (local.get $a)))
    (v128.store (i32.const 96) (v128.load32_zero (local.get $a)))
    (v128.store (i32.const 112) (v128.load16_lane 3 (local.get $a) (v128.const i32x4 0 0 0 0)))
    (v128.store32_lane 2 (i32.const 128) (v128.load64_splat (local.get $a)))
    (v128.store (i32.const 144) (v128.load16x4_u (local.get $a)))
    (drop (memory.atomic.notify (i32.const 0) (i32.const 1)))
    (memory.atomic.wait32 (i32.const 0) (i32.const 5) (i64.const 0))))
WAT
  "$WABT/wat2wasm" --enable-threads "$OUT/t.wat" -o "$OUT/t.wasm"
  "$WABT/wasm2c" --enable-threads "$OUT/t.wasm" -o "$OUT/t.c" -n t
  ${CC:-cc} -O2 -c -Werror=incompatible-pointer-types -I"$W2C" -I"$ROOT/build/third_party/simde" \
    -I"$ROOT/engine/wine" -include "$ROOT/engine/wine/berrry_wasm_atomics.h" "$OUT/t.c" -o "$OUT/t.o"
  echo "shared SIMD module: compiles"
fi
