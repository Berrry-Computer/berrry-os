#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/hosts/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
CONNECT_TIMEOUT="${KINDLE_USBNET_CONNECT_TIMEOUT:-5}"
REMOTE="/mnt/us/extensions/berrry-os/bin/berrry-os-control.sh"

mkdir -p "$ARTIFACT_DIR"

usage() {
  echo "Usage: $0 start|restart [home|notes|clock-app|stopwatch|files|bench|terminal|codex|claude|fx|clock|date] | stop | kill | status | logs [lines] | recover | import" >&2
}

validate_target() {
  case "$1" in
    home|app.home|app.home.launcher|notes|app.notes|clock-app|app.clock|stopwatch|app.stopwatch|files|app.files|bench|kindle-bench|app.kindle_bench|terminal|app.terminal|codex|terminal-codex|app.codex|claude|terminal-claude|app.claude|fx|terminal-fx|app.fx|clock|display.clock|date|display.date)
      return 0
      ;;
    *)
      echo "unknown target: $1" >&2
      usage
      exit 2
      ;;
  esac
}

scp_from_kindle() {
  remote_path="$1"
  local_path="$2"
  scp \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    -o ConnectTimeout="$CONNECT_TIMEOUT" \
    -o ConnectionAttempts=1 \
    -o ServerAliveInterval=5 \
    -o ServerAliveCountMax=1 \
    "$USER@$HOST:$remote_path" \
    "$local_path" 2>/dev/null || true
}

import_reports() {
  rm -f \
    "$ARTIFACT_DIR/berrry-os-last.txt" \
    "$ARTIFACT_DIR/berrry-os-report.txt" \
    "$ARTIFACT_DIR/berrry-os-last.pgm" \
    "$ARTIFACT_DIR/berrry-os-live.log" \
    "$ARTIFACT_DIR/berrry-os-control.log"

  scp_from_kindle /mnt/us/extensions/berrry-os/reports/berrry-os-last.txt "$ARTIFACT_DIR/"
  scp_from_kindle /mnt/us/extensions/berrry-os/reports/berrry-os-report.txt "$ARTIFACT_DIR/"
  scp_from_kindle /mnt/us/extensions/berrry-os/reports/berrry-os-last.pgm "$ARTIFACT_DIR/"
  scp_from_kindle /mnt/us/extensions/berrry-os/reports/berrry-os-live.log "$ARTIFACT_DIR/"
  scp_from_kindle /mnt/us/extensions/berrry-os/reports/berrry-os-control.log "$ARTIFACT_DIR/"

  for key in home notes clock-app stopwatch files kindle-bench terminal terminal-codex terminal-claude terminal-fx clock date; do
    scp_from_kindle "/mnt/us/extensions/berrry-os/state/$key.json" \
      "$ARTIFACT_DIR/berrry-os-state-$key.json"
  done

  echo "Imported Berrry OS reports into $ARTIFACT_DIR"
}

ACTION="${1:-status}"
ARG="${2:-}"

case "$ACTION" in
  start|restart)
    TARGET="${ARG:-home}"
    validate_target "$TARGET"
    REMOTE_CMD="$REMOTE $ACTION $TARGET"
    ;;
  logs)
    if [ -n "$ARG" ]; then
      case "$ARG" in
        *[!0123456789]*)
          echo "invalid line count: $ARG" >&2
          exit 2
          ;;
      esac
      REMOTE_CMD="$REMOTE logs $ARG"
    else
      REMOTE_CMD="$REMOTE logs"
    fi
    ;;
  stop|kill|status|recover)
    REMOTE_CMD="$REMOTE $ACTION"
    ;;
  import)
    "$ROOT/hosts/kindle/configure-usbnet-macos.sh" >/dev/null
    import_reports
    exit 0
    ;;
  *)
    usage
    exit 2
    ;;
esac

"$ROOT/hosts/kindle/configure-usbnet-macos.sh" >/dev/null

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

case "$ACTION" in
  start|restart|stop|kill|status|logs|recover)
    if [ "$run_status" -eq 0 ]; then
      import_reports
    else
      echo "Skipped report import because Kindle command failed with status $run_status" >&2
    fi
    ;;
esac

exit "$run_status"
