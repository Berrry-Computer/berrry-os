#!/bin/bash
# View or clear widget state files
# Usage: ./scripts/state.sh          — list state files
#        ./scripts/state.sh <spec>   — show state for a widget
#        ./scripts/state.sh --clean  — delete all state
set -e

if [ "$1" = "--clean" ] || [ "$1" = "-c" ]; then
    adb shell 'rm -rf /sdcard/berry-os/vibe/state/*'
    echo "All state cleared"
elif [ -n "$1" ]; then
    adb shell "cat \"/sdcard/berry-os/vibe/state/$1.json\"" 2>/dev/null || echo "No state for $1"
else
    adb shell ls /sdcard/berry-os/vibe/state/
fi
