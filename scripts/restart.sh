#!/bin/bash
# Force-stop and restart the app. Use --clean to wipe state.
set -e
cd "$(dirname "$0")/.."

adb shell am force-stop com.vibe.os

if [ "$1" = "--clean" ] || [ "$1" = "-c" ]; then
    adb shell 'rm -rf /sdcard/berry-os/vibe/state/*'
    echo "State cleared"
fi

sleep 0.5
ACTIVITY="$(adb shell cmd package resolve-activity --brief com.vibe.os | tail -n 1 | tr -d '\r')"
adb shell am start -n "$ACTIVITY"
echo "App restarted"
