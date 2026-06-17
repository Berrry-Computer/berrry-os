#!/bin/bash
# Build, deploy, restart, wait, screenshot — full cycle
set -e
cd "$(dirname "$0")/.."
make ndk && make apk
adb install -r build/vibe-os.apk
adb shell am force-stop com.vibe.os
ACTIVITY="$(adb shell cmd package resolve-activity --brief com.vibe.os | tail -n 1 | tr -d '\r')"
adb shell am start -n "$ACTIVITY"
sleep 2
./scripts/screenshot.sh
