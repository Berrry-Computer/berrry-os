#!/bin/bash
# Sweep every home-screen app on one device: navigate, screenshot, scrape errors.
#
#   scripts/app-sweep.sh <serial> <outdir> [spec-list-file]
#
# The spec list defaults to the launcher's own s.apps array, so the sweep can't
# drift from the home screen. Each app gets:
#   <outdir>/<name>.png    the screen after DELAY seconds
#   <outdir>/<name>.log    JS/native errors logged while it was foreground
#   <outdir>/index.tsv     name<TAB>spec<TAB>label<TAB>errcount
#
# `--es navigate <spec>` is routed by apply_launch_intent() in hosts/android/jni/host_android.c and works
# on a live app via onNewIntent, so there is no force-stop between apps.
set -e
cd "$(dirname "$0")/.."

SERIAL="$1"
DIR="${2:?usage: app-sweep.sh <serial> <outdir> [spec-list]}"
LIST="$3"
DELAY="${DELAY:-4}"
LAUNCHER='vibe/android/eink/minimal_phone/apps/system/home_launcher@full+scroll__columns~int/index.js'
A="adb -s $SERIAL"

mkdir -p "$DIR"

if [ -z "$LIST" ]; then
  LIST="$DIR/specs.tsv"
  sed -n "s/^ *{ spec: '\([^']*\)', label: '\([^']*\)'.*/\1\t\2/p" "$LAUNCHER" > "$LIST"
fi

: > "$DIR/index.tsv"
$A shell mkdir -p /sdcard/scratch >/dev/null 2>&1 || true

while IFS=$'\t' read -r spec label; do
  [ -z "$spec" ] && continue
  name=$(echo "$spec" | sed 's/@.*//' | tr -cd 'a-zA-Z0-9._-')
  printf '>>> %-46s %s\n' "$spec" "$name.png"
  $A logcat -c >/dev/null 2>&1 || true
  $A shell "am start -n com.vibe.os/com.vibe.os.VibeNativeActivity --es navigate '$spec'" \
    </dev/null >/dev/null 2>&1
  sleep "$DELAY"
  $A shell screencap -p /sdcard/scratch/sweep.png </dev/null
  $A pull /sdcard/scratch/sweep.png "$DIR/$name.png" </dev/null >/dev/null 2>&1
  # JS exceptions surface under the VibeQJS tag ("exception"); native ones as F/DEBUG.
  $A logcat -d 2>/dev/null \
    | grep -aiE 'jsc|vibe|widget' \
    | grep -aiE 'error|exception|fail|not found|undefined is not|null is not|F DEBUG|SIGSEGV' \
    | grep -avE 'GetBestInfo|no usable artifacts|PackageConfigPersister' > "$DIR/$name.log" || true
  errs=$(wc -l < "$DIR/$name.log" | tr -d ' ')
  printf '%s\t%s\t%s\t%s\n' "$name" "$spec" "$label" "$errs" >> "$DIR/index.tsv"
done < "$LIST"

# Return to the home screen so the device is not left deep in an app.
$A shell "am start -n com.vibe.os/com.vibe.os.VibeNativeActivity --es navigate 'app.home.launcher@full+scroll(columns~int)'" \
  </dev/null >/dev/null 2>&1 || true

echo "Done: $DIR ($(wc -l < "$DIR/index.tsv" | tr -d ' ') apps)"
