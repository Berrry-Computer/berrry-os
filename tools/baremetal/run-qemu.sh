#!/bin/sh
# Boot Berrry OS (bare metal) in QEMU.
#
#   tools/baremetal/run-qemu.sh [--demo] [--no-build] [--boot SPEC] [--headless]
#                               [--bg] [--shot OUT.png --after SEC]
#                               [--audio OUT.wav|none|coreaudio] [--ac97]
#
# Foreground (default): QEMU window, serial on this terminal (-serial stdio).
# --bg: run detached; serial -> build/baremetal/serial.log, pid ->
#   build/baremetal/qemu.pid, monitor socket /tmp/berrry-qemu-UID.sock (drive it
#   with tools/baremetal/qmon.sh: sendkey, mouse_move, screendump).
# --shot OUT.png --after SEC: headless, wait SEC seconds, screendump to a PNG,
#   quit, print the serial log.
# --audio OUT.wav: an SB16 (ISA, 0x220, IRQ 5, DMA 1/5) whose output QEMU
#   records to OUT.wav (44.1 kHz stereo s16); `none` or `coreaudio` for the
#   card without a recording. --ac97: the card is an AC97 (PCI) instead.
#   Build the image first for a boot test tone:
#   mk-image.sh --audiotest 'tone 440 1000'; run-qemu.sh --no-build --audio x.wav
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
OUT="$ROOT/build/baremetal"
BUILD=1
BG=0
HEADLESS=0
SHOT=""
AFTER=8
MKARGS=""
AUDIO=""
CARD=sb16
while [ $# -gt 0 ]; do
  case "$1" in
    --demo) MKARGS="$MKARGS --demo" ;;
    --boot) MKARGS="$MKARGS --boot $2"; shift ;;
    --no-build) BUILD=0 ;;
    --headless) HEADLESS=1 ;;
    --bg) BG=1 ;;
    --shot) SHOT="$2"; HEADLESS=1; BG=1; shift ;;
    --after) AFTER="$2"; shift ;;
    --audio) AUDIO="$2"; shift ;;
    --ac97) CARD=AC97 ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done
# shellcheck disable=SC2086
[ "$BUILD" = 1 ] && sh "$ROOT/tools/baremetal/mk-image.sh" $MKARGS

IMG="$OUT/disk.img"
# unix socket paths are limited to 104 bytes: keep it short
SOCK="${QEMU_SOCK:-/tmp/berrry-qemu-$(id -u).sock}"
DISPLAY_ARG=""
[ "$HEADLESS" = 1 ] && DISPLAY_ARG="-display none"
# -cpu pentium3: no SSE2 promises; the kernel is i586 + x87 only.
QEMU_ARGS="-machine pc -cpu pentium3 -m 512 -drive file=$IMG,format=raw,if=ide -vga std -no-reboot"
case "$AUDIO" in
  "") ;;
  none|coreaudio) QEMU_ARGS="$QEMU_ARGS -audiodev $AUDIO,id=snd -device $CARD,audiodev=snd" ;;
  *) case "$AUDIO" in /*) ;; *) AUDIO="$PWD/$AUDIO" ;; esac
     QEMU_ARGS="$QEMU_ARGS -audiodev wav,id=snd,path=$AUDIO -device $CARD,audiodev=snd" ;;
esac

if [ "$BG" = 0 ]; then
  # shellcheck disable=SC2086
  exec qemu-system-i386 $QEMU_ARGS $DISPLAY_ARG -serial stdio -monitor unix:"$SOCK",server,nowait
fi

rm -f "$SOCK" "$OUT/serial.log"
# shellcheck disable=SC2086
qemu-system-i386 $QEMU_ARGS $DISPLAY_ARG -serial file:"$OUT/serial.log" \
  -monitor unix:"$SOCK",server,nowait -daemonize -pidfile "$OUT/qemu.pid"
echo "qemu pid $(cat "$OUT/qemu.pid"), monitor $SOCK, serial $OUT/serial.log"

if [ -n "$SHOT" ]; then
  case "$SHOT" in /*) ;; *) SHOT="$PWD/$SHOT" ;; esac  # qemu -daemonize runs in /
  sleep "$AFTER"
  sh "$ROOT/tools/baremetal/qmon.sh" "screendump $SHOT -f png" >/dev/null
  sleep 1
  sh "$ROOT/tools/baremetal/qmon.sh" quit >/dev/null 2>&1 || true
  echo "screenshot: $SHOT"
  cat "$OUT/serial.log"
fi
