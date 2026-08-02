#!/bin/sh
# Name: Berrry Native Hello
# Author: Berrry OS

SRC="/mnt/us/berrry-native-hello"
WORK="/tmp/berrry-native-hello"
OUT="/mnt/us/berrry-native-hello.txt"
REPORT="/mnt/us/berrry-native-report.txt"

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi

status=1

{
  echo "Berrry native runner"
  date
  echo "runner uid=$(id -u) gid=$(id -g)"
  echo "pwd=$(pwd)"
  echo "PATH=$PATH"
  echo
  echo "== source =="
  ls -l "$SRC" 2>&1 || true
  echo
  echo "== copy to executable tmpfs =="
  rm -f "$WORK"
  if cp "$SRC" "$WORK"; then
    chmod 755 "$WORK"
    ls -l "$WORK" 2>&1 || true
    echo
    echo "== native output =="
    "$WORK" > "$OUT" 2>&1
    status=$?
    cat "$OUT" 2>&1 || true
  else
    echo "copy failed"
    status=126
  fi
  echo
  echo "native exit=$status"
} > "$REPORT" 2>&1

sync

if [ -n "$EIPS" ]; then
  "$EIPS" -c
  if [ "$status" -eq 0 ]; then
    "$EIPS" 2 2 "native hello ok"
    "$EIPS" 2 4 "wrote /mnt/us/berrry-native-hello.txt"
    "$EIPS" 2 5 "wrote /mnt/us/berrry-native-report.txt"
  else
    "$EIPS" 2 2 "native hello failed"
    "$EIPS" 2 4 "see /mnt/us/berrry-native-report.txt"
  fi
fi

exit "$status"
