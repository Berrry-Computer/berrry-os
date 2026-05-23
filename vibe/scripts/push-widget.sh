#!/bin/bash
# Push widget files to the device. Usage: ./scripts/push-widget.sh [path]
# If no arg, pushes the entire tree.
set -e
if [ -z "$1" ]; then
    adb push vibe/android /sdcard/berry-os/vibe/android
    echo "Pushed all widgets"
else
    adb push "$1" "/sdcard/berry-os/$1"
    echo "Pushed $1"
fi
