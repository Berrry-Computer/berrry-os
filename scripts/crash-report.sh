#!/bin/bash
# Capture Vibe crash/debug context. Works on-device or from a desktop with adb.
set -e

COUNT=300
LIVE=0
CLEAR=0
OUT=""
OPEN_REPORT=1
FILTER='Vibe|JSC|VibeJSC|VibeLoader|VibeHotReload|VibeInput|VibeImage|VibeWebView|com\.vibe\.os|libvibe|Fatal signal|FATAL EXCEPTION|Abort message|backtrace|tombstone|signal [0-9]+|pid:|ABI:|Build fingerprint|DEBUG|crash'

usage() {
  cat <<'EOF'
Usage: bash scripts/crash-report.sh [options]

Options:
  -n, --count N     Number of filtered lines to include (default: 300)
  -o, --out PATH    Save report to PATH (default: vibe/data/debug/crash-*.log)
  -l, --live        Stream matching logs instead of writing a report
  -c, --clear       Clear logcat buffers before reproducing a crash
  --stdout          Print report to stdout instead of saving
  -h, --help        Show this help

Examples:
  bash scripts/crash-report.sh --clear
  # reproduce the crash
  bash scripts/crash-report.sh
  bash scripts/crash-report.sh --live
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -n|--count)
      COUNT="${2:?missing count}"
      shift 2
      ;;
    -o|--out)
      OUT="${2:?missing output path}"
      shift 2
      ;;
    -l|--live)
      LIVE=1
      shift
      ;;
    -c|--clear)
      CLEAR=1
      shift
      ;;
    --stdout)
      OPEN_REPORT=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -d /sdcard/berry-os/vibe/android ] && [ -w /sdcard/berry-os/vibe ]; then
  LOGCAT=(logcat)
  DEVICE_MODE="on-device"
else
  if ! command -v adb >/dev/null 2>&1; then
    echo "adb not found and this does not look like the on-device repo." >&2
    exit 1
  fi
  LOGCAT=(adb logcat)
  DEVICE_MODE="adb"
fi

filter_logs() {
  if command -v rg >/dev/null 2>&1; then
    rg -i "$FILTER"
  else
    grep -Ei "$FILTER"
  fi
}

if [ "$CLEAR" = "1" ]; then
  "${LOGCAT[@]}" -c -b main -b crash -b system
  echo "Cleared main/crash/system logcat buffers ($DEVICE_MODE)."
  [ "$LIVE" = "0" ] && exit 0
fi

if [ "$LIVE" = "1" ]; then
  "${LOGCAT[@]}" -b main -b crash -b system | filter_logs
  exit 0
fi

if [ "$OPEN_REPORT" = "1" ] && [ -z "$OUT" ]; then
  mkdir -p vibe/data/debug
  OUT="vibe/data/debug/crash-$(date +%Y%m%d-%H%M%S).log"
fi

{
  echo "Vibe crash report"
  echo "timestamp: $(date -Iseconds)"
  echo "mode: $DEVICE_MODE"
  echo "buffers: main crash system"
  echo "filter: $FILTER"
  echo
  "${LOGCAT[@]}" -d -b main -b crash -b system | filter_logs | tail -n "$COUNT"
} | {
  if [ "$OPEN_REPORT" = "1" ]; then
    tee "$OUT" >/dev/null
  else
    cat
  fi
}

if [ "$OPEN_REPORT" = "1" ]; then
  echo "Crash report saved to $OUT"
fi
