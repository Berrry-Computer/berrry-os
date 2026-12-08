#!/bin/sh
# KUAL launcher for the persistent Berrry OS Kindle extension.

ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
RUNDIR="${BERRRY_OS_RUNDIR:-/var/tmp/berrry-os}"
BIN_SRC="${BERRRY_OS_BIN_SRC:-$ROOT/bin/berrry-js-runner}"
BIN="$RUNDIR/berrry-js-runner"
STOP_FILE="$RUNDIR/stop-requested"
STDLIB="$ROOT/lib/_stdlib.js"
REPORT_DIR="$ROOT/reports"
STATE_DIR="$ROOT/state"
OUT="$REPORT_DIR/berrry-os-last.txt"
REPORT="$REPORT_DIR/berrry-os-report.txt"
PGM="$REPORT_DIR/berrry-os-last.pgm"
TARGET="${1:-clock-app}"

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi
LIPC_GET="$(command -v lipc-get-prop 2>/dev/null || true)"
LIPC_SET="$(command -v lipc-set-prop 2>/dev/null || true)"
PREVENT_SCREENSAVER_OLD=""
PREVENT_SCREENSAVER_CHANGED=0

restore_powerd() {
  if [ "$PREVENT_SCREENSAVER_CHANGED" -eq 1 ] && [ -n "$LIPC_SET" ]; then
    "$LIPC_SET" com.lab126.powerd preventScreenSaver "${PREVENT_SCREENSAVER_OLD:-0}" >/dev/null 2>&1 || true
  fi
}
trap restore_powerd EXIT

FORMAT_ARG=""
INPUT_ARGS=""
TERMINAL_PROFILE=""
case "$TARGET" in
  home|app.home|app.home.launcher)
    STATE_KEY="home"
    WIDGET="$ROOT/apps/system/home_launcher@full+scroll__columns~int/index.js"
    ;;
  notes|app.notes)
    STATE_KEY="notes"
    WIDGET="$ROOT/apps/productivity/notes@full/index.js"
    ;;
  clock-app|app.clock)
    STATE_KEY="clock-app"
    WIDGET="$ROOT/apps/time/clock@full/index.js"
    ;;
  stopwatch|app.stopwatch)
    STATE_KEY="stopwatch"
    WIDGET="$ROOT/apps/time/stopwatch@full/index.js"
    ;;
  files|app.files)
    STATE_KEY="files"
    WIDGET="$ROOT/apps/tools/files@full/index.js"
    ;;
  bench|kindle-bench|app.kindle_bench)
    STATE_KEY="kindle-bench"
    WIDGET="$ROOT/dev/kindle_bench@full/index.js"
    ;;
  terminal|app.terminal)
    STATE_KEY="terminal"
    WIDGET="$ROOT/apps/system/terminal@full/index.js"
    ;;
  codex|terminal-codex|app.codex)
    STATE_KEY="terminal-codex"
    WIDGET="$ROOT/apps/system/terminal@full/index.js"
    TERMINAL_PROFILE="codex"
    ;;
  claude|terminal-claude|app.claude)
    STATE_KEY="terminal-claude"
    WIDGET="$ROOT/apps/system/terminal@full/index.js"
    TERMINAL_PROFILE="claude"
    ;;
  fx|terminal-fx|app.fx)
    STATE_KEY="terminal-fx"
    WIDGET="$ROOT/apps/system/terminal@full/index.js"
    TERMINAL_PROFILE="fx"
    ;;
  clock|display.clock)
    STATE_KEY="clock"
    WIDGET="$ROOT/widgets/display/clock@small__format~str/index.js"
    FORMAT_ARG="--format 24h"
    ;;
  date|display.date)
    STATE_KEY="date"
    WIDGET="$ROOT/widgets/display/date@small__format~str/index.js"
    FORMAT_ARG="--format long"
    ;;
  *)
    mkdir -p "$REPORT_DIR"
    {
      echo "Berrry OS persistent runner"
      date
      echo "unknown target: $TARGET"
      echo "usage: $0 [home|notes|clock-app|stopwatch|files|bench|terminal|codex|claude|fx|clock|date]"
    } > "$REPORT" 2>&1
    if [ -n "$EIPS" ]; then
      "$EIPS" -c
      "$EIPS" 2 2 "berrry os unknown target"
      "$EIPS" 2 4 "$TARGET"
    fi
    exit 2
    ;;
