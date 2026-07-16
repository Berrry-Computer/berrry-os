#!/bin/bash
# Show recent Vibe app logs. Usage: ./scripts/logs.sh [count]
set -e

N="${1:-80}"
FILTER='Vibe|JSC|com\.vibe\.os|libvibe|Fatal signal|FATAL|Abort message|backtrace|tombstone'

if [ -d /sdcard/berry-os/vibe/android ] && [ -w /sdcard/berry-os/vibe ]; then
  LOGCAT=(logcat)
else
  LOGCAT=(adb logcat)
fi

if command -v rg >/dev/null 2>&1; then
  "${LOGCAT[@]}" -d -b main -b crash -b system | rg -i "$FILTER" | tail -n "$N"
else
  "${LOGCAT[@]}" -d -b main -b crash -b system | grep -Ei "$FILTER" | tail -n "$N"
fi
