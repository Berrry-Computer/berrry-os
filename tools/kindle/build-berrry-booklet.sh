#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
FRAMEWORK_DIR="$ARTIFACT_DIR/kindle-framework"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
CONNECT_TIMEOUT="${KINDLE_USBNET_CONNECT_TIMEOUT:-5}"
KAF="$FRAMEWORK_DIR/kaf.jar"
SRC_DIR="$ROOT/tools/kindle/booklet/src"
BUILD_DIR="$ARTIFACT_DIR/berrry-booklet-build"
MANIFEST="$BUILD_DIR/MANIFEST.MF"
OUT="$ARTIFACT_DIR/BerrryBooklet.jar"

mkdir -p "$FRAMEWORK_DIR" "$BUILD_DIR"

if [ ! -s "$KAF" ]; then
  "$ROOT/tools/kindle/configure-usbnet-macos.sh" >/dev/null
  scp \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    -o ConnectTimeout="$CONNECT_TIMEOUT" \
    -o ConnectionAttempts=1 \
    -o ServerAliveInterval=5 \
    -o ServerAliveCountMax=1 \
    "$USER@$HOST:/opt/amazon/ebook/lib/kaf.jar" \
    "$KAF"
fi

rm -rf "$BUILD_DIR/classes"
mkdir -p "$BUILD_DIR/classes"

javac --release 8 \
  -Xlint:-options \
  -classpath "$KAF" \
  -d "$BUILD_DIR/classes" \
  "$SRC_DIR/com/berrry/os/booklet/BerrryBooklet.java"

{
  echo "Manifest-Version: 1.0"
  echo "Main-Class: com.berrry.os.booklet.BerrryBooklet"
  echo
} > "$MANIFEST"

jar cfm "$OUT" "$MANIFEST" -C "$BUILD_DIR/classes" .

echo "$OUT"