esac

if [ -n "${BERRRY_OS_HIT:-}" ]; then
  case "$BERRRY_OS_HIT" in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_:-]*)
      echo "invalid BERRRY_OS_HIT=$BERRRY_OS_HIT" >&2
      exit 2
      ;;
  esac
  INPUT_ARGS="$INPUT_ARGS --hit $BERRRY_OS_HIT"
fi

if [ -n "${BERRRY_OS_HIT_SEQ:-}" ]; then
  case "$BERRRY_OS_HIT_SEQ" in
    *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_:,.-]*)
      echo "invalid BERRRY_OS_HIT_SEQ=$BERRRY_OS_HIT_SEQ" >&2
      exit 2
      ;;
  esac
  INPUT_ARGS="$INPUT_ARGS --hit-seq $BERRRY_OS_HIT_SEQ"
fi

if [ -n "${BERRRY_OS_TAP:-}" ]; then
  case "$BERRRY_OS_TAP" in
    *[!0123456789,]*|*,*,*|,*|*,)
      echo "invalid BERRRY_OS_TAP=$BERRRY_OS_TAP" >&2
      exit 2
      ;;
  esac
  INPUT_ARGS="$INPUT_ARGS --tap $BERRRY_OS_TAP"
fi

if [ -n "${BERRRY_OS_HOLD:-}" ]; then
  case "$BERRRY_OS_HOLD" in
    *[!0123456789,]*|*,*,*|,*|*,)
      echo "invalid BERRRY_OS_HOLD=$BERRRY_OS_HOLD" >&2
      exit 2
      ;;
  esac
  INPUT_ARGS="$INPUT_ARGS --hold $BERRRY_OS_HOLD"
fi

if [ -n "${BERRRY_OS_HOLD_MS:-}" ]; then
  case "$BERRRY_OS_HOLD_MS" in
    *[!0123456789]*)
      echo "invalid BERRRY_OS_HOLD_MS=$BERRRY_OS_HOLD_MS" >&2
      exit 2
      ;;
  esac
  INPUT_ARGS="$INPUT_ARGS --hold-ms $BERRRY_OS_HOLD_MS"
fi

if [ -n "${BERRRY_OS_SWIPE:-}" ]; then
  case "$BERRRY_OS_SWIPE" in
    left|right|up|down)
      INPUT_ARGS="$INPUT_ARGS --swipe $BERRRY_OS_SWIPE"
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
      INPUT_ARGS="$INPUT_ARGS --drag $BERRRY_OS_DRAG"
      ;;
    *)
      echo "invalid BERRRY_OS_DRAG=$BERRRY_OS_DRAG" >&2
      exit 2
      ;;
  esac
fi

if [ -n "${BERRRY_OS_INTERACTIVE:-}" ] && [ "$BERRRY_OS_INTERACTIVE" != "0" ]; then
  INPUT_ARGS="$INPUT_ARGS --interactive"
fi

if [ -n "${BERRRY_OS_INPUT:-}" ]; then
  case "$BERRRY_OS_INPUT" in
    /dev/input/event[0123456789]*)
      INPUT_ARGS="$INPUT_ARGS --input $BERRRY_OS_INPUT"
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
  INPUT_ARGS="$INPUT_ARGS --duration-ms $BERRRY_OS_DURATION_MS"
fi

