#!/bin/sh
# Name: Berrry FB Hello
# Author: Berrry OS

SRC="/mnt/us/berrry-fb-hello"
WORK="/tmp/berrry-fb-hello"
OUT="/mnt/us/berrry-fb-hello.txt"
REPORT="/mnt/us/berrry-fb-report.txt"

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi

status=1

{
  echo "Berrry framebuffer runner"
  date
  echo "runner uid=$(id -u) gid=$(id -g)"
  echo "pwd=$(pwd)"
  echo "PATH=$PATH"
  echo
  echo "== source =="
  ls -l "$SRC" 2>&1 || true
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
    echo "== framebuffer output =="
    "$WORK" > "$OUT" 2>&1
    status=$?
    cat "$OUT" 2>&1 || true
  else
    echo "copy failed"
    status=126
  fi
  echo
  echo "framebuffer exit=$status"
} > "$REPORT" 2>&1

sync

if [ -n "$EIPS" ]; then
  if [ "$status" -eq 0 ]; then
    "$EIPS" ""
    "$EIPS" 2 2 "fb hello ok"
    "$EIPS" 2 4 "wrote /mnt/us/berrry-fb-hello.txt"
    "$EIPS" 2 5 "wrote /mnt/us/berrry-fb-report.txt"
  else
    "$EIPS" -c
    "$EIPS" 2 2 "fb hello failed"
    "$EIPS" 2 4 "see /mnt/us/berrry-fb-report.txt"
  fi
fi

exit "$status"
