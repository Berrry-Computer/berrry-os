#!/bin/bash
# Push all widget files individually (handles filenames with parens)
set -e
cd "$(dirname "$0")/.."

adb shell mkdir -p /sdcard/vibe/apps /sdcard/vibe/state /sdcard/vibe/data /sdcard/vibe/fonts

count=0
for f in vibe/apps/*.js; do
    [ -f "$f" ] || continue
    base="$(basename "$f")"
    adb push "$f" "/sdcard/vibe/apps/$base" > /dev/null
    count=$((count + 1))
done

# Push non-apps files (boot, fonts, etc)
for f in vibe/boot vibe/fonts/*; do
    [ -f "$f" ] || continue
    adb push "$f" "/sdcard/$f" > /dev/null
done

echo "Pushed $count widgets"
