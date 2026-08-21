#!/bin/sh
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
ARTIFACT_DIR="$ROOT/tools/kindle/artifacts"
KNOWN_HOSTS="$ARTIFACT_DIR/kindle-usbnet-known-hosts"
USER="${KINDLE_USBNET_USER:-root}"
HOST="${KINDLE_USBNET_KINDLE_IP:-192.168.15.244}"
CONNECT_TIMEOUT="${KINDLE_USBNET_CONNECT_TIMEOUT:-5}"
APP_ID="com.berrry.os.booklet"
REMOTE_ROOT="/mnt/us/extensions/berrry-os"
REPORT="$ARTIFACT_DIR/berrry-os-last.txt"
BOOKLET_LOG="$ARTIFACT_DIR/berrry-booklet.log"
LEAVE_TARGET="${BERRRY_BOOKLET_SMOKE_LEAVE_TARGET:-terminal}"

mkdir -p "$ARTIFACT_DIR"

fail() {
  echo "[booklet-smoke] FAIL: $*" >&2
  [ -f "$REPORT" ] && tail -n 120 "$REPORT" >&2 || true
  [ -f "$BOOKLET_LOG" ] && tail -n 80 "$BOOKLET_LOG" >&2 || true
  exit 1
}

ssh_kindle() {
  ssh \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$KNOWN_HOSTS" \
    -o ConnectTimeout="$CONNECT_TIMEOUT" \
    -o ConnectionAttempts=1 \
    -o ServerAliveInterval=5 \
    -o ServerAliveCountMax=1 \
    "$USER@$HOST" \
    "$@"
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

import_logs() {
  scp_from_kindle "$REMOTE_ROOT/reports/berrry-os-last.txt" "$ARTIFACT_DIR/"
  scp_from_kindle "$REMOTE_ROOT/reports/berrry-booklet.log" "$BOOKLET_LOG"
}

expect_report() {
  needle="$1"
  import_logs
  if ! grep -F "$needle" "$REPORT" >/dev/null 2>&1; then
    fail "missing '$needle' in $REPORT"
  fi
}

expect_report_not() {
  needle="$1"
  import_logs
  if grep -F "$needle" "$REPORT" >/dev/null 2>&1; then
    fail "unexpected '$needle' in $REPORT"
  fi
}

validate_target() {
  case "$1" in
    home|terminal|fx)
      ;;
    *)
      fail "unsupported leave target: $1"
      ;;
  esac
}

appmgr_stop() {
  ssh_kindle "lipc-set-prop com.lab126.appmgrd stop 'app://$APP_ID' >/dev/null 2>&1 || true"
}

wait_not_running() {
  ssh_kindle sh -s -- <<'REMOTE' || fail "runner still running after appmgr stop"
i=0
while [ "$i" -lt 10 ]; do
  if ! pgrep -f '[b]errry-js-runner' >/dev/null 2>&1; then
    exit 0
  fi
  i=$((i + 1))
  sleep 1
done
exit 1
REMOTE
}

launch_target() {
  target="$1"
  case "$target" in
    home|terminal|fx)
      ;;
    *)
      fail "unknown target: $target"
      ;;
  esac
  ssh_kindle \
    "mkdir -p '$REMOTE_ROOT/state' && printf '%s\n' '$target' > '$REMOTE_ROOT/state/booklet-target.txt' && lipc-set-prop com.lab126.appmgrd start 'app://$APP_ID?target=$target'"
}

wait_report_contains() {
  name="$1"
  needle="$2"
  i=0
  while [ "$i" -lt 15 ]; do
    import_logs
    if [ -f "$REPORT" ] && grep -F "$needle" "$REPORT" >/dev/null 2>&1; then
      echo "[booklet-smoke] $name"
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  fail "timeout waiting for $name"
}

validate_target "$LEAVE_TARGET"

"$ROOT/tools/kindle/configure-usbnet-macos.sh" >/dev/null
"$ROOT/tools/kindle/install-berrry-booklet-usbnet.sh" --install-only

appmgr_stop
wait_not_running

launch_target home
wait_report_contains "home launched" "home_launcher@full"
expect_report "fb=yes"
expect_report "interactive_grab=1"

appmgr_stop
wait_not_running

launch_target terminal
wait_report_contains "terminal launched" "apps/system/terminal@full/index.js"
expect_report "term_start id=0 ok=1"
expect_report "mono_font=$REMOTE_ROOT/fonts/mono.ttf"
expect_report "fb=yes"
expect_report "interactive_grab=1"

case "$LEAVE_TARGET" in
  home)
    appmgr_stop
    wait_not_running
    launch_target home
    wait_report_contains "left home running" "home_launcher@full"
    ;;
  terminal)
    wait_report_contains "left terminal running" "apps/system/terminal@full/index.js"
    ;;
  fx)
    appmgr_stop
    wait_not_running
    launch_target fx
    wait_report_contains "left Fx running" "shell=$REMOTE_ROOT/bin/berrry-fx-shell"
    ;;
esac

echo "[booklet-smoke] PASS appmgr Home, appmgr stop, Terminal mono font, input grab, leave=$LEAVE_TARGET"
