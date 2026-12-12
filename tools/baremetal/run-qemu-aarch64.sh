#!/bin/sh
# Boot the aarch64 flavor of Berrry OS (bare metal) in QEMU.
#
#   tools/baremetal/run-qemu-aarch64.sh [--board virt|raspi3|raspi4] [--tcg]
#                                       [--no-build] [--demo] [--boot SPEC]
#                                       [--headless] [--bg] [--shot OUT.png --after SEC]
#                                       [--net none|user] [--mem MB] [--gic 2|3] [--mouse]
#                                       [--no-disk] [--no-sd] [--no-usb]
#                                       [--audio OUT.wav|none|coreaudio]
#
# --board virt (default): QEMU `virt`, the kernel ELF by -kernel, ramfb for the
#   screen, virtio-mmio keyboard + tablet (+ virtio-net with --net user).
#   On an Apple Silicon Mac it runs under hvf (`-accel hvf -cpu host`);
#   --tcg forces the emulator (`-cpu cortex-a72`).
# The data disk: build/baremetal-aarch64-virt/disk.img (mk-image.sh makes it,
#   claude/install.sh --arch aarch64 fills it) as a virtio-blk-device when it
#   exists; --no-disk leaves it off.
# --mouse: a virtio mouse (relative) instead of the tablet, for scripts:
#   the monitor's `mouse_move dx dy` only sends relative motion, which an
#   absolute tablet ignores. Start from mouse_move -2000 -2000 (top-left).
# --audio OUT.wav (virt only): a virtio-sound-device (virtio_snd.zig) whose
#   output QEMU records to OUT.wav (44.1 kHz s16); `none` or `coreaudio` for
#   the other backends. The kernel picks it up as its sound card (env.pcm,
#   wine's waveOut). The Pi boards have no sound driver.
# --board raspi3|raspi4: QEMU `raspi3b`/`raspi4b` with kernel8.img (the Pi
#   firmware path: loaded at 0x80000), the mailbox framebuffer, PL011 serial,
#   sd.img as the SD card (--no-sd: none), and on the DWC2 USB port a hub
#   with a usb-kbd and a usb-tablet (--no-usb: none; --net user adds a
#   usb-net; --mouse: a usb-mouse instead of the tablet). The serial port
#   types too. Always TCG.
# --bg / --shot / --after / --headless: as run-qemu.sh; the monitor socket is
#   /tmp/berrry-qemu-a64-UID.sock (QEMU_SOCK overrides), so the i386 script's
#   qmon.sh drives it: QEMU_SOCK=/tmp/berrry-qemu-a64-$(id -u).sock qmon.sh 'sendkey a'
# QEMU_OUT: where serial.log and qemu.pid go (default the board's build dir).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
BOARD=virt
BUILD=1
BG=0
HEADLESS=0
SHOT=""
AFTER=8
MKARGS=""
TCG=0
NET=none
MEM=1024
GIC=2
POINTER=virtio-tablet-device
AUDIO=""
DISK=1
SD=1
USB=1
while [ $# -gt 0 ]; do
  case "$1" in
    --board) BOARD="$2"; shift ;;
    --tcg) TCG=1 ;;
    --demo) MKARGS="$MKARGS --demo" ;;
    --boot) MKARGS="$MKARGS --boot $2"; shift ;;
    --no-build) BUILD=0 ;;
    --headless) HEADLESS=1 ;;
    --bg) BG=1 ;;
    --shot) SHOT="$2"; HEADLESS=1; BG=1; shift ;;
    --after) AFTER="$2"; shift ;;
    --net) NET="$2"; shift ;;
    --mem) MEM="$2"; shift ;;
    --gic) GIC="$2"; shift ;;
    --mouse) POINTER=virtio-mouse-device ;;
    --no-disk) DISK=0 ;;
    --no-sd) SD=0 ;;
    --no-usb) USB=0 ;;
    --audio) AUDIO="$2"; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done
OUT="$ROOT/build/baremetal-aarch64-$BOARD"
# shellcheck disable=SC2086
[ "$BUILD" = 1 ] && sh "$ROOT/tools/baremetal/mk-image.sh" --arch aarch64 --board "$BOARD" $MKARGS

