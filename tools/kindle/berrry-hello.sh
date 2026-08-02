#!/bin/sh
# Name: Berrry Hello
# Author: Berrry OS

MSG="hello from berrry os"
OUT="/mnt/us/berrry-hello.txt"
REPORT="/mnt/us/berrry-device-report.txt"

EIPS="$(command -v eips 2>/dev/null || true)"
if [ -z "$EIPS" ] && [ -x /usr/sbin/eips ]; then
  EIPS="/usr/sbin/eips"
fi

{
  echo "$MSG"
  date
  echo "uid=$(id -u) gid=$(id -g)"
  echo "pwd=$(pwd)"
  echo "PATH=$PATH"
} > "$OUT" 2>&1

{
  echo "Berrry OS Kindle bring-up report"
  date
  echo
  echo "== kernel =="
  uname -a
  echo
  echo "== firmware =="
  [ -r /etc/prettyversion.txt ] && cat /etc/prettyversion.txt
  [ -r /etc/version.txt ] && cat /etc/version.txt
  echo
  echo "== cpu =="
  [ -r /proc/cpuinfo ] && cat /proc/cpuinfo
  echo
  echo "== memory =="
  [ -r /proc/meminfo ] && sed -n '1,12p' /proc/meminfo
  echo
  echo "== framebuffer =="
  ls -l /dev/fb* 2>/dev/null || true
  [ -n "$EIPS" ] && "$EIPS" -i 2>&1 || true
  command -v fbset >/dev/null 2>&1 && fbset -i 2>&1 || true
  echo
  echo "== input =="
  ls -l /dev/input/event* 2>/dev/null || true
  [ -r /proc/bus/input/devices ] && cat /proc/bus/input/devices
  echo
  echo "== storage =="
  df -h /mnt/us /tmp 2>&1 || true
  mount
  echo
  echo "== tools =="
  for t in sh ash bash busybox eips lipc-get-prop lipc-set-prop awk sed grep tar gzip curl wget nc ssh dropbear; do
    printf "%s: " "$t"
    command -v "$t" 2>/dev/null || true
  done
} > "$REPORT" 2>&1

if [ -n "$EIPS" ]; then
  "$EIPS" -c
  "$EIPS" 2 2 "$MSG"
  "$EIPS" 2 4 "wrote /mnt/us/berrry-hello.txt"
  "$EIPS" 2 5 "wrote /mnt/us/berrry-device-report.txt"
fi

exit 0
