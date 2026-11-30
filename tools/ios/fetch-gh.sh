#!/bin/bash
# Fetch the pinned GitHub CLI (gh, MIT) release source into build/gh-src, the
# Go toolchain it needs into build/go-<version>, and apply the iOS embedding
# patch. Never vendored; build/ is git-ignored. The toolchain is private to
# this build (Homebrew's go is left alone).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
GH_VERSION=2.106.0
GH_DATE=2026-11-25  # the release date gh --version prints
GH_SHA256=ffbaa7f4ba49ca7755ad29c4c92ae28046a969c47476a2218e3ae30183f81346  # GitHub tag tarball
GH_URL="https://github.com/cli/cli/archive/refs/tags/v$GH_VERSION.tar.gz"
GO_VERSION=1.27.4
GO_SHA256=91a44a2b8a716600ad94a4f143e156116620db8828086a6e3602291be9bd0bb4  # darwin-arm64
GO_URL="https://go.dev/dl/go$GO_VERSION.darwin-arm64.tar.gz"
SOURCE="$ROOT/build/gh-src"
TARBALL="$ROOT/build/gh-$GH_VERSION.tar.gz"
GOROOT_DIR="$ROOT/build/go-$GO_VERSION"
GO_TARBALL="$ROOT/build/go$GO_VERSION.darwin-arm64.tar.gz"
PATCH="$ROOT/tools/ios/patches/gh-ios-embedded.patch"
mkdir -p "$ROOT/build"

fetch() { # url sha256 file
  if [[ ! -f "$3" ]] || ! echo "$2  $3" | shasum -a 256 -c - >/dev/null 2>&1; then
    curl -fsSL -o "$3.part" "$1"
    mv "$3.part" "$3"
  fi
  echo "$2  $3" | shasum -a 256 -c - >/dev/null || { echo "checksum mismatch: $3" >&2; exit 1; }
}

if [[ ! -x "$GOROOT_DIR/bin/go" ]]; then
  fetch "$GO_URL" "$GO_SHA256" "$GO_TARBALL"
  rm -rf "${GOROOT_DIR:?}.part"
  mkdir -p "$GOROOT_DIR.part"
  tar -xzf "$GO_TARBALL" -C "$GOROOT_DIR.part" --strip-components 1
  mv "$GOROOT_DIR.part" "$GOROOT_DIR"
fi

if [[ ! -f "$SOURCE/.berrry-version" || "$(cat "$SOURCE/.berrry-version")" != "$GH_VERSION" ]]; then
  fetch "$GH_URL" "$GH_SHA256" "$TARBALL"
  rm -rf "${SOURCE:?}"
  mkdir -p "$SOURCE"
  tar -xzf "$TARBALL" -C "$SOURCE" --strip-components 1
  git -C "$SOURCE" init -q
  git -C "$SOURCE" add -A >/dev/null
  git -C "$SOURCE" -c user.name=berrry -c user.email=berrry@localhost commit -q -m "gh $GH_VERSION"
  echo "$GH_VERSION" > "$SOURCE/.berrry-version"
fi
# Idempotent: apply once, verify on later runs.
if git -C "$SOURCE" apply --check "$PATCH" 2>/dev/null; then
  git -C "$SOURCE" apply "$PATCH"
elif ! git -C "$SOURCE" apply --check --reverse "$PATCH" 2>/dev/null; then
  echo "gh iOS patch neither applies nor is already applied; inspect $SOURCE." >&2
  exit 1
fi
printf '%s\n' "$GH_DATE" > "$SOURCE/.berrry-date"
