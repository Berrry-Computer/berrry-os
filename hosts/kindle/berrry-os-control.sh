#!/bin/sh
# Control helper for the persistent Berrry OS Kindle extension.

set -eu

ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
RUNDIR="${BERRRY_OS_RUNDIR:-/var/tmp/berrry-os}"
REPORT_DIR="$ROOT/reports"
RUN_SCRIPT="$ROOT/bin/berrry-os.sh"
PIDFILE="$REPORT_DIR/berrry-os-live.pid"
STOP_FILE="$RUNDIR/stop-requested"
APPMGR_SNAPSHOT="$REPORT_DIR/berrry-os-appmgr-before-start.txt"
LIVE_LOG="$REPORT_DIR/berrry-os-live.log"
CONTROL_LOG="$REPORT_DIR/berrry-os-control.log"
STOPPED_RUNNER=0

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi
LIPC_GET="$(command -v lipc-get-prop 2>/dev/null || true)"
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

snapshot_appmgr() {
  if [ -z "$LIPC_GET" ]; then
    rm -f "$APPMGR_SNAPSHOT"
    return 0
  fi
  tmp="$APPMGR_SNAPSHOT.tmp"
  {
    printf 'active=%s\n' "$("$LIPC_GET" com.lab126.appmgrd active 2>/dev/null || true)"
    printf 'activeView=%s\n' "$("$LIPC_GET" com.lab126.appmgrd activeView 2>/dev/null || true)"
    printf 'activeContext=%s\n' "$("$LIPC_GET" com.lab126.appmgrd activeContext 2>/dev/null || true)"
  } > "$tmp" 2>/dev/null || true
  [ -f "$tmp" ] && mv "$tmp" "$APPMGR_SNAPSHOT" 2>/dev/null || true
}

snapshot_value() {
  key="$1"
  [ -f "$APPMGR_SNAPSHOT" ] || return 0
  sed -n "s/^$key=//p" "$APPMGR_SNAPSHOT" 2>/dev/null | tail -n 1
}

appmgr_value() {
  prop="$1"
  [ -n "$LIPC_GET" ] || return 0
  "$LIPC_GET" com.lab126.appmgrd "$prop" 2>/dev/null || true
}

fb_update_geom() {
  if [ -n "${BERRRY_OS_REFRESH_GEOM:-}" ]; then
    printf '%s\n' "$BERRRY_OS_REFRESH_GEOM"
    return 0
  fi
  if [ -r /sys/class/graphics/fb0/modes ]; then
    mode="$(sed -n 's/^U:\([0-9][0-9]*\)x\([0-9][0-9]*\).*/w=\1,h=\2/p' /sys/class/graphics/fb0/modes 2>/dev/null | head -n 1)"
    if [ -n "$mode" ]; then
      printf '%s\n' "$mode"
      return 0
    fi
  fi
  if [ -n "$EIPS" ]; then
    size="$("$EIPS" -i 2>/dev/null | awk '
      $1 == "xres:" { w = $2 }
      $1 == "yres:" { h = $2 }
      END { if (w != "" && h != "") printf "w=%s,h=%s\n", w, h }
    ')"
    case "$size" in
      w=[0-9]*,h=[0-9]*)
        printf '%s\n' "$size"
        return 0
        ;;
    esac
  fi
  printf 'w=1248,h=1648\n'
}

full_refresh_panel() {
  [ -n "$EIPS" ] || return 0
  geom="$(fb_update_geom)"
  if [ -n "$geom" ]; then
    "$EIPS" -s "$geom" -f >/dev/null 2>&1 || true
  else
    "$EIPS" "" >/dev/null 2>&1 || true
  fi
}

restore_appmgr_surface() {
  mode="${1:-saved}"
  active_view=""
  active_context=""
  if [ -n "$LIPC_SET" ]; then
    "$LIPC_SET" com.lab126.powerd wakeUp 1 >/dev/null 2>&1 || true

    if [ "$mode" = "current" ]; then
      active_view="$(appmgr_value activeView)"
      active_context="$(appmgr_value activeContext)"
    else
      active_view="$(snapshot_value activeView)"
      active_context="$(snapshot_value activeContext)"
      [ -n "$active_view" ] || active_view="$(appmgr_value activeView)"
      [ -n "$active_context" ] || active_context="$(appmgr_value activeContext)"
    fi
    active_uri=""
    case "$active_context" in
      *:app://*) active_uri="${active_context#*:app://}"; active_uri="app://$active_uri" ;;
      app://*) active_uri="$active_context" ;;
    esac

    if [ -n "$active_uri" ]; then
      "$LIPC_SET" com.lab126.appmgrd start "$active_uri" >/dev/null 2>&1 || true
    fi
    if [ -n "$active_context" ]; then
      "$LIPC_SET" com.lab126.appmgrd activeContext "$active_context" >/dev/null 2>&1 || true
    fi
    if [ -n "$active_view" ]; then
      "$LIPC_SET" com.lab126.appmgrd startView "$active_view" >/dev/null 2>&1 || true
    elif [ -z "$active_uri" ]; then
      "$LIPC_SET" com.lab126.appmgrd startdefault 1 >/dev/null 2>&1 || true
    fi
  fi
  sleep 1
  full_refresh_panel
  log_control "restored appmgr surface mode=$mode activeView=$active_view activeContext=$active_context"
}

validate_target() {
  case "$1" in
    home|app.home|app.home.launcher|notes|app.notes|clock-app|app.clock|stopwatch|app.stopwatch|files|app.files|bench|kindle-bench|app.kindle_bench|terminal|app.terminal|codex|terminal-codex|app.codex|claude|terminal-claude|app.claude|fx|terminal-fx|app.fx|clock|display.clock|date|display.date)
      return 0
      ;;
    *)
      echo "unknown target: $1" >&2
      echo "usage: $0 start|restart [home|notes|clock-app|stopwatch|files|bench|terminal|codex|claude|fx|clock|date] | stop | kill | status | logs | recover" >&2
      exit 2
      ;;
  esac
}

stop_runner() {
  STOPPED_RUNNER=0
  mkdir -p "$RUNDIR"
  : > "$STOP_FILE"

  pids="$(runner_pids)"
  if [ -z "$pids" ]; then
    rm -f "$PIDFILE"
    echo "Berrry OS runner is not running"
    return 0
  fi

  STOPPED_RUNNER=1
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

  mkdir -p "$RUNDIR"
  rm -f "$STOP_FILE"
  snapshot_appmgr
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
  if [ "$STOPPED_RUNNER" -eq 1 ]; then
    restore_appmgr_surface saved
  else
    restore_appmgr_surface current
  fi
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
    if [ "$STOPPED_RUNNER" -eq 1 ]; then
      restore_appmgr_surface saved
    else
      restore_appmgr_surface current
    fi
    ;;
  kill)
    stop_runner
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
    echo "usage: $0 start|restart|stop|kill|status|logs|recover [target|lines]" >&2
    exit 2
    ;;
esac
