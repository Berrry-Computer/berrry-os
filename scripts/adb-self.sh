#!/data/data/com.vibe.os/files/usr/bin/bash
# adb from the phone to itself over Wireless debugging (Android 11+), so the
# terminal can run commands as the shell user (uid 2000): /proc/stat,
# thermal, dumpsys and friends that SELinux denies to the app.
#
#   adb-self.sh pair PORT CODE   one time: Settings > Developer options >
#                                Wireless debugging > Pair with pairing code
#   adb-self.sh connect [PORT]   after each reboot / Wi-Fi toggle; PORT is the
#                                one on the Wireless debugging screen (found
#                                via mDNS when omitted)
#   adb-self.sh sysmon [SECS]    start scripts/shell-helper/sysmon.sh as shell
#                                (app.sysmon picks its output up)
#   adb-self.sh stop             stop the sysmon helper
#   adb-self.sh status           connection + helper state
#   adb-self.sh shell [CMD...]   anything else, as shell
#
# The adb key lives in the private home (not /sdcard): whoever holds it gets a
# shell on this phone while Wireless debugging is on.
set -euo pipefail

export ANDROID_USER_HOME=/data/data/com.vibe.os/files/home/.android
mkdir -p "$ANDROID_USER_HOME"
STATE="$ANDROID_USER_HOME/berrry-self-port"
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
HELPER="$HERE/shell-helper/sysmon.sh"

command -v adb >/dev/null || { echo "adb not installed (android-tools package)"; exit 2; }

serial() { echo "127.0.0.1:$(cat "$STATE" 2>/dev/null)"; }

connected() {
  local s; s=$(serial)
  adb devices 2>/dev/null | grep -q "^$s[[:space:]]*device$"
}

mdns_port() {
  # _adb-tls-connect._tcp  <name>  <ip>:<port>
  adb mdns services 2>/dev/null | awk '/_adb-tls-connect/ {n = split($NF, a, ":"); print a[n]; exit}'
}

cmd_connect() {
  local port="${1:-}"
  [ -n "$port" ] || port=$(mdns_port || true)
  [ -n "$port" ] || port=$(cat "$STATE" 2>/dev/null || true)
  [ -n "$port" ] || { echo "no port: pass the one on the Wireless debugging screen"; exit 2; }
  echo "$port" > "$STATE"
  adb connect "127.0.0.1:$port"
  connected || { echo "not connected (is Wireless debugging on, and paired?)"; exit 1; }
}

need() { connected || cmd_connect; }

case "${1:-status}" in
  pair)    [ $# -ge 3 ] || { echo "usage: $0 pair PORT CODE"; exit 2; }
           adb pair "127.0.0.1:$2" "$3" ;;
  connect) shift; cmd_connect "${1:-}" ;;
  sysmon)  need
           s=$(serial)
           # setsid + nohup: the helper outlives this adb session.
           adb -s "$s" shell "setsid nohup sh '$HELPER' '${2:-2}' </dev/null >/dev/null 2>&1 &"
           sleep 3
           ls -la /sdcard/berry-os/vibe/data/sysmon-shell.txt ;;
  stop)    need
           adb -s "$(serial)" shell 'kill $(cat /data/local/tmp/berrry-sysmon.pid) 2>/dev/null; rm -f /data/local/tmp/berrry-sysmon.pid' ;;
  status)  if connected; then echo "connected $(serial)"; else echo "not connected"; fi
           f=/sdcard/berry-os/vibe/data/sysmon-shell.txt
           if [ -f "$f" ]; then
             echo "helper output age: $(( $(date +%s) - $(stat -c %Y "$f") ))s"
           else
             echo "helper: no output"
           fi ;;
  shell)   need; shift; adb -s "$(serial)" shell "$@" ;;
  *)       sed -n '2,20p' "$0"; exit 2 ;;
esac
