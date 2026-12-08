#!/bin/bash
# Does a Linux guest (GPL flavor, BERRRY_LINUXKIT=1) keep running while Berrry
# is in the background? docs/ios-berrry-os.md, "Linux guest: the GPL flavor".
#
#   tools/ios/linuxkit-background-probe.sh [--attach] KEEPALIVE(0|1) OUT [MARKS]
#
# --attach: for a launch from the home-screen icon (devicectl launches are
# "not managed" by RunningBoard, so they are never suspended). Writes the
# probe settings to Documents/linux/probe-bg.env, which the Debug app reads
# when it has no environment, then waits (up to 10 min) for a person to tap
# the Berrry icon and press Home. The probes are timed from the app's own
# "app: background" line in Documents/linux/probe-bg.log. probe-bg.env is
# removed at the end, so later launches start no probe.
#
# Launches the installed Debug app with devicectl (no XCTest runner and no
# debugger attached: a UI test's app is killed by testmanagerd the moment the
# test ends, and one the runner still holds is never suspended), with the
# Debug-only BERRRY_LINUX_PROBE_BG hook starting the guest probe server
# (/usr/local/bin/probe-srv: 127.0.0.1:7070 + a 5 s heartbeat in
# /root/hb.log). Once it answers, opens Settings to send Berrry to the
# background, then probes the port through iproxy at MARKS seconds (default
# 10,60,300) and reads the heartbeat log for gaps. The device syslog goes to
# OUT.syslog (grep it for "com.berrry.os" RunningBoard lines and "berrry:").
# The device must be unlocked. IPAD_UDID from tools/devices.env.
set -u
ATTACH=0; if [[ "${1:-}" == --attach ]]; then ATTACH=1; shift; fi
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$ROOT/tools/devices.sh"
berrry_load_devices "$ROOT"
KA=${1:?keepalive 0 or 1}; OUT=${2:?output file}; MARKS=${3:-10,60,300}
U=${IPAD_UDID:?set IPAD_UDID}
: > "$OUT"
idevicesyslog -u "$U" > "$OUT.syslog" 2>&1 & SYSLOG=$!
trap 'kill $SYSLOG 2>/dev/null' EXIT
AFC=(afcclient -u "$U" --container com.berrry.os --)
if (( ATTACH )); then
  ENVF="$OUT.probe-bg.env"
  printf 'BERRRY_LINUX_PROBE_BG=linux /usr/local/bin/probe-srv\nBERRRY_LINUX_KEEPALIVE=%s\n' "$KA" > "$ENVF"
  "${AFC[@]}" rm /Documents/linux/probe-bg.log >/dev/null 2>&1
  if ! "${AFC[@]}" put "$ENVF" /Documents/linux/probe-bg.env > "$OUT.launch.log" 2>&1; then
    echo "afc put failed: $(cat "$OUT.launch.log")" | tee -a "$OUT"; exit 1
  fi
  trap 'kill $SYSLOG 2>/dev/null; "${AFC[@]}" rm /Documents/linux/probe-bg.env >/dev/null 2>&1' EXIT
  echo "ready: swipe Berrry away if it is running, tap its icon, wait ~10 s, press Home" >&2
elif ! xcrun devicectl device process launch --device "$U" --terminate-existing \
  --environment-variables "{\"BERRRY_LINUX_PROBE_BG\":\"linux /usr/local/bin/probe-srv\",\"BERRRY_LINUX_KEEPALIVE\":\"$KA\"}" \
  com.berrry.os > "$OUT.launch.log" 2>&1; then
  echo "launch failed (locked?): $(grep -m1 -o 'Unable to launch[^.]*' "$OUT.launch.log")" | tee -a "$OUT"; exit 1
fi
echo "keepalive=$KA attach=$ATTACH" >> "$OUT"
python3 -I - "$U" "$MARKS" "$OUT" "$ATTACH" <<'PY' >> "$OUT"
import os, socket, subprocess, sys, time
udid, marks, out = sys.argv[1], [int(m) for m in sys.argv[2].split(",")], sys.argv[3]
attach = sys.argv[4] == "1"
def bg_from_app_log():
    # Last "app: background" line the app wrote (its own clock), or None.
    dst = out + ".probe-bg.log"
    if os.path.exists(dst): os.remove(dst)  # afcclient get does not overwrite
    subprocess.run(["afcclient", "-u", udid, "--container", "com.berrry.os", "--", "get",
                    "/Documents/linux/probe-bg.log", dst], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    t = None
    if os.path.exists(dst):
        for line in open(dst, errors="replace"):
            if "app: background" in line: t = float(line.split()[0])
            elif "app: foreground" in line: t = None
    return t
ip = subprocess.Popen(["iproxy", "-u", udid, "17070:7070"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
def probe():
    t = time.time()
    try:
        s = socket.create_connection(("127.0.0.1", 17070), 5); s.settimeout(5)
        d = s.recv(200).decode().strip(); s.close()
        return ("OK %.0f ms: %s" % ((time.time() - t) * 1000, d)) if d else "no reply"
    except Exception as e:
        return "FAIL %r" % e
try:
    t0 = time.time(); up = "never"
    while time.time() - t0 < (600 if attach else 180):
        up = probe()
        if up.startswith("OK"): break
        time.sleep(1)
    print("foreground: %s" % up, flush=True)
    if not up.startswith("OK"): sys.exit(1)
    if attach:
        bg = None
        while bg is None and time.time() - t0 < 900:
            time.sleep(2); bg = bg_from_app_log()
        if bg is None: print("never went to the background"); sys.exit(1)
        print("background at %.3f (Home pressed, from probe-bg.log)" % bg, flush=True)
    else:
        subprocess.run(["xcrun", "devicectl", "device", "process", "launch", "--device", udid, "com.apple.Preferences"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        bg = time.time()
        print("background at %.3f (Settings opened)" % bg, flush=True)
    for mark in marks:
        wait = bg + mark - time.time()
        if wait > 0: time.sleep(wait)
        print("bg %ds: %s" % (mark, probe()), flush=True)
finally:
    ip.terminate()
PY
bg=$(grep -o 'background at [0-9.]*' "$OUT" | awk '{print $3}')
if [[ -n "$bg" ]]; then
  "${AFC[@]}" get /Documents/linux/alpine/data/root/hb.log "$OUT.hb.log" >/dev/null 2>&1
  python3 -I - "$OUT.hb.log" "$bg" >> "$OUT" <<'PY'
import sys
bg = float(sys.argv[2]); prev = None; gaps = []
for line in open(sys.argv[1]):
    try: u = float(line.split()[0])
    except Exception: continue
    if u < bg - 60: continue
    if prev and u - prev > 7: gaps.append("%.0f..%.0f s" % (prev - bg, u - bg))
    prev = u
print("heartbeat: last at +%.0f s after background; gaps > 7 s: %s" % ((prev or bg) - bg, gaps or "none"))
PY
fi
cat "$OUT"
