#!/bin/sh
# Name: Berrry Input Hello
# Author: Berrry OS

SRC="/mnt/us/berrry-input-hello"
WORK="/tmp/berrry-input-hello"
OUT="/mnt/us/berrry-input-hello.txt"
REPORT="/mnt/us/berrry-input-report.txt"

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi

status=1

{
  echo "Berrry input runner"
  date
  echo "runner uid=$(id -u) gid=$(id -g)"
  echo "pwd=$(pwd)"
  echo "PATH=$PATH"
  echo
  echo "== source =="
  ls -l "$SRC" 2>&1 || true
  echo
  echo "== input devices =="
  ls -l /dev/input/event* 2>&1 || true
  [ -r /proc/bus/input/devices ] && cat /proc/bus/input/devices
  echo
  echo "== copy to executable tmpfs =="
  rm -f "$WORK"
  if cp "$SRC" "$WORK"; then
    chmod 755 "$WORK"
    ls -l "$WORK" 2>&1 || true
    echo
    echo "== input output =="
    "$WORK" /dev/input/event1 12000 > "$OUT" 2>&1
    status=$?
    cat "$OUT" 2>&1 || true
  else
    echo "copy failed"
    status=126
  fi
  echo
  echo "input exit=$status"
} > "$REPORT" 2>&1

sync

if [ -n "$EIPS" ]; then
  "$EIPS" -c
  if [ "$status" -eq 0 ]; then
    "$EIPS" 2 2 "input hello ok"
    "$EIPS" 2 4 "wrote /mnt/us/berrry-input-hello.txt"
    "$EIPS" 2 5 "wrote /mnt/us/berrry-input-report.txt"
  else
    "$EIPS" 2 2 "input hello failed"
    "$EIPS" 2 4 "tap during the 12s capture"
    "$EIPS" 2 5 "see /mnt/us/berrry-input-report.txt"
  fi
fi

exit "$status"
