#!/bin/sh
# Name: Berrry JS Runner
# Author: Berrry OS

SRC="/mnt/us/berrry-js-runner"
WORK="/tmp/berrry-js-runner"
STDLIB="/mnt/us/berrry-js-stdlib.js"
WIDGET="${BERRRY_JS_WIDGET:-/mnt/us/berrry-js-clock-app.js}"
OUT="/mnt/us/berrry-js-hello.txt"
REPORT="/mnt/us/berrry-js-report.txt"
PGM="/mnt/us/berrry-js-last.pgm"

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi

status=1

{
  echo "Berrry JS runner"
  date
  echo "runner uid=$(id -u) gid=$(id -g)"
  echo "pwd=$(pwd)"
  echo "PATH=$PATH"
  echo "widget=$WIDGET"
  echo
  echo "== source =="
  ls -l "$SRC" "$STDLIB" "$WIDGET" 2>&1 || true
  echo
  echo "== fb device =="
  ls -l /dev/fb* 2>&1 || true
  [ -n "$EIPS" ] && "$EIPS" -i 2>&1 || true
  echo
  echo "== copy to executable tmpfs =="
  rm -f "$WORK"
  if cp "$SRC" "$WORK"; then
    chmod 755 "$WORK"
    ls -l "$WORK" 2>&1 || true
    echo
    echo "== js output =="
    "$WORK" --stdlib "$STDLIB" --out-pgm "$PGM" "$WIDGET" > "$OUT" 2>&1
    status=$?
    cat "$OUT" 2>&1 || true
  else
    echo "copy failed"
    status=126
  fi
  echo
  echo "js exit=$status"
} > "$REPORT" 2>&1

sync

if [ -n "$EIPS" ]; then
  if [ "$status" -eq 0 ]; then
    "$EIPS" ""
    "$EIPS" 2 2 "berrry js ok"
    "$EIPS" 2 4 "rendered $(basename "$WIDGET")"
    "$EIPS" 2 5 "wrote /mnt/us/berrry-js-report.txt"
  else
    "$EIPS" -c
    "$EIPS" 2 2 "berrry js failed"
    "$EIPS" 2 4 "see /mnt/us/berrry-js-report.txt"
  fi
fi

exit "$status"
