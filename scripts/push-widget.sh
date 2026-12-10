#!/bin/bash
# Push widget files to a Dev-mode device. Usage: ./scripts/push-widget.sh [path]
# path is relative to the repo root (os/apps/...); no arg pushes the whole
# code tree, os/ -> /sdcard/berry-os/os. DEV=mp01|a142 picks the phone
# (tools/devices.env), else $ANDROID_SERIAL, else the only one attached.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
S=$(. ./tools/devices.sh && berrry_adb_serial "${DEV:-}") || exit 1
if [ -z "$1" ]; then
    # Destination is the PARENT. `adb push os .../berry-os/os` lands the tree
    # at .../os/os when the destination already exists, so every file goes
    # somewhere the app never reads and the push looks like it worked.
    adb -s "$S" push os /sdcard/berry-os
    echo "Pushed all widgets"
else
    adb -s "$S" push "$1" "/sdcard/berry-os/$1"
    echo "Pushed $1"
fi
