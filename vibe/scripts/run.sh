#!/bin/bash
# Build, deploy, restart, wait, screenshot — full cycle
set -e
cd "$(dirname "$0")/.."
make ndk && make apk
adb install -r build/vibe-os.apk
adb shell am force-stop com.vibe.os
adb shell am start -n com.vibe.os/android.app.NativeActivity
sleep 2
./scripts/screenshot.sh
