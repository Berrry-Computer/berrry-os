#!/bin/bash
# Take screenshot from device and save locally
set -e
OUT="${1:-/tmp/vibe-screen.png}"
adb shell mkdir -p /sdcard/scratch
adb shell screencap -p /sdcard/scratch/screen.png
adb pull /sdcard/scratch/screen.png "$OUT"
echo "Screenshot saved to $OUT"
