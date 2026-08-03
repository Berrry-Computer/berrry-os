#!/bin/sh
# Control helper for the persistent Berrry OS Kindle extension.

set -eu

ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
REPORT_DIR="$ROOT/reports"
RUN_SCRIPT="$ROOT/bin/berrry-os.sh"
PIDFILE="$REPORT_DIR/berrry-os-live.pid"
LIVE_LOG="$REPORT_DIR/berrry-os-live.log"
CONTROL_LOG="$REPORT_DIR/berrry-os-control.log"

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi
LIPC_SET="$(command -v lipc-set-prop 2>/dev/null || true)"

mkdir -p "$REPORT_DIR"

log_control() {
  {
    date
    echo "$*"
  } >> "$CONTROL_LOG" 2>&1
}

runner_pids() {
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -f '[b]errry-js-runner' 2>/dev/null || true
  else
    ps 2>/dev/null | awk '/berrry-js-runner/ && !/awk/ { print $1 }' || true
  fi
}

screen_message() {
  [ -n "$EIPS" ] || return 0
  "$EIPS" -c >/dev/null 2>&1 || true
  "$EIPS" 2 2 "Berrry OS" >/dev/null 2>&1 || true
  "$EIPS" 2 4 "$1" >/dev/null 2>&1 || true
}

validate_target() {
  case "$1" in
    home|app.home|app.home.launcher|notes|app.notes|clock-app|app.clock|stopwatch|app.stopwatch|files|app.files|terminal|app.terminal|codex|terminal-codex|app.codex|clock|display.clock|date|display.date)
      return 0
      ;;
    *)
      echo "unknown target: $1" >&2
      echo "usage: $0 start|restart [home|notes|clock-app|stopwatch|files|terminal|codex|clock|date]" >&2
      exit 2
      ;;
  esac
}

stop_runner() {
  pids="$(runner_pids)"
  if [ -z "$pids" ]; then
    rm -f "$PIDFILE"
    echo "Berrry OS runner is not running"
    return 0
  fi

  echo "$pids" | while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    kill "$pid" >/dev/null 2>&1 || true
  done
  sleep 1

  pids="$(runner_pids)"
  if [ -n "$pids" ]; then
    echo "$pids" | while IFS= read -r pid; do
      [ -n "$pid" ] || continue
      kill -KILL "$pid" >/dev/null 2>&1 || true
    done
  fi

  rm -f "$PIDFILE"
  echo "Berrry OS runner stopped"
}

start_runner() {
  target="$1"
  validate_target "$target"

  pids="$(runner_pids)"
  if [ -n "$pids" ]; then
    echo "Berrry OS runner already running:"
    echo "$pids"
    exit 0
  fi

  if [ -n "$LIPC_SET" ]; then
    "$LIPC_SET" com.lab126.powerd wakeUp 1 >/dev/null 2>&1 || true
  fi

  rm -f "$LIVE_LOG"
  (
    cd "$ROOT"
    BERRRY_OS_INTERACTIVE=1
    BERRRY_OS_REPORT_EVERY_FRAME="${BERRRY_OS_REPORT_EVERY_FRAME:-0}"
    BERRRY_OS_REFRESH="${BERRRY_OS_REFRESH:-partial}"
    BERRRY_OS_FULL_REFRESH_FIRST="${BERRRY_OS_FULL_REFRESH_FIRST:-1}"
    BERRRY_OS_FULL_REFRESH_EVERY="${BERRRY_OS_FULL_REFRESH_EVERY:-0}"
    export BERRRY_OS_INTERACTIVE
    export BERRRY_OS_REPORT_EVERY_FRAME
    export BERRRY_OS_REFRESH
    export BERRRY_OS_FULL_REFRESH_FIRST
    export BERRRY_OS_FULL_REFRESH_EVERY
    exec "$RUN_SCRIPT" "$target"
  ) > "$LIVE_LOG" 2>&1 &
  launcher_pid="$!"
  sleep 1
  pids="$(runner_pids)"
  if [ -n "$pids" ]; then
    printf '%s\n' "$pids" > "$PIDFILE"
    log_control "started target=$target launcher_pid=$launcher_pid runner_pids=$pids"
    echo "Berrry OS runner started target=$target launcher_pid=$launcher_pid"
    echo "runner pids:"
    echo "$pids"
  else
    echo "$launcher_pid" > "$PIDFILE"
    log_control "started target=$target launcher_pid=$launcher_pid"
    echo "Berrry OS launcher started target=$target pid=$launcher_pid"
  fi
}

show_status() {
  pids="$(runner_pids)"
  echo "Berrry OS status"
  if [ -n "$pids" ]; then
    echo "running:"
    echo "$pids"
  else
    echo "not running"
  fi
  if [ -f "$PIDFILE" ]; then
    echo "pidfile:"
    cat "$PIDFILE" 2>/dev/null || true
  fi
  [ -f "$LIVE_LOG" ] && echo "live_log=$LIVE_LOG"
  [ -f "$REPORT_DIR/berrry-os-last.txt" ] && echo "last_report=$REPORT_DIR/berrry-os-last.txt"
}

show_logs() {
  lines="$1"
  case "$lines" in
    ""|*[!0123456789]*) lines=60 ;;
  esac
  echo "== live log =="
  tail -n "$lines" "$LIVE_LOG" 2>/dev/null || true
  echo
  echo "== last runner report =="
  tail -n "$lines" "$REPORT_DIR/berrry-os-last.txt" 2>/dev/null || true
}

recover_screen() {
  stop_runner
  if [ -n "$LIPC_SET" ]; then
    "$LIPC_SET" com.lab126.powerd wakeUp 1 >/dev/null 2>&1 || true
  fi
  screen_message "stopped"
}

cmd="${1:-status}"
case "$cmd" in
  start)
    start_runner "${2:-home}"
    ;;
  restart)
    target="${2:-home}"
    validate_target "$target"
    stop_runner
    start_runner "$target"
    ;;
  stop)
    stop_runner
    screen_message "stopped"
    ;;
  status)
    show_status
    ;;
  logs)
    show_logs "${2:-60}"
    ;;
  recover)
    recover_screen
    ;;
  *)
    echo "usage: $0 start|restart|stop|status|logs|recover [target|lines]" >&2
    exit 2
    ;;
esac
