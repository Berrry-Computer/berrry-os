#!/bin/bash
set -e
cd "$(dirname "$0")/.."
make ndk && make apk
adb install -r build/vibe-os.apk
adb shell am force-stop com.vibe.os
adb shell am start -n com.vibe.os/com.vibe.os.VibeNativeActivity
