#!/data/data/com.vibe.os/files/usr/bin/bash
# adb from the phone to itself over Wireless debugging (Android 11+), so the
# terminal can run commands as the shell user (uid 2000): /proc/stat,
# thermal, dumpsys and friends that SELinux denies to the app.
#
#   adb-self.sh pair [PORT] CODE one time: Settings > Developer options >
#                                Wireless debugging > Pair with pairing code
#                                (PORT found via mDNS when omitted)
#   adb-self.sh pair-wait [SECS] the same, but without leaving Settings: the
#                                pairing popup and its port die as soon as you
#                                switch back to the terminal. Start this in
#                                the background first, open the popup, then
#                                write "PORT CODE" (or just "CODE") to
#                                /sdcard/berry-os/vibe/data/adb-pair.req
#                                (adb shell from a computer, or split screen).
#                                It pairs, connects, logs to adb-pair.log.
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

# adb (android-tools 37) reads its key dir only from $HOME/.android; the
# $PREFIX/bin/adb wrapper points HOME at the private home, and so does this,
# in case an older wrapper without that line is installed.
export HOME=/data/data/com.vibe.os/files/home
ADB_DIR="$HOME/.android"
mkdir -p "$ADB_DIR" && chmod 700 "$ADB_DIR"
STATE="$ADB_DIR/berrry-self-port"
HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
HELPER="$HERE/shell-helper/sysmon.sh"

command -v adb >/dev/null || { echo "adb not installed (android-tools package)"; exit 2; }

serial() { echo "127.0.0.1:$(cat "$STATE" 2>/dev/null)"; }

connected() {
  local s; s=$(serial)
  adb devices 2>/dev/null | grep -q "^$s[[:space:]]*device$"
}

mdns_port() {
  # _adb-tls-connect._tcp  <name>  <ip>:<port>   ($1: connect | pairing)
  adb mdns services 2>/dev/null | awk -v t="_adb-tls-${1:-connect}" '$0 ~ t {n = split($NF, a, ":"); print a[n]; exit}'
}

cmd_pair() {
  local port code
  if [ $# -ge 2 ]; then port=$1; code=$2; else port=$(mdns_port pairing || true); code=${1:-}; fi
  [ -n "$code" ] || { echo "usage: $0 pair [PORT] CODE"; exit 2; }
  [ -n "$port" ] || { echo "no pairing port: pass the one in the Pair with pairing code popup"; exit 2; }
  adb pair "127.0.0.1:$port" "$code"
}

cmd_pair_wait() {
  local req=/sdcard/berry-os/vibe/data/adb-pair.req end=$(( $(date +%s) + ${1:-300} )) line
  rm -f "$req"
  echo "waiting for $req (\"PORT CODE\" or \"CODE\")"
  while [ "$(date +%s)" -lt "$end" ]; do
    if [ -s "$req" ]; then
      line=$(cat "$req"); rm -f "$req"
      # shellcheck disable=SC2086
      cmd_pair $line && { cmd_connect; exit 0; }
      exit 1
    fi
    sleep 1
  done
  echo "timed out"; exit 1
}

cmd_connect() {
  local port="${1:-}"
  [ -n "$port" ] || port=$(mdns_port connect || true)
  [ -n "$port" ] || port=$(cat "$STATE" 2>/dev/null || true)
  [ -n "$port" ] || { echo "no port: pass the one on the Wireless debugging screen"; exit 2; }
  echo "$port" > "$STATE"
  adb connect "127.0.0.1:$port"
  connected || { echo "not connected (is Wireless debugging on, and paired?)"; exit 1; }
}

need() { connected || cmd_connect; }

case "${1:-status}" in
  pair)    shift; cmd_pair "$@" ;;
  pair-wait) shift; cmd_pair_wait "${1:-300}" ;;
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
  *)       sed -n '2,29p' "$0"; exit 2 ;;
esac
