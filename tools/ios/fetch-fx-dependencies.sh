#!/bin/bash
# Fetch only missing inputs; never reset the shared Kindle Fx checkout.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ARTIFACTS="$ROOT/hosts/kindle/artifacts"
FX_SOURCE="$ARTIFACTS/fx-src"
FX_REV=1da8221cafc4df7893d5afd78ede6b93f1413837
ZIG_NAME=zig-aarch64-macos-0.17.1
ZIG_SHA=75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d
if [[ "$(uname -s):$(uname -m)" != Darwin:arm64 ]]; then
  echo 'The current iOS Fx build requires an Apple Silicon Mac.' >&2
  exit 1
fi
mkdir -p "$ARTIFACTS"
if [[ ! -d "$FX_SOURCE" ]]; then
  git clone --filter=blob:none --no-checkout https://github.com/vercel-labs/fx.git "$FX_SOURCE"
  git -C "$FX_SOURCE" checkout --detach "$FX_REV"
fi
if [[ "$(git -C "$FX_SOURCE" rev-parse HEAD)" != "$FX_REV" ]]; then
  echo 'Shared Fx checkout is not at the pinned revision; leaving it unchanged.' >&2
  exit 1
fi
if [[ ! -x "$ARTIFACTS/$ZIG_NAME/zig" ]]; then
  # Keep failed downloads for diagnosis; install only after checksum validation.
  FETCH_DIR="$(mktemp -d "$ARTIFACTS/ios-zig-fetch.XXXXXX")"
  curl --fail --location --retry 3 "https://ziglang.org/download/0.17.1/$ZIG_NAME.tar.xz" -o "$FETCH_DIR/zig.tar.xz"
  ACTUAL_SHA="$(shasum -a 256 "$FETCH_DIR/zig.tar.xz" | awk '{print $1}')"
  [[ "$ACTUAL_SHA" == "$ZIG_SHA" ]] || { echo 'Zig archive checksum mismatch' >&2; exit 1; }
  tar -xf "$FETCH_DIR/zig.tar.xz" -C "$FETCH_DIR"
  [[ ! -e "$ARTIFACTS/$ZIG_NAME" ]] || { echo 'Incomplete Zig installation already exists; leaving it unchanged.' >&2; exit 1; }
  mv "$FETCH_DIR/$ZIG_NAME" "$ARTIFACTS/$ZIG_NAME"
fi
[[ "$("$ARTIFACTS/$ZIG_NAME/zig" version)" == 0.17.1 ]]
