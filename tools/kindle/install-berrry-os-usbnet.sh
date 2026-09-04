#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
CONNECT_TIMEOUT="${KINDLE_USBNET_CONNECT_TIMEOUT:-5}"
TARGET="${1:-clock-app}"

if [ "$TARGET" = "--install-only" ]; then
  RUN_AFTER_INSTALL=0
  TARGET="clock-app"
else
  RUN_AFTER_INSTALL=1
fi

case "$TARGET" in
  home|app.home|app.home.launcher)
    STATE_KEY="home"
    ;;
  notes|app.notes)
    STATE_KEY="notes"
    ;;
  clock-app|app.clock)
    STATE_KEY="clock-app"
    ;;
  stopwatch|app.stopwatch)
    STATE_KEY="stopwatch"
    ;;
  files|app.files)
    STATE_KEY="files"
    ;;
  bench|kindle-bench|app.kindle_bench)
    STATE_KEY="kindle-bench"
    ;;
  terminal|app.terminal)
    STATE_KEY="terminal"
    ;;
  codex|terminal-codex|app.codex)
    STATE_KEY="terminal-codex"
    ;;
  claude|terminal-claude|app.claude)
    STATE_KEY="terminal-claude"
    ;;
  fx|terminal-fx|app.fx)
    STATE_KEY="terminal-fx"
    ;;
  clock|display.clock)
    STATE_KEY="clock"
    ;;
  date|display.date)
    STATE_KEY="date"
    ;;
  *)
    echo "Usage: $0 [--install-only|home|notes|clock-app|stopwatch|files|bench|terminal|codex|claude|fx|clock|date]"
    exit 2
    ;;
esac

REMOTE_CMD="/mnt/us/extensions/berrry-os/bin/berrry-os.sh '$TARGET'"
if [ -n "${BERRRY_OS_HIT:-}" ]; then
  case "$BERRRY_OS_HIT" in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_:-]*)
      echo "invalid BERRRY_OS_HIT=$BERRRY_OS_HIT" >&2
      exit 2
      ;;
  esac
  REMOTE_CMD="BERRRY_OS_HIT=$BERRRY_OS_HIT $REMOTE_CMD"
fi
if [ -n "${BERRRY_OS_HIT_SEQ:-}" ]; then
  case "$BERRRY_OS_HIT_SEQ" in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_:,.-]*)
      echo "invalid BERRRY_OS_HIT_SEQ=$BERRRY_OS_HIT_SEQ" >&2
      exit 2
      ;;
  esac
  REMOTE_CMD="BERRRY_OS_HIT_SEQ=$BERRRY_OS_HIT_SEQ $REMOTE_CMD"
fi
if [ -n "${BERRRY_OS_TAP:-}" ]; then
  case "$BERRRY_OS_TAP" in
    *[!0123456789,]*|*,*,*|,*|*,)
      echo "invalid BERRRY_OS_TAP=$BERRRY_OS_TAP" >&2
      exit 2
      ;;
  esac
  REMOTE_CMD="BERRRY_OS_TAP=$BERRRY_OS_TAP $REMOTE_CMD"
fi
if [ -n "${BERRRY_OS_HOLD:-}" ]; then
  case "$BERRRY_OS_HOLD" in
    *[!0123456789,]*|*,*,*|,*|*,)
      echo "invalid BERRRY_OS_HOLD=$BERRRY_OS_HOLD" >&2
      exit 2
      ;;
  esac
  REMOTE_CMD="BERRRY_OS_HOLD=$BERRRY_OS_HOLD $REMOTE_CMD"
fi
if [ -n "${BERRRY_OS_HOLD_MS:-}" ]; then
  case "$BERRRY_OS_HOLD_MS" in
    *[!0123456789]*)
      echo "invalid BERRRY_OS_HOLD_MS=$BERRRY_OS_HOLD_MS" >&2
      exit 2
      ;;
  esac
  REMOTE_CMD="BERRRY_OS_HOLD_MS=$BERRRY_OS_HOLD_MS $REMOTE_CMD"
fi
if [ -n "${BERRRY_OS_SWIPE:-}" ]; then
  case "$BERRRY_OS_SWIPE" in
    left|right|up|down)
      REMOTE_CMD="BERRRY_OS_SWIPE=$BERRRY_OS_SWIPE $REMOTE_CMD"
      ;;
    *)
      echo "invalid BERRRY_OS_SWIPE=$BERRRY_OS_SWIPE" >&2
      exit 2
      ;;
  esac
fi
if [ -n "${BERRRY_OS_DRAG:-}" ]; then
  case "$BERRRY_OS_DRAG" in
    *[!0123456789,:]*|*:*:*|:*|*:|,*|*,)
      echo "invalid BERRRY_OS_DRAG=$BERRRY_OS_DRAG" >&2
      exit 2
      ;;
    *:*)
      REMOTE_CMD="BERRRY_OS_DRAG=$BERRRY_OS_DRAG $REMOTE_CMD"
      ;;
    *)
      echo "invalid BERRRY_OS_DRAG=$BERRRY_OS_DRAG" >&2
      exit 2
      ;;
  esac
fi
if [ -n "${BERRRY_OS_INTERACTIVE:-}" ] && [ "$BERRRY_OS_INTERACTIVE" != "0" ]; then
  REMOTE_CMD="BERRRY_OS_INTERACTIVE=1 $REMOTE_CMD"
