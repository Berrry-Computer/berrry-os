#!/usr/bin/env bash
# Build and run the layer engine's portable half on the host (macOS or Linux):
# engine/layers/{layer_model,layer_cpu,layer_gpu_none}.c, no Android headers.
# The same files are compiled into Android (app/jni/Android.mk) and the
# QuickJS engine (Kindle, iOS). Checks declare / animate / hit-test /
# liveness / page swipe on the software path, the INK cadence, and the
# damage-limited composite == full redraw fuzz.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LAYERS="$ROOT/engine/layers"
OUT="${TMPDIR:-/tmp}/layer_model_test"
${CC:-cc} -std=c11 -O2 -Wall -Wextra -Wno-unused-parameter -Wno-sign-compare -Werror \
    -I "$LAYERS" -o "$OUT" \
    "$LAYERS/tests/layer_model_test.c" \
    "$LAYERS/layer_model.c" "$LAYERS/layer_cpu.c" "$LAYERS/layer_gpu_none.c" \
    -lm -lpthread
"$OUT"
