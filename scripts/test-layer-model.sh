#!/usr/bin/env bash
# Build and run the layer engine's portable half on the host (macOS or Linux):
# layer_model.c + layer_cpu.c + layer_gpu_none.c, no Android headers. Checks
# declare / animate / hit-test / liveness / page swipe on the software path.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
JNI="$ROOT/app/jni"
OUT="${TMPDIR:-/tmp}/layer_model_test"
${CC:-cc} -std=c11 -O2 -Wall -Wextra -Wno-unused-parameter -Wno-sign-compare -Werror \
    -o "$OUT" \
    "$JNI/tests/layer_model_test.c" \
    "$JNI/layer_model.c" "$JNI/layer_cpu.c" "$JNI/layer_gpu_none.c" \
    -lm -lpthread
"$OUT"
