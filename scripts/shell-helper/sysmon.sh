#!/system/bin/sh
# Runs as the adb shell user (uid 2000), started by scripts/adb-self.sh.
# Apps cannot read /proc/stat, /proc/net/dev, /proc/diskstats, thermal zones
# or power_supply; shell can. Every INTERVAL seconds this dumps the raw files
# as "@@ <section>" blocks into the app's data dir, where app.sysmon parses
# them (lib/_sysstats.js shellStats) and prefers them over its estimates
# while the file is fresh. Raw counters only: the app does the deltas.
#
#   sh sysmon.sh [INTERVAL] [OUT]
#
# One instance: a new start kills the previous one via the pid file.

INTERVAL="${1:-2}"
OUT="${2:-/sdcard/berry-os/vibe/data/sysmon-shell.txt}"
PIDF=/data/local/tmp/berrry-sysmon.pid
TOP_EVERY=5          # top (~1s) and dumpsys thermalservice: every Nth tick

if [ -f "$PIDF" ]; then
  old=$(cat "$PIDF" 2>/dev/null)
  [ -n "$old" ] && [ "$old" != "$$" ] && kill "$old" 2>/dev/null
fi
echo $$ > "$PIDF"

PS=/sys/class/power_supply/battery
n=0
top_out=""
thermal_out=""
while :; do
  if [ $((n % TOP_EVERY)) -eq 0 ]; then
    # Second frame of two: the first one's %CPU covers time since boot.
    # -s 1: sort by the first -o column (%CPU); drop top itself.
    # 16 candidates: the app drops kernel threads and shows what fits.
    top_out=$(top -b -q -n 2 -d 1 -m 17 -s 1 -o %CPU,RES,NAME 2>/dev/null | tail -n 17 | grep -v ' top$' | head -n 16)
    # Thermal zones are SELinux-denied even to shell; the thermal HAL is not.
    thermal_out=$(dumpsys thermalservice 2>/dev/null | sed -n '/Current temperatures from HAL/,/^[A-Z]/s/.*mValue=\([-0-9.]*\).*mName=\([^,]*\).*/\2 \1/p')
  fi
  n=$((n + 1))
  {
    echo "@@ stat";    cat /proc/stat 2>/dev/null | grep '^cpu'
    echo "@@ load";    cat /proc/loadavg 2>/dev/null
    echo "@@ net";     cat /proc/net/dev 2>/dev/null
    echo "@@ disk";    cat /proc/diskstats 2>/dev/null   # denied on Android 14
    echo "@@ thermal"; echo "$thermal_out"
    echo "@@ battery"
    for f in capacity status temp voltage_now current_now; do
      echo "$f $(cat "$PS/$f" 2>/dev/null)"
    done
    echo "@@ top";     echo "$top_out"
  } > "$OUT.tmp" 2>/dev/null && mv -f "$OUT.tmp" "$OUT"
  sleep "$INTERVAL"
done
