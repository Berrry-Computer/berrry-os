#!/bin/bash
# Fetch ios-linuxkit (an iSH fork: AArch64 Linux user mode with a no-JIT
# interpreter, GPLv3 with parts GPLv2) at a pinned revision into
# build/linuxkit-src and apply tools/ios/patches/linuxkit/*.patch.
# Only the BERRRY_LINUXKIT=1 flavor uses it (docs/ios-berrry-os.md, "Linux
# guest (GPL flavor)"). Never vendored: build/ is git-ignored, and the default
# MIT build never runs this script.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LINUXKIT_URL=https://github.com/rcarmo/ios-linuxkit
LINUXKIT_REV=d23ae89c0c3302e175879d20bbcc4136ff16021d  # 2.6.1 (build 828)
SOURCE="$ROOT/build/linuxkit-src"
PATCHES="$ROOT/tools/ios/patches/linuxkit"
STAMP="$( { echo "$LINUXKIT_REV"; cat "$PATCHES"/*.patch; } | shasum -a 256 | cut -d' ' -f1)"

if [[ -f "$SOURCE/.berrry-stamp" && "$(cat "$SOURCE/.berrry-stamp")" == "$STAMP" ]]; then
  echo "linuxkit source is up to date"
  exit 0
fi
if [[ ! -d "$SOURCE/.git" ]]; then
  rm -rf "${SOURCE:?}.part"
  git clone --quiet --no-checkout "$LINUXKIT_URL" "$SOURCE.part"
  mv "$SOURCE.part" "$SOURCE"
fi
git -C "$SOURCE" fetch --quiet origin "$LINUXKIT_REV" 2>/dev/null || git -C "$SOURCE" fetch --quiet origin
git -C "$SOURCE" checkout --quiet --force "$LINUXKIT_REV"
git -C "$SOURCE" clean -fdq -e /build-ios
[[ "$(git -C "$SOURCE" rev-parse HEAD)" == "$LINUXKIT_REV" ]] || { echo "linuxkit: not at $LINUXKIT_REV" >&2; exit 1; }
for patch in "$PATCHES"/*.patch; do
  git -C "$SOURCE" apply "$patch"
done
echo "$STAMP" > "$SOURCE/.berrry-stamp"
echo "linuxkit $LINUXKIT_REV + $(ls "$PATCHES"/*.patch | wc -l | tr -d ' ') patch(es) in $SOURCE"
