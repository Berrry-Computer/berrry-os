#!/bin/bash
# Push a single widget file to the device. Usage: ./scripts/push-widget.sh <filename>
# If no arg, pushes all widgets.
set -e
if [ -z "$1" ]; then
    adb push vibe/apps/ /sdcard/vibe/apps/
    echo "Pushed all widgets"
else
    adb push "vibe/apps/$1" "/sdcard/vibe/apps/$1"
    echo "Pushed $1"
fi
