#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
WASM3_REV=28ecb9af6d2040e474a70f7cb7f43666740141fb
FX_REV=14f00f6be246789496f987317cc5af28b81aad16
FX_SOURCE="$ROOT/hosts/kindle/artifacts/fx-src"
FX_ZIG="$ROOT/hosts/kindle/artifacts/zig-aarch64-macos-0.16.0/zig"
if [[ ! -x "$FX_ZIG" || ! -d "$FX_SOURCE" ]]; then
  echo 'First fetch the pinned Fx source and Zig with hosts/kindle/build-fx-armv7.sh fetch.' >&2
  exit 1
fi
[[ "$(git -C "$FX_SOURCE" rev-parse HEAD)" == "$FX_REV" ]]
[[ "$("$FX_ZIG" version)" == 0.16.0 ]]
if [[ ! -d build/wasm3/.git ]]; then
  git clone https://github.com/wasm3/wasm3.git build/wasm3
  git -C build/wasm3 checkout --detach "$WASM3_REV"
fi
[[ "$(git -C build/wasm3 rev-parse HEAD)" == "$WASM3_REV" ]]
cmake -S build/wasm3 -B build/wasm3-build -DBUILD_WASI=simple -DBUILD_NATIVE=OFF
cmake --build build/wasm3-build -j 4
(
  cd "$FX_SOURCE"
  "$FX_ZIG" build fx-term-wasm -Dwasm-surface=term -Doptimize=ReleaseSmall --prefix "$ROOT/build/ios-fx"
)
clang -O2 -Ibuild/wasm3/source tools/ios/probe-fx-wasm.c \
  build/wasm3-build/source/libm3.a -o build/probe-fx-wasm
build/probe-fx-wasm build/ios-fx/bin/fx-term.wasm
node -e 'const fs=require("fs");const m=new WebAssembly.Module(fs.readFileSync(process.argv[1]));console.log(JSON.stringify(WebAssembly.Module.imports(m),null,2))' \
  build/ios-fx/bin/fx-term.wasm > build/ios-fx-imports.json