if [ -n "${BERRRY_OS_INTERACTIVE:-}" ] && [ "$BERRRY_OS_INTERACTIVE" != "0" ]; then
  BERRRY_OS_REFRESH="${BERRRY_OS_REFRESH:-partial}"
  BERRRY_OS_FULL_REFRESH_FIRST="${BERRRY_OS_FULL_REFRESH_FIRST:-1}"
  BERRRY_OS_FULL_REFRESH_EVERY="${BERRRY_OS_FULL_REFRESH_EVERY:-0}"
fi

if [ -n "${BERRRY_OS_REFRESH:-}" ]; then
  case "$BERRRY_OS_REFRESH" in
    none|off|0|bare|fast|eips|partial|auto|full|gc16)
      INPUT_ARGS="$INPUT_ARGS --refresh $BERRRY_OS_REFRESH"
      ;;
    *)
      echo "invalid BERRRY_OS_REFRESH=$BERRRY_OS_REFRESH" >&2
      exit 2
      ;;
  esac
fi

if [ -n "${BERRRY_OS_FULL_REFRESH_FIRST:-}" ]; then
  case "$BERRRY_OS_FULL_REFRESH_FIRST" in
    0) ;;
    1) INPUT_ARGS="$INPUT_ARGS --full-refresh-first" ;;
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
  INPUT_ARGS="$INPUT_ARGS --full-refresh-every $BERRRY_OS_FULL_REFRESH_EVERY"
fi

if [ -n "${BERRRY_OS_INTERACTIVE:-}" ] && [ "$BERRRY_OS_INTERACTIVE" != "0" ]; then
  if [ "${BERRRY_OS_REPORT_EVERY_FRAME:-0}" != "1" ]; then
    INPUT_ARGS="$INPUT_ARGS --no-frame-report"
  fi
fi

if [ -n "${BERRRY_OS_INTERACTIVE:-}" ] && [ "$BERRRY_OS_INTERACTIVE" != "0" ] && [ -n "$LIPC_SET" ]; then
  if [ -n "$LIPC_GET" ]; then
    PREVENT_SCREENSAVER_OLD="$("$LIPC_GET" com.lab126.powerd preventScreenSaver 2>/dev/null || echo 0)"
  fi
  case "$PREVENT_SCREENSAVER_OLD" in
    ""|*[!0123456789]*) PREVENT_SCREENSAVER_OLD=0 ;;
  esac
  PREVENT_SCREENSAVER_CHANGED=1
  "$LIPC_SET" com.lab126.powerd preventScreenSaver 1 >/dev/null 2>&1 || true
  "$LIPC_SET" com.lab126.powerd wakeUp 1 >/dev/null 2>&1 || true
fi

if [ -n "$EIPS" ]; then
  "$EIPS" -N 0 >/dev/null 2>&1 || true
fi

STATE="$STATE_DIR/$STATE_KEY.json"
mkdir -p "$RUNDIR" "$REPORT_DIR" "$STATE_DIR"
rm -f "$OUT" "$PGM" "$STOP_FILE"
status=1

