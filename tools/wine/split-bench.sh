#!/bin/sh
# Benchmark compiling the wasm2c guest as N translation units
# (docs/wine-split-build.md). Writes only under OUTDIR; never touches build/.
#
#   tools/wine/split-bench.sh OUTDIR TARGET OPT N [N...]
#     TARGET  ios | mac | android | host   (flags as tools/wine/build-wine-*.sh
#             and hosts/android/jni/Android.mk pass them)
#     OPT     -O2 | -O1 | ...
#     N       1 = today's single wa.c; >1 = wasm2c --num-outputs N, compiled
#             with N jobs (JOBS=K overrides the job count)
#   env: WASM (guest .wasm), W2C_BIN (patched wasm2c), TP (build/third_party),
#        QJS_DIR, CCX (a compiler command that replaces the target's, e.g.
#        "zig cc -target aarch64-macos"), KEEP=1 keeps the .o files.
#
# Per N it prints one line:
#   target opt N jobs wasm2c_s wall_s cpu_s maxrss_mb sumrss_mb obj_kb slowest_s load1
# cpu_s = user+sys of every compiler process; maxrss = the largest one;
# sumrss = the sum over the N processes (an upper bound on the peak when
# all N run at once); slowest_s = the longest single file (the floor on wall).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
MAIN="${MAIN_ROOT:-$ROOT}"
OUTDIR="$1"; TARGET="$2"; OPT="$3"; shift 3
TP="${TP:-$MAIN/build/third_party}"
W2C_BIN="${W2C_BIN:-$TP/wabt/out/wasm2c}"
QJS_DIR="${QJS_DIR:-$(ls -d "$MAIN"/hosts/kindle/artifacts/quickjs-*/ | head -1)}"
[ -n "${WASM:-}" ] || { . "$ROOT/tools/wine/wine-assembly.lock"; WASM="$MAIN/build/wine/cache/$WINE_WASM_SHA256.wasm"; }
NDK="${ANDROID_NDK_HOME:-$HOME/Library/Android/sdk/ndk/28.0.13004108}"
case "$TARGET" in
  ios) SDK="$(xcrun --sdk iphoneos --show-sdk-path)"
       CC="xcrun --sdk iphoneos clang -target arm64-apple-ios16.0 -isysroot $SDK"
       XF="-DWASM_RT_MEMCHECK_BOUNDS_CHECK=1" ;;
  mac) CC="xcrun clang -target arm64-apple-macos14.0"; XF="" ;;
  android) CC="$(ls "$NDK"/toolchains/llvm/prebuilt/*/bin/clang | head -1) --target=aarch64-none-linux-android27 -fPIC"
       XF="-w -fvisibility=hidden -DWASM_RT_MEMCHECK_BOUNDS_CHECK=1" ;;
  host) CC="cc"; XF="" ;;
  *) echo "TARGET: ios|mac|android|host" >&2; exit 2 ;;
esac
[ -n "${CCX:-}" ] && CC="$CCX"
W2C="$TP/wabt/wasm2c"
INC="-I$W2C -I$TP/simde -I$ROOT/engine/wine -I$QJS_DIR"
now() { perl -MTime::HiRes=time -e 'printf "%.2f\n", time'; }
for N in "$@"; do
  D="$OUTDIR/n$N"
  J="${JOBS:-$N}"
  mkdir -p "$D"
  t0=$(now)
  if [ ! -f "$D/.done" ]; then
    if [ "$N" = 1 ]; then
      "$W2C_BIN" --enable-threads "$WASM" -o "$D/wa.c" -n wa
    else
      "$W2C_BIN" --enable-threads --num-outputs="$N" "$WASM" -o "$D/wa.c" -n wa
    fi
    touch "$D/.done"
  fi
  t1=$(now)
  O="$D/obj$OPT-$TARGET${CCX:+-x}"
  rm -rf "$O"; mkdir -p "$O"
  ls "$D"/*.c > "$O/srcs"
  t2=$(now)
  # shellcheck disable=SC2016
  xargs -P "$J" -I{} sh -c 'f="$1"; b=$(basename "$f" .c); shift
    /usr/bin/time -l "$@" -c "$f" -o "'"$O"'/$b.o" 2> "'"$O"'/$b.time" >/dev/null ||
      { tail -5 "'"$O"'/$b.time" >&2; exit 255; }' _ {} \
    $CC $OPT $XF $INC -I"$D" -include "$ROOT/engine/wine/berrry_wasm_atomics.h" -w < "$O/srcs"
  t3=$(now)
  load1=$(sysctl -n vm.loadavg | awk '{print $2}')
  awk -v target="$TARGET${CCX:+-x}" -v opt="$OPT" -v n="$N" -v jobs="$J" \
      -v w2c="$(echo "$t1 - $t0" | bc)" -v wall="$(echo "$t3 - $t2" | bc)" -v load1="$load1" \
      -v objkb="$(du -k "$O"/*.o | awk '{s+=$1} END {print s}')" '
    / real / { r=$1; u=$3; s=$5; cpu+=u+s; if (r>slow) slow=r }
    /maximum resident set size/ { m=$1/1048576; sum+=m; if (m>max) max=m }
    END { printf "%s %s %s %s %.1f %.1f %.1f %.0f %.0f %d %.1f %s\n", target, opt, n, jobs, w2c, wall, cpu, max, sum, objkb, slow, load1 }
  ' "$O"/*.time
  [ "${KEEP:-0}" = 1 ] || rm -f "$O"/*.o
done
