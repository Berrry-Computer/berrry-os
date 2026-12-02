#!/bin/bash
# Android run of the JS engine benchmark (hosts/ios/JSBench, same sources and
# workloads as the iPad/Mac runs) for architecture step 6 ("Android on QuickJS?").
#   tools/android/js-bench-android.sh [serial] [runs]   (serial default: $A142_SERIAL, tools/devices.env)
# Builds one aarch64 CLI (NDK clang, API 28) that links the libjsc.so the APK
# ships (third_party/jsc) and QuickJS (the pinned tree engine/ compiles) at -O2
# and -Os, pushes it plus libc++_shared.so and the fixtures to
# /data/local/tmp/jsbench, and runs every config RUNS times, one process each:
#   jsc-jit    JSC as the app gets it (JIT on)
#   jsc-nodfg  JSC_useDFGJIT=false (baseline JIT only)
#   jsc-nojit  JSC_useJIT=false (LLInt interpreter only)
#   qjs-O2 / qjs-Os
# Never installs an APK or touches com.vibe.os or /sdcard. Raw lines land in
# build/jsbench-android/<serial>.log; the summary is the median over runs of each
# run's median ms, plus VmHWM (process_peak_kb) in KB.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT/tools/devices.sh"
berrry_load_devices "$ROOT"
SERIAL="${1:-${A142_SERIAL:?pass a serial or set A142_SERIAL in tools/devices.env}}"
RUNS="${2:-5}"
NDK="${ANDROID_NDK:-$HOME/Library/Android/sdk/ndk/28.0.13004108}"
TC="$(echo "$NDK"/toolchains/llvm/prebuilt/*)"
CC="$TC/bin/aarch64-linux-android28-clang"
Q="$ROOT/hosts/kindle/artifacts/quickjs-2026-06-04"
[[ -f "$Q/quickjs.c" ]] || Q="${QUICKJS_DIR:?set QUICKJS_DIR to the quickjs-2026-06-04 tree}"
JSC="$ROOT/third_party/jsc"
[[ -f "$JSC/lib/arm64-v8a/libjsc.so" ]] || { echo "missing $JSC/lib/arm64-v8a/libjsc.so (scripts/setup-jsc.sh; a worktree symlinks third_party)"; exit 1; }
OUT="$ROOT/build/jsbench-android"
mkdir -p "$OUT"
FX="$(bash "$ROOT/tools/ios/stage-js-bench.sh" "$OUT/fixtures" | head -1)"
if [[ -z "${SKIP_BUILD:-}" ]]; then
  for O in O2 Os; do
    "$CC" -$O -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION=\"2026-06-04\" -I"$Q" -I"$JSC/include" -w \
      "$ROOT/hosts/ios/JSBench/jsbench.c" "$ROOT/hosts/ios/JSBench/mac_main.c" \
      "$Q/quickjs.c" "$Q/libregexp.c" "$Q/libunicode.c" "$Q/cutils.c" "$Q/dtoa.c" \
      -L"$JSC/lib/arm64-v8a" -ljsc -lm -o "$OUT/jsbench-$O"
  done
fi
[[ -n "${BUILD_ONLY:-}" ]] && exit 0
A=(adb -s "$SERIAL")
D=/data/local/tmp/jsbench
"${A[@]}" shell "mkdir -p $D/fx" </dev/null
"${A[@]}" push "$OUT/jsbench-O2" "$OUT/jsbench-Os" "$JSC/lib/arm64-v8a/libjsc.so" \
  "$TC/sysroot/usr/lib/aarch64-linux-android/libc++_shared.so" "$D/" >/dev/null </dev/null
"${A[@]}" push "$FX/." "$D/fx/" >/dev/null </dev/null
"${A[@]}" shell "chmod 755 $D/jsbench-O2 $D/jsbench-Os" </dev/null
LOG="$OUT/$SERIAL.log"
: > "$LOG"
run() { # label env binary engine
  "${A[@]}" shell "cd $D && $2 LD_LIBRARY_PATH=$D ./$3 $D/fx $4 $1" </dev/null | tr -d '\r' >> "$LOG"
}
for r in $(seq 1 "$RUNS"); do
  run jsc-jit   ""                    jsbench-O2 jsc
  run jsc-nodfg "JSC_useDFGJIT=false" jsbench-O2 jsc
  run jsc-nojit "JSC_useJIT=false"    jsbench-O2 jsc
  run qjs-O2    ""                    jsbench-O2 qjs
  run qjs-Os    ""                    jsbench-Os qjs
done
if grep JSBENCH_ERR "$LOG"; then exit 1; fi
"${A[@]}" shell "getprop ro.product.model; getprop ro.build.version.release" </dev/null | tr -d '\r' | paste -sd' ' -
node "$ROOT/tools/android/js-bench-summary.mjs" "$LOG"
