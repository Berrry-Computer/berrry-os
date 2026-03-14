#!/bin/bash
# Take a screenshot on device and save it locally
OUT="${1:-/sdcard/scratch/screen.png}"
screencap -p "$OUT"
echo "Screenshot saved to $OUT"
