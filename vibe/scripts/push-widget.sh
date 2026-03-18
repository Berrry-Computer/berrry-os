#!/bin/bash
# Push a single widget file to the device. Usage: ./scripts/push-widget.sh <filename>
# If no arg, pushes all widgets.
set -e
if [ -z "$1" ]; then
    for f in vibe/apps/*.js; do
        adb push "$f" "/sdcard/vibe/apps/$(basename "$f")"
    done
    echo "Pushed all widgets"
else
    adb push "vibe/apps/$1" "/sdcard/vibe/apps/$1"
    echo "Pushed $1"
fi
