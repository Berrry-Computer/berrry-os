#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
PROBE="${1:-native}"
INPUT_DURATION_MS="${2:-12000}"

mkdir -p "$ARTIFACT_DIR"

case "$PROBE" in
  native)
    BUILD="$ROOT/tools/kindle/build-berrry-native-hello.sh"
    BIN="$ARTIFACT_DIR/berrry-native-hello"
    REMOTE_BIN="/tmp/berrry-native-hello"
    OUT="/mnt/us/berrry-native-hello.txt"
    REPORT="/mnt/us/berrry-native-report.txt"
    RUN_CMD="'$REMOTE_BIN'"
    EXIT_LABEL="native"
    ;;
  fb|framebuffer)
    BUILD="$ROOT/tools/kindle/build-berrry-fb-hello.sh"
    BIN="$ARTIFACT_DIR/berrry-fb-hello"
    REMOTE_BIN="/tmp/berrry-fb-hello"
    OUT="/mnt/us/berrry-fb-hello.txt"
    REPORT="/mnt/us/berrry-fb-report.txt"
    RUN_CMD="'$REMOTE_BIN'"
    EXIT_LABEL="framebuffer"
    ;;
  input)
    BUILD="$ROOT/tools/kindle/build-berrry-input-hello.sh"
    BIN="$ARTIFACT_DIR/berrry-input-hello"
    REMOTE_BIN="/tmp/berrry-input-hello"
    OUT="/mnt/us/berrry-input-hello.txt"
    REPORT="/mnt/us/berrry-input-report.txt"
    RUN_CMD="'$REMOTE_BIN' /dev/input/event1 '$INPUT_DURATION_MS'"
    EXIT_LABEL="input"
    ;;
  *)
    echo "Usage: $0 [native|fb|input] [input_duration_ms]"
    exit 2
    ;;
esac

"$BUILD" >/dev/null
"$ROOT/tools/kindle/configure-usbnet-macos.sh" >/dev/null

scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$BIN" "$USER@$HOST:$REMOTE_BIN"

ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  "$USER@$HOST" \
  "set -eu
chmod 0755 '$REMOTE_BIN'
status=1
{
  echo 'Berrry USBNet $PROBE runner'
  date
  echo \"runner uid=\$(id -u) gid=\$(id -g)\"
  echo \"pwd=\$(pwd)\"
  echo 'remote_bin=$REMOTE_BIN'
  echo
  echo '== probe output =='
  if $RUN_CMD > '$OUT' 2>&1; then
    status=0
  else
    status=\$?
  fi
  cat '$OUT' 2>&1 || true
  echo
  echo '$EXIT_LABEL exit='\"\$status\"
} > '$REPORT' 2>&1
sync
if command -v eips >/dev/null 2>&1; then
  if [ \"\$status\" -eq 0 ]; then
    eips 2 2 'usbnet $PROBE ok'
  else
    eips 2 2 'usbnet $PROBE failed'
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

echo "Imported $(basename "$OUT") and $(basename "$REPORT")"
