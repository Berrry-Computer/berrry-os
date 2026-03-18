#!/bin/bash
# Dump terminal buffer from device
# Usage: ./scripts/term-dump.sh
adb shell touch /sdcard/vibe/term_dump_req
sleep 1
adb shell cat /sdcard/vibe/term_dump.txt
