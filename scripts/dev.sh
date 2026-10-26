#!/bin/bash
# Quick dev cycle: push widgets, restart (clean), screenshot
# Usage: ./scripts/dev.sh [--clean|-c] [--build|-b]
set -e
cd "$(dirname "$0")/.."

BUILD=0
CLEAN=0
for arg in "$@"; do
    case "$arg" in
        --build|-b) BUILD=1 ;;
        --clean|-c) CLEAN=1 ;;
    esac
done

if [ "$BUILD" = 1 ]; then
    make ndk && make apk
    adb install -r build/vibe-os.apk
    echo "Built and installed APK"
fi

./scripts/push-all.sh

adb shell am force-stop com.vibe.os
if [ "$CLEAN" = 1 ]; then
    adb shell 'rm -rf /sdcard/berry-os/vibe/state/*'
    echo "State cleared"
fi

sleep 0.5
adb shell am start -n com.vibe.os/com.vibe.os.VibeNativeActivity
sleep 3
./scripts/screenshot.sh