SOCK="${QEMU_SOCK:-/tmp/berrry-qemu-a64-$(id -u).sock}"
QEMU="${QEMU:-qemu-system-aarch64}"
RUN="${QEMU_OUT:-$OUT}"
mkdir -p "$RUN"
DISPLAY_ARG=""
[ "$HEADLESS" = 1 ] && DISPLAY_ARG="-display none"
case "$BOARD" in
  virt)
    if [ "$TCG" = 0 ] && [ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ]; then
      ACCEL="-accel hvf -cpu host"
    else
      ACCEL="-accel tcg -cpu cortex-a72"
    fi
    QEMU_ARGS="-M virt,gic-version=$GIC $ACCEL -m $MEM -kernel $OUT/zig-out/bin/berrry.elf"
    # force-legacy=false: virtio 1.x (modern) register layout, the only one
    # virtio_mmio.zig speaks.
    QEMU_ARGS="$QEMU_ARGS -device ramfb -global virtio-mmio.force-legacy=false"
    QEMU_ARGS="$QEMU_ARGS -device virtio-keyboard-device -device $POINTER"
    if [ "$DISK" = 1 ] && [ -f "$OUT/disk.img" ]; then
      QEMU_ARGS="$QEMU_ARGS -drive if=none,id=d0,format=raw,file=$OUT/disk.img -device virtio-blk-device,drive=d0"
    fi
    case "$AUDIO" in
      "") ;;
      none|coreaudio) QEMU_ARGS="$QEMU_ARGS -audiodev $AUDIO,id=snd -device virtio-sound-device,audiodev=snd" ;;
      *) case "$AUDIO" in /*) ;; *) AUDIO="$PWD/$AUDIO" ;; esac  # qemu -daemonize runs in /
         QEMU_ARGS="$QEMU_ARGS -audiodev wav,id=snd,path=$AUDIO -device virtio-sound-device,audiodev=snd" ;;
    esac
    case "$NET" in
      none) QEMU_ARGS="$QEMU_ARGS -nic none" ;;
      user) QEMU_ARGS="$QEMU_ARGS -netdev user,id=n0 -device virtio-net-device,netdev=n0" ;;
      *) echo "unknown --net $NET" >&2; exit 2 ;;
    esac ;;
  raspi3|raspi4)
    QEMU_ARGS="-M ${BOARD}b -kernel $OUT/zig-out/bin/kernel8.img"
    # The SD card (mk-image.sh's sd.img): partition 2 is /vibe/state + /vibe/data.
    [ "$SD" = 1 ] && [ -f "$OUT/sd.img" ] && QEMU_ARGS="$QEMU_ARGS -drive if=sd,format=raw,file=$OUT/sd.img"
    # USB on the DWC2 (usb_dwc2.zig): a hub like a real Pi 3B's LAN9514,
    # then keyboard + tablet (+ usb-net with --net user) behind it.
    if [ "$USB" = 1 ]; then
      USBPTR=usb-tablet; [ "$POINTER" = virtio-mouse-device ] && USBPTR=usb-mouse
      QEMU_ARGS="$QEMU_ARGS -device usb-hub,bus=usb-bus.0,port=1 -device usb-kbd,bus=usb-bus.0,port=1.1 -device $USBPTR,bus=usb-bus.0,port=1.2"
      [ "$NET" = user ] && QEMU_ARGS="$QEMU_ARGS -netdev user,id=n0 -device usb-net,netdev=n0,bus=usb-bus.0,port=1.3"
    fi ;;
  *) echo "unknown --board $BOARD" >&2; exit 2 ;;
esac
QEMU_ARGS="$QEMU_ARGS -no-reboot"

if [ "$BG" = 0 ]; then
  # shellcheck disable=SC2086
  exec "$QEMU" $QEMU_ARGS $DISPLAY_ARG -serial stdio -monitor unix:"$SOCK",server,nowait
fi

# The serial port is also a socket ($SSOCK) so a script can type into it
# (a Pi's keyboard without USB): printf '42\r' | nc -U "$SSOCK".
SSOCK="${SOCK%.sock}.serial.sock"
# QMP ($QSOCK) for what HMP cannot do, e.g. an absolute tablet tap:
# input-send-event with abs axes 0..32767 (build/bm-pi style scripts).
QSOCK="${SOCK%.sock}.qmp.sock"
rm -f "$SOCK" "$SSOCK" "$QSOCK" "$RUN/serial.log"
# shellcheck disable=SC2086
"$QEMU" $QEMU_ARGS $DISPLAY_ARG -chardev socket,id=ser0,path="$SSOCK",server=on,wait=off,logfile="$RUN/serial.log" -serial chardev:ser0 \
  -monitor unix:"$SOCK",server,nowait -qmp unix:"$QSOCK",server,nowait -daemonize -pidfile "$RUN/qemu.pid"
echo "qemu pid $(cat "$RUN/qemu.pid"), monitor $SOCK, serial $RUN/serial.log (input: $SSOCK)"

if [ -n "$SHOT" ]; then
  case "$SHOT" in /*) ;; *) SHOT="$PWD/$SHOT" ;; esac  # qemu -daemonize runs in /
  sleep "$AFTER"
  QEMU_SOCK="$SOCK" sh "$ROOT/tools/baremetal/qmon.sh" "screendump $SHOT -f png" >/dev/null
  sleep 1
  QEMU_SOCK="$SOCK" sh "$ROOT/tools/baremetal/qmon.sh" quit >/dev/null 2>&1 || true
  echo "screenshot: $SHOT"
  cat "$RUN/serial.log"
fi
