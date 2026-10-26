#!/bin/bash
# Usage: ./scripts/screenshot-widgets.sh [widget-list-file] [output-dir]
# Each line in the list file is a widget spec like "app.chess@full()"
# If no file given, reads from stdin.
set -e

LIST="${1:-/dev/stdin}"
DIR="${2:-/tmp/widget-screenshots}"
DELAY="${DELAY:-5}"
mkdir -p "$DIR"

while IFS= read -r spec || [ -n "$spec" ]; do
  [ -z "$spec" ] && continue
  [[ "$spec" == \#* ]] && continue
  # Derive filename from spec: strip after @ and remove special chars
  name=$(echo "$spec" | sed 's/@.*//' | tr -cd 'a-zA-Z0-9._-')
  echo ">>> $spec -> $name.png"
  adb shell "am force-stop com.vibe.os" </dev/null 2>/dev/null || true
  sleep 1
  adb shell "am start -n com.vibe.os/com.vibe.os.VibeNativeActivity --es navigate '$spec'" </dev/null >/dev/null 2>&1
  sleep "$DELAY"
  adb shell screencap -p /sdcard/scratch/screen.png </dev/null
  adb pull /sdcard/scratch/screen.png "$DIR/$name.png" </dev/null 2>/dev/null
done < "$LIST"

echo "Done. Screenshots in $DIR"
