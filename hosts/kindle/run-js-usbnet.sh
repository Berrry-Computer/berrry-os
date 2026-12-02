#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
TARGET="${1:-clock-app}"

case "$TARGET" in
  stopwatch|app.stopwatch)
    WIDGET="$ARTIFACT_DIR/berrry-js-stopwatch.js"
    FORMAT_ARG=""
    ;;
  clock-app|app.clock)
    WIDGET="$ARTIFACT_DIR/berrry-js-clock-app.js"
    FORMAT_ARG=""
    ;;
  clock|display.clock)
    WIDGET="$ARTIFACT_DIR/berrry-js-clock.js"
    FORMAT_ARG="--format 24h"
    ;;
  date|display.date)
    WIDGET="$ARTIFACT_DIR/berrry-js-date.js"
    FORMAT_ARG="--format long"
    ;;
  *.js)
    WIDGET="$TARGET"
    FORMAT_ARG="${BERRRY_JS_FORMAT:+--format $BERRRY_JS_FORMAT}"
    ;;
  *)
    echo "Usage: $0 [clock-app|stopwatch|clock|date|path/to/index.js]"
    exit 2
    ;;
esac

mkdir -p "$ARTIFACT_DIR"
"$ROOT/hosts/kindle/build-berrry-js-runner.sh" >/dev/null
"$ROOT/hosts/kindle/configure-usbnet-macos.sh" >/dev/null

scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$ARTIFACT_DIR/berrry-js-runner" \
  "$ARTIFACT_DIR/berrry-js-stdlib.js" \
  "$ARTIFACT_DIR/_android.js" \
  "$WIDGET" \
  "$USER@$HOST:/tmp/"

REMOTE_WIDGET="/tmp/$(basename "$WIDGET")"
REMOTE_STDLIB="/tmp/berrry-js-stdlib.js"
REMOTE_BIN="/tmp/berrry-js-runner"
OUT="/mnt/us/berrry-js-hello.txt"
REPORT="/mnt/us/berrry-js-report.txt"
PGM="/mnt/us/berrry-js-last.pgm"

ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$USER@$HOST" \
  "set -eu
chmod 0755 '$REMOTE_BIN'
status=1
{
  echo 'Berrry USBNet JS runner'
  date
  echo \"runner uid=\$(id -u) gid=\$(id -g)\"
  echo 'target=$TARGET'
  echo 'remote_widget=$REMOTE_WIDGET'
  echo
  echo '== js output =='
  if '$REMOTE_BIN' --stdlib '$REMOTE_STDLIB' --out-pgm '$PGM' $FORMAT_ARG '$REMOTE_WIDGET' > '$OUT' 2>&1; then
    status=0
  else
    status=\$?
  fi
  cat '$OUT' 2>&1 || true
  echo
  echo 'js exit='\"\$status\"
} > '$REPORT' 2>&1
sync
if command -v eips >/dev/null 2>&1; then
  if [ \"\$status\" -eq 0 ]; then
    eips ''
    eips 2 2 'berrry js ok'
    eips 2 4 'target $TARGET'
  else
    eips -c
    eips 2 2 'berrry js failed'
  fi
fi
exit \"\$status\""

scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$USER@$HOST:$OUT" "$ARTIFACT_DIR/"
scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$USER@$HOST:$REPORT" "$ARTIFACT_DIR/"
scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$USER@$HOST:$PGM" "$ARTIFACT_DIR/" 2>/dev/null || true

echo "Imported berrry-js-hello.txt, berrry-js-report.txt, and berrry-js-last.pgm when present"
