#!/bin/bash
# Build tools/ios/wasix/netprobe.c, the WASIX socket test program used by
# hosts/ios/NativeTests/WasixSocketTests.m, with pinned wasi-sdk clang and a
# pinned wasix-libc sysroot (Wasmer's documented C toolchain for WASIX).
#
#   bash tools/ios/build-wasix-netprobe.sh      -> build/wasix/netprobe.wasm
#
# Set WASIX_CC=/path/to/clang to use another clang with the wasm backend.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
OUT="$ROOT/build/wasix"
mkdir -p "$OUT"

# fetch URL FILE SHA256: download once, always verify.
fetch() {
  if [[ ! -f "$OUT/$2" ]]; then
    curl -fsSL "$1" -o "$OUT/$2.tmp"
    mv "$OUT/$2.tmp" "$OUT/$2"
  fi
  echo "$3  $OUT/$2" | shasum -a 256 -c - >/dev/null
}

LIBC_TAG=v2026-07-30.1
fetch "https://github.com/wasix-org/wasix-libc/releases/download/$LIBC_TAG/sysroot.tar.gz" \
  "sysroot-$LIBC_TAG.tar.gz" 965a2ce5583e86fc4e3eddd02a5af75fd74796510c8aaa95ec69c56c57473c2d
SYSROOT="$OUT/sysroot-$LIBC_TAG/wasix-sysroot/sysroot"
if [[ ! -d "$SYSROOT" ]]; then
  mkdir -p "$OUT/sysroot-$LIBC_TAG"
  tar -xzf "$OUT/sysroot-$LIBC_TAG.tar.gz" -C "$OUT/sysroot-$LIBC_TAG"
fi

CC="${WASIX_CC:-}"
if [[ -z "$CC" ]]; then
  [[ "$(uname -sm)" == "Darwin arm64" ]] || { echo "set WASIX_CC (pinned wasi-sdk is arm64 macOS only)" >&2; exit 2; }
  SDK=wasi-sdk-34.0-arm64-macos
  fetch "https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-34/$SDK.tar.gz" \
    "$SDK.tar.gz" 9c59398106b417f8f14913380fdf0097a8cc0ff4af9eb3ce0065a859e88d49e9
  [[ -x "$OUT/$SDK/bin/clang" ]] || tar -xzf "$OUT/$SDK.tar.gz" -C "$OUT"
  CC="$OUT/$SDK/bin/clang"
fi
# wasm32-wasi (not -wasip1): the sysroot keeps its libraries under lib/wasm32-wasi.
# -matomics -mbulk-memory must match how wasix-libc was built: without them
# clang lowers the program's `errno` (a TLS variable) to address 0 while libc
# writes the real one, so every failing call reads errno 0. No -pthread: that
# makes the memory shared with passive data segments, which wasm3 cannot load.
"$CC" --target=wasm32-wasi -Wno-deprecated --sysroot="$SYSROOT" -O2 -matomics -mbulk-memory -o "$OUT/netprobe.wasm" tools/ios/wasix/netprobe.c
ls -l "$OUT/netprobe.wasm"