fi
if [ -n "${BERRRY_OS_INPUT:-}" ]; then
  case "$BERRRY_OS_INPUT" in
    /dev/input/event[0123456789]*)
      REMOTE_CMD="BERRRY_OS_INPUT=$BERRRY_OS_INPUT $REMOTE_CMD"
      ;;
    *)
      echo "invalid BERRRY_OS_INPUT=$BERRRY_OS_INPUT" >&2
      exit 2
      ;;
  esac
fi
if [ -n "${BERRRY_OS_DURATION_MS:-}" ]; then
  case "$BERRRY_OS_DURATION_MS" in
    *[!0123456789]*)
      echo "invalid BERRRY_OS_DURATION_MS=$BERRRY_OS_DURATION_MS" >&2
      exit 2
      ;;
  esac
  REMOTE_CMD="BERRRY_OS_DURATION_MS=$BERRRY_OS_DURATION_MS $REMOTE_CMD"
fi
if [ -n "${BERRRY_OS_REPORT_EVERY_FRAME:-}" ]; then
  case "$BERRRY_OS_REPORT_EVERY_FRAME" in
    0|1)
      REMOTE_CMD="BERRRY_OS_REPORT_EVERY_FRAME=$BERRRY_OS_REPORT_EVERY_FRAME $REMOTE_CMD"
      ;;
    *)
      echo "invalid BERRRY_OS_REPORT_EVERY_FRAME=$BERRRY_OS_REPORT_EVERY_FRAME" >&2
      exit 2
      ;;
  esac
fi
if [ -n "${BERRRY_OS_REFRESH:-}" ]; then
  case "$BERRRY_OS_REFRESH" in
    none|off|0|bare|fast|eips|partial|auto|full|gc16)
      REMOTE_CMD="BERRRY_OS_REFRESH=$BERRRY_OS_REFRESH $REMOTE_CMD"
      ;;
    *)
      echo "invalid BERRRY_OS_REFRESH=$BERRRY_OS_REFRESH" >&2
      exit 2
      ;;
  esac
fi
if [ -n "${BERRRY_OS_FULL_REFRESH_FIRST:-}" ]; then
  case "$BERRRY_OS_FULL_REFRESH_FIRST" in
    0|1)
      REMOTE_CMD="BERRRY_OS_FULL_REFRESH_FIRST=$BERRRY_OS_FULL_REFRESH_FIRST $REMOTE_CMD"
      ;;
    *)
      echo "invalid BERRRY_OS_FULL_REFRESH_FIRST=$BERRRY_OS_FULL_REFRESH_FIRST" >&2
      exit 2
      ;;
  esac
fi
if [ -n "${BERRRY_OS_FULL_REFRESH_EVERY:-}" ]; then
  case "$BERRRY_OS_FULL_REFRESH_EVERY" in
    *[!0123456789]*)
      echo "invalid BERRRY_OS_FULL_REFRESH_EVERY=$BERRRY_OS_FULL_REFRESH_EVERY" >&2
      exit 2
      ;;
  esac
  REMOTE_CMD="BERRRY_OS_FULL_REFRESH_EVERY=$BERRRY_OS_FULL_REFRESH_EVERY $REMOTE_CMD"
fi

EXT="$("$ROOT/tools/kindle/build-berrry-os-extension.sh")"
"$ROOT/tools/kindle/configure-usbnet-macos.sh" >/dev/null

ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST" \
  "mkdir -p /mnt/us/extensions"

scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  -r "$EXT" "$USER@$HOST:/mnt/us/extensions/"

if [ "$RUN_AFTER_INSTALL" -eq 0 ]; then
  echo "Installed /mnt/us/extensions/berrry-os"
  exit 0
fi

run_status=0
ssh \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST" \
  "$REMOTE_CMD" || run_status=$?

rm -f \
  "$ARTIFACT_DIR/berrry-os-last.txt" \
  "$ARTIFACT_DIR/berrry-os-report.txt" \
  "$ARTIFACT_DIR/berrry-os-last.pgm" \
  "$ARTIFACT_DIR/berrry-os-state-$STATE_KEY.json"

scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST:/mnt/us/extensions/berrry-os/reports/berrry-os-last.txt" \
  "$ARTIFACT_DIR/" 2>/dev/null || true
scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST:/mnt/us/extensions/berrry-os/reports/berrry-os-report.txt" \
  "$ARTIFACT_DIR/" 2>/dev/null || true
scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST:/mnt/us/extensions/berrry-os/reports/berrry-os-last.pgm" \
  "$ARTIFACT_DIR/" 2>/dev/null || true
scp \
  -o StrictHostKeyChecking=accept-new \
  -o UserKnownHostsFile="$KNOWN_HOSTS" \
  -o ConnectTimeout="$CONNECT_TIMEOUT" \
  -o ConnectionAttempts=1 \
  -o ServerAliveInterval=5 \
  -o ServerAliveCountMax=1 \
  "$USER@$HOST:/mnt/us/extensions/berrry-os/state/$STATE_KEY.json" \
  "$ARTIFACT_DIR/berrry-os-state-$STATE_KEY.json" 2>/dev/null || true

echo "Installed and ran /mnt/us/extensions/berrry-os target=$TARGET"
echo "Imported berrry-os-last.txt, berrry-os-report.txt, berrry-os-last.pgm, and berrry-os-state-$STATE_KEY.json when present"
exit "$run_status"
