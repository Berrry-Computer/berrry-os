#!/bin/bash
# Show app logs. Usage: ./scripts/logs.sh [count]
N="${1:-50}"
adb logcat -d | grep -E "Vibe|JSC" | tail -n "$N"
