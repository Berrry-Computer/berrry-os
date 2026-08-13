#!/bin/bash
# Push widget files to the device. Usage: ./scripts/push-widget.sh [path]
# If no arg, pushes the entire tree.
set -e
if [ -z "$1" ]; then
    # Destination is the PARENT. `adb push vibe/android .../vibe/android` lands
    # the tree at .../vibe/android/android when the destination already exists,
    # so every file goes somewhere the app never reads and the push looks like
    # it worked (same double-nesting the Makefile's push target had).
    adb push vibe/android /sdcard/berry-os/vibe
    echo "Pushed all widgets"
else
    adb push "$1" "/sdcard/berry-os/$1"
    echo "Pushed $1"
fi
