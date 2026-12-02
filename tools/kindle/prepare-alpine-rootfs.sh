#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
. "$ROOT/tools/kindle/pins.sh"

ALPINE_VERSION="${ALPINE_VERSION:-3.24.1}"
ALPINE_BRANCH="${ALPINE_BRANCH:-v3.24}"
ALPINE_ARCH="${ALPINE_ARCH:-armv7}"
BASE_URL="${ALPINE_BASE_URL:-https://dl-cdn.alpinelinux.org/alpine}"
NAME="alpine-minirootfs-$ALPINE_VERSION-$ALPINE_ARCH.tar.gz"
URL="$BASE_URL/$ALPINE_BRANCH/releases/$ALPINE_ARCH/$NAME"

mkdir -p "$ARTIFACT_DIR"

if [ ! -f "$ARTIFACT_DIR/$NAME" ]; then
  curl -fsSL "$URL" -o "$ARTIFACT_DIR/$NAME"
fi

if [ ! -f "$ARTIFACT_DIR/$NAME.sha256" ]; then
  curl -fsSL "$URL.sha256" -o "$ARTIFACT_DIR/$NAME.sha256"
fi

(
  cd "$ARTIFACT_DIR"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c "$NAME.sha256"
  else
    shasum -a 256 -c "$NAME.sha256"
  fi
)

# The .sha256 above comes from the same server; the pin does not.
if [ "$ALPINE_ARCH" = armv7 ] && [ "$ALPINE_VERSION" = "$(pin_field alpine-minirootfs-armv7 2)" ]; then
  pin_verify "$NAME" "$ARTIFACT_DIR/$NAME" "$(pin_field alpine-minirootfs-armv7 3)"
fi

echo "$ARTIFACT_DIR/$NAME"
