#!/bin/bash
# Dump the terminal's screen text from the device (all live tabs, or one).
# Usage: ./scripts/term-dump.sh [tab]
# Over the control protocol (terminal.dump, docs/control-protocol.md); on the
# device itself drop --adb. jq prints the lines; without it, the JSON.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
args=(--adb --quiet terminal dump)
[ $# -gt 0 ] && args+=(--tab "$1")
if command -v jq >/dev/null 2>&1; then
  node "$ROOT/scripts/vibe-data" "${args[@]}" | jq -r '.tabs[] | "--- tab \(.tab)\(if .alive then "" else " (exited)" end)", .lines[]'
else
  node "$ROOT/scripts/vibe-data" "${args[@]}"
fi
