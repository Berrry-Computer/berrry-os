#!/bin/bash
set -e
cd "$(dirname "$0")/.."
adb push vibe/ /sdcard/vibe/
