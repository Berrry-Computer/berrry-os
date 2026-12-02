#!/bin/bash
# Mac reference run of the JS engine benchmark (hosts/ios/JSBench).
# Builds the CLI with QuickJS at -O0 (what the Debug iOS app ships), -Os (Release
# default) and -O2, then runs system JSC with full JIT, baseline-only, and JSC_useJIT=false.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
Q="${QUICKJS_DIR:-$ROOT/hosts/kindle/artifacts/quickjs-2026-06-04}"
[[ -f "$Q/quickjs.c" ]] || Q="${QUICKJS_DIR:?set QUICKJS_DIR to the quickjs-2026-06-04 tree}"
OUT="$ROOT/build/jsbench-mac"
mkdir -p "$OUT"
FX="$(bash "$ROOT/tools/ios/stage-js-bench.sh")"
SCALE="${SCALE:-1}"
for O in O0 Os O2; do
  clang -$O -fwrapv -D_GNU_SOURCE -DCONFIG_VERSION=\"2026-06-04\" -I"$Q" -w \
    "$ROOT/hosts/ios/JSBench/jsbench.c" "$ROOT/hosts/ios/JSBench/mac_main.c" \
    "$Q/quickjs.c" "$Q/libregexp.c" "$Q/libunicode.c" "$Q/cutils.c" "$Q/dtoa.c" \
    -framework JavaScriptCore -framework CoreFoundation -lm -o "$OUT/jsbench-$O"
done
"$OUT/jsbench-O0" "$FX" qjs mac-qjs-O0 "$SCALE"
"$OUT/jsbench-Os" "$FX" qjs mac-qjs-Os "$SCALE"
"$OUT/jsbench-O2" "$FX" qjs mac-qjs-O2 "$SCALE"
# JSC only JITs when the process has com.apple.security.cs.allow-jit (verified: the
# unsigned/ad-hoc CLI maps no JIT region and runs at interpreter speed).
cp "$OUT/jsbench-O2" "$OUT/jsbench-O2-jit"
codesign -f -s - -o runtime --entitlements "$ROOT/hosts/ios/JSBench/mac-jit.entitlements" "$OUT/jsbench-O2-jit" 2>/dev/null
"$OUT/jsbench-O2-jit" "$FX" jsc mac-jsc-jit "$SCALE"
JSC_useDFGJIT=false "$OUT/jsbench-O2-jit" "$FX" jsc mac-jsc-baseline-only "$SCALE"
JSC_useJIT=false "$OUT/jsbench-O2-jit" "$FX" jsc mac-jsc-useJIT-false "$SCALE"
"$OUT/jsbench-O2" "$FX" jsc mac-jsc-no-entitlement "$SCALE"
