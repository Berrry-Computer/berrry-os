#!/bin/bash
# Fetch the pinned ripgrep release source (MIT OR Unlicense) into
# build/ripgrep-src and apply the iOS embedding patch. Never vendored; build/
# is git-ignored. The same release is bundled as wasi-bin/rg.wasm.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RG_VERSION=15.2.0
RG_SHA256=7605249d3eb0d5f170e3414498e3344e26b1e7a147aec518b57090b80036a562  # GitHub tag tarball
RG_URL="https://github.com/BurntSushi/ripgrep/archive/refs/tags/$RG_VERSION.tar.gz"
SOURCE="$ROOT/build/ripgrep-src"
TARBALL="$ROOT/build/ripgrep-$RG_VERSION.tar.gz"
PATCH="$ROOT/tools/ios/patches/ripgrep-ios-embedded.patch"
mkdir -p "$ROOT/build"
if [[ ! -f "$SOURCE/.berrry-version" || "$(cat "$SOURCE/.berrry-version")" != "$RG_VERSION" ]]; then
  if [[ ! -f "$TARBALL" ]] || ! echo "$RG_SHA256  $TARBALL" | shasum -a 256 -c - >/dev/null 2>&1; then
    curl -fsSL -o "$TARBALL.part" "$RG_URL"
    mv "$TARBALL.part" "$TARBALL"
  fi
  echo "$RG_SHA256  $TARBALL" | shasum -a 256 -c - >/dev/null \
    || { echo "ripgrep $RG_VERSION tarball checksum mismatch: $TARBALL" >&2; exit 1; }
  rm -rf "${SOURCE:?}"
  mkdir -p "$SOURCE"
  tar -xzf "$TARBALL" -C "$SOURCE" --strip-components 1
  # Its own repository, so `git apply` works on paths relative to the source.
  git -C "$SOURCE" init -q
  git -C "$SOURCE" add -A >/dev/null
  git -C "$SOURCE" -c user.name=berrry -c user.email=berrry@localhost commit -q -m "ripgrep $RG_VERSION"
  echo "$RG_VERSION" > "$SOURCE/.berrry-version"
fi
# Idempotent: apply once, verify on later runs.
if git -C "$SOURCE" apply --check "$PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply "$PATCH"
elif ! git -C "$SOURCE" apply --check --reverse "$PATCH" 2>/dev/null; then
  echo "ripgrep iOS patch neither applies nor is already applied; inspect $SOURCE." >&2
  exit 1
fi
