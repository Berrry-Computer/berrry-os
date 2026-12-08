#!/bin/sh
# Glide on bare metal: one benchmark run of winetest's gpsbench scenario
# (docs/berrry-wine.md, "Glide on bare metal") in QEMU or DOSBox-X, on an
# image built with
#
#   WINE_DATA=<data root with the demos> tools/baremetal/mk-image.sh --wine \
#     --wine-apps 'nfs2se_glide_demo nfs3_glide_demo' --no-soundfont \
#     --gps null|cpu --boot 'app.winetest@full()' \
#     --boot-params '{"run":"gpsbench","shotDir":"bench","reps":"3","benchSec":"20"}'
#
#   tools/baremetal/gps-bench.sh qemu|dosbox TAG [LIMIT_SEC] [-- run-*.sh args]
#
# Waits for `done pass=` on serial (or LIMIT_SEC, default 1500), stops the
# emulator it started, and leaves in build/gps-bench/TAG/: serial.log, the
# [gpsbench] JSON lines (bench.jsonl), the load average at the start and the
# end, and the executor's last frames copied off the data partition as PNGs
# (bench-<id>-<rep>.png; needs magick, else the PPMs), and in QEMU a
# screendump per bench row (screen-N.png).
# Images contain third-party programs: local only, never publish.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
EMU="${1:?qemu|dosbox}"
TAG="${2:?tag}"
shift 2
LIMIT=1500
case "${1:-}" in [0-9]*) LIMIT="$1"; shift ;; esac
if [ "${1:-}" = "--" ]; then shift; fi
IMG="$ROOT/build/baremetal/disk.img"
RES="$ROOT/build/gps-bench/$TAG"
mkdir -p "$RES"
uptime > "$RES/load.txt"
case "$EMU" in
  qemu)
    QEMU_OUT="$RES" QEMU_SOCK="${QEMU_SOCK:-/tmp/berrry-gpsbench-$(id -u).sock}" \
      sh "$ROOT/tools/baremetal/run-qemu.sh" --no-build --bg --headless --mem 1536 --net none "$@"
    SERIAL="$RES/serial.log"
    PID="$(cat "$RES/qemu.pid")"
    ;;
  dosbox)
    # No window (docs/baremetal-berrry-os.md, DOSBox-X); SDL_VIDEODRIVER=cocoa
    # for --voodoo opengl.
    SDL_VIDEODRIVER="${SDL_VIDEODRIVER:-dummy}" sh "$ROOT/tools/baremetal/run-dosbox.sh" --no-build --mem 1024 --net none "$@" > "$RES/dosbox.out" 2>&1 &
    PID=$!
    # The kernel mirrors serial to port 0xE9, which DOSBox-X logs at once
    # on stdout (the paced UART file lags by minutes).
    SERIAL="$RES/dosbox.out"
    IMG="$ROOT/build/baremetal/dosbox-disk.img"
    ;;
  *) echo "qemu or dosbox" >&2; exit 2 ;;
esac
echo "pid $PID, serial $SERIAL, limit ${LIMIT}s"
t=0
rows=0
while [ "$t" -lt "$LIMIT" ]; do
  if grep -q 'done pass=' "$SERIAL" 2>/dev/null; then break; fi
  # QEMU: the screen as each bench row lands (the null executor keeps no
  # frame of its own, and the data partition's copy needs a clean stop).
  n=$(grep -ac '\[gpsbench\] {' "$SERIAL" 2>/dev/null || true)
  if [ "$EMU" = qemu ] && [ "${n:-0}" -gt "$rows" ]; then
    rows=$n
    QEMU_SOCK="${QEMU_SOCK:-/tmp/berrry-gpsbench-$(id -u).sock}" sh "$ROOT/tools/baremetal/qmon.sh" "screendump $RES/screen-$rows.png -f png" >/dev/null 2>&1 || true
  fi
  kill -0 "$PID" 2>/dev/null || break
  # (a background script: the wait is the point)
  sleep 5
  t=$((t + 5))
done
kill -9 "$PID" 2>/dev/null || true
if [ "$EMU" = dosbox ]; then sed -n 's/.*Bochs port E9h: //p' "$SERIAL" > "$RES/serial.log"; fi
uptime >> "$RES/load.txt"
grep -a '\[gpsbench\] {' "$RES/serial.log" | sed 's/.*\[gpsbench\] //' > "$RES/bench.jsonl" || true
grep -a 'gpsbench\|winetest\] \(PASS\|FAIL\|done\)\|gps:' "$RES/serial.log" | tail -20
# The frames: data partition (sector 131072), /data/bench/.
OFF=$((131072 * 512))
for f in $(mdir -b -i "$IMG@@$OFF" ::/data/bench 2>/dev/null | grep -i '\.ppm$' || true); do
  b="$(basename "$f")"
  mcopy -o -i "$IMG@@$OFF" "$f" "$RES/$b" 2>/dev/null || continue
  if command -v magick >/dev/null 2>&1; then magick "$RES/$b" "$RES/${b%.ppm}.png" && rm -f "${RES:?}/${b:?}"; fi
done
echo "results: $RES ($(wc -l < "$RES/bench.jsonl" | tr -d ' ') bench rows, after ${t}s)"
