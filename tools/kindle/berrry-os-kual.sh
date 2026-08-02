#!/bin/sh
# KUAL launcher for the persistent Berrry OS Kindle extension.

ROOT="${BERRRY_OS_ROOT:-/mnt/us/extensions/berrry-os}"
RUNDIR="${BERRRY_OS_RUNDIR:-/var/tmp/berrry-os}"
BIN_SRC="${BERRRY_OS_BIN_SRC:-$ROOT/bin/berrry-js-runner}"
BIN="$RUNDIR/berrry-js-runner"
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

FORMAT_ARG=""
INPUT_ARGS=""
case "$TARGET" in
  clock-app|app.clock)
    STATE_KEY="clock-app"
    WIDGET="$ROOT/apps/time/clock@full/index.js"
    ;;
  stopwatch|app.stopwatch)
    STATE_KEY="stopwatch"
    WIDGET="$ROOT/apps/time/stopwatch@full/index.js"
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
      echo "usage: $0 [clock-app|stopwatch|clock|date]"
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

if [ -n "${BERRRY_OS_TAP:-}" ]; then
  case "$BERRRY_OS_TAP" in
    *[!0123456789,]*|*,*,*|,*|*,)
      echo "invalid BERRRY_OS_TAP=$BERRRY_OS_TAP" >&2
      exit 2
      ;;
  esac
  INPUT_ARGS="$INPUT_ARGS --tap $BERRRY_OS_TAP"
fi

STATE="$STATE_DIR/$STATE_KEY.json"
mkdir -p "$RUNDIR" "$REPORT_DIR" "$STATE_DIR"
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
  [ -n "${BERRRY_OS_TAP:-}" ] && echo "tap=$BERRRY_OS_TAP"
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
    echo "== js output =="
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

if [ -n "$EIPS" ]; then
  if [ "$status" -eq 0 ]; then
    "$EIPS" ""
  else
    "$EIPS" -c
    "$EIPS" 2 2 "berrry os failed"
    "$EIPS" 2 4 "$TARGET"
    "$EIPS" 2 5 "see extensions/berrry-os/reports"
  fi
fi

exit "$status"
