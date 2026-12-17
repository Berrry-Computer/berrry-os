#!/bin/sh
# Build the pinned guest wasm from wine-assembly source, for a lock whose
# WINE_WASM_URL is a file:// path (a guest newer than any deployed
# berrry.app version):
#
#   tools/wine/build-guest-wasm.sh
#   WINE_ASSEMBLY_REPO=/path/to/wine-assembly tools/wine/build-guest-wasm.sh
#
# Clones WINE_ASSEMBLY_REPO (default: wine-assembly's GitHub remote; a local
# checkout is faster and needs no network) into build/wa-<WINE_ASSEMBLY_REV>,
# checks out the lock's revision, runs its own `bash tools/build.sh`, and
# checks the compat wasm against WINE_WASM_SHA256. tools/wine/build-wine.sh
# then finds it at the lock's file:// URL. Needs node (wine-assembly's
# build is JS); takes a few minutes.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
. "$ROOT/tools/wine/wine-assembly.lock"
REV="${WINE_ASSEMBLY_REV:?the lock names no WINE_ASSEMBLY_REV}"
REPO="${WINE_ASSEMBLY_REPO:-git@github.com:vgrichina/berrry-wine.git}"
# WINE_ASSEMBLY_PATCHES: files under tools/wine/patches/, applied in order on
# top of the revision; WINE_ASSEMBLY_TAG keeps that build in its own directory.
DIR="$ROOT/build/wa-$REV${WINE_ASSEMBLY_TAG:-}"
NAME="${DIR##*/}"
OUTW="$DIR/build/wine-assembly.compat.wasm"
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1
}
if [ -f "$OUTW" ] && [ "$(sha256 "$OUTW")" = "$WINE_WASM_SHA256" ]; then echo "$OUTW"; exit 0; fi
if [ ! -d "$DIR/.git" ]; then
  echo "[wine] cloning $REPO -> build/$NAME" >&2
  git clone --quiet --no-checkout "$REPO" "$DIR" >&2
fi
if [ -n "${WINE_ASSEMBLY_PATCHES:-}" ]; then
  # this clone is ours alone: start from the clean revision each time
  git -C "$DIR" checkout --quiet --force --detach "$REV" >&2
  for p in $WINE_ASSEMBLY_PATCHES; do
    git -C "$DIR" apply "$ROOT/tools/wine/patches/$p" >&2
  done
  # a patch may add an API: the generated tables must match before build.sh
  ( cd "$DIR" && node tools/gen_dispatch.js && node tools/gen_api_table.js && node tools/gen-kernel32-image.js ) >&2
else
  git -C "$DIR" checkout --quiet --detach "$REV" >&2
fi
echo "[wine] building wine-assembly $REV (log: build/$NAME-build.log)" >&2
# A patched tree only compiles: build.sh's other steps are wine-assembly's own
# review gates (hashes of reviewed files), which a local patch always trips.
build() {
  if [ -n "${WINE_ASSEMBLY_PATCHES:-}" ]; then node --max-old-space-size=384 --max-semi-space-size=8 tools/build-compile-wat.js
  else bash tools/build.sh; fi
}
( cd "$DIR" && build ) >"$ROOT/build/$NAME-build.log" 2>&1 ||
  { echo "[wine] wine-assembly build failed: build/$NAME-build.log" >&2; exit 1; }
got="$(sha256 "$OUTW")"
[ "$got" = "$WINE_WASM_SHA256" ] ||
  { echo "[wine] $OUTW is $got, the lock says $WINE_WASM_SHA256" >&2; exit 1; }
echo "$OUTW"