{
  echo "Berrry OS persistent runner"
  date
  echo "runner uid=$(id -u) gid=$(id -g)"
  echo "root=$ROOT"
  echo "rundir=$RUNDIR"
  echo "target=$TARGET"
  echo "widget=$WIDGET"
  echo "state=$STATE"
  [ -n "${BERRRY_OS_HIT:-}" ] && echo "input_hit=$BERRRY_OS_HIT"
  [ -n "${BERRRY_OS_HIT_SEQ:-}" ] && echo "input_hit_seq=$BERRRY_OS_HIT_SEQ"
  [ -n "${BERRRY_OS_TAP:-}" ] && echo "tap=$BERRRY_OS_TAP"
  [ -n "${BERRRY_OS_HOLD:-}" ] && echo "hold=$BERRRY_OS_HOLD"
  [ -n "${BERRRY_OS_HOLD_MS:-}" ] && echo "hold_ms=$BERRRY_OS_HOLD_MS"
  [ -n "${BERRRY_OS_DRAG:-}" ] && echo "drag=$BERRRY_OS_DRAG"
  [ -n "${BERRRY_OS_INTERACTIVE:-}" ] && echo "interactive=$BERRRY_OS_INTERACTIVE"
  [ -n "${BERRRY_OS_REPORT_EVERY_FRAME:-}" ] && echo "report_every_frame=$BERRRY_OS_REPORT_EVERY_FRAME"
  [ -n "${BERRRY_OS_INPUT:-}" ] && echo "input=$BERRRY_OS_INPUT"
  [ -n "${BERRRY_OS_DURATION_MS:-}" ] && echo "duration_ms=$BERRRY_OS_DURATION_MS"
  [ -n "${BERRRY_OS_REFRESH:-}" ] && echo "refresh=$BERRRY_OS_REFRESH"
  [ -n "${BERRRY_OS_FULL_REFRESH_FIRST:-}" ] && echo "full_refresh_first=$BERRRY_OS_FULL_REFRESH_FIRST"
  [ -n "${BERRRY_OS_FULL_REFRESH_EVERY:-}" ] && echo "full_refresh_every=$BERRRY_OS_FULL_REFRESH_EVERY"
  [ -n "$TERMINAL_PROFILE" ] && echo "terminal_profile=$TERMINAL_PROFILE"
  [ "$PREVENT_SCREENSAVER_CHANGED" -eq 1 ] && echo "preventScreenSaver_old=$PREVENT_SCREENSAVER_OLD"
  echo
  echo "== source =="
  ls -l "$BIN_SRC" "$STDLIB" "$WIDGET" 2>&1 || true
  echo
  echo "== framebuffer =="
  ls -l /dev/fb* 2>&1 || true
  [ -n "$EIPS" ] && "$EIPS" -i 2>&1 || true
  echo
  echo "== executable copy =="
  rm -f "$BIN"
  if cp "$BIN_SRC" "$BIN"; then
    chmod 0755 "$BIN"
    ls -l "$BIN" 2>&1 || true
    echo
    # Mount the Alpine chroot up front (idempotent; Terminal would mount it on
    # first open anyway): the Agent app lists sessions and finds the
    # claude/codex/fx binaries through /var/tmp/berrry-alpine-root.
    if [ -f "$ROOT/alpine/alpine.img" ]; then
      if sh "$ROOT/bin/berrry-alpine-shell" mount >/dev/null 2>&1; then
        echo "alpine_mount=ok"
      else
        echo "alpine_mount=failed"
      fi
    fi
    echo "== js output =="
    if [ -n "$TERMINAL_PROFILE" ]; then
      export BERRRY_TERMINAL_PROFILE="$TERMINAL_PROFILE"
    fi
    "$BIN" \
      --stdlib "$STDLIB" \
      --module-root "$ROOT" \
      --out-pgm "$PGM" \
      --state "$STATE" \
      $FORMAT_ARG \
      $INPUT_ARGS \
      "$WIDGET" > "$OUT" 2>&1
    status=$?
    cat "$OUT" 2>&1 || true
  else
    echo "copy failed: $BIN_SRC -> $BIN"
    status=126
  fi
  echo
  echo "js exit=$status"
} > "$REPORT" 2>&1

sync
STOP_REQUESTED=0
[ -f "$STOP_FILE" ] && STOP_REQUESTED=1

if [ -n "$EIPS" ]; then
  if [ "$status" -eq 0 ]; then
    "$EIPS" ""
  elif [ "$STOP_REQUESTED" -eq 1 ]; then
    :
  else
    "$EIPS" -c
    "$EIPS" 2 2 "berrry os failed"
    "$EIPS" 2 4 "$TARGET"
    "$EIPS" 2 5 "see extensions/berrry-os/reports"
  fi
fi

exit "$status"
