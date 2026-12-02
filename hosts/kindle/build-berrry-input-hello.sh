#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
SRC="$ROOT/hosts/kindle/berrry-input-hello.c"
RUNNER_SRC="$ROOT/hosts/kindle/berrry-input-run.sh"
OUT="$ARTIFACT_DIR/berrry-input-hello"
RUNNER_OUT="$ARTIFACT_DIR/berrry-input-run.sh"

mkdir -p "$ARTIFACT_DIR"

zig cc \
  -target arm-linux-musleabi \
  -mcpu=cortex_a53 \
  -mfloat-abi=soft \
  -O0 \
  -static \
  -s \
  "$SRC" \
  -o "$OUT"

cp "$RUNNER_SRC" "$RUNNER_OUT"
chmod +x "$OUT" "$RUNNER_OUT"

if command -v file >/dev/null 2>&1; then
  file "$OUT"
else
  echo "$OUT"
fi
