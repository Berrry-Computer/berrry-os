#!/bin/sh
# Boot Berrry OS (bare metal) in QEMU.
#
#   tools/baremetal/run-qemu.sh [--demo] [--no-build] [--boot SPEC] [--headless]
#                               [--bg] [--shot OUT.png --after SEC]
#                               [--audio OUT.wav|none|coreaudio] [--ac97|--hda]
#                               [--net ne2k-pci|ne2k-isa|e1000|e1000e|none] [--net-dump F.pcap]
#                               [--mem MB] [--gpu std|virtio-vga|virtio|virtio-vga-gl] [--qemu-cpu MODEL]
#                               [--arch x86_64 [--uefi]] [--disk ide|ahci|q35]
#
# --disk: where the image sits. ide (default): the i440FX's PIIX3 IDE
#   (the kernel uses bus-master DMA). ahci: the same machine plus an ICH9
#   AHCI controller (-device ahci) with the disk on SATA port 0. q35: the
#   q35 machine (ICH9: AHCI built in, no IDE). docs/baremetal-berrry-os.md.
# --arch x86_64: the x86_64 kernel (mk-image.sh --arch x86_64, Limine's own
#   protocol) in qemu-system-x86_64, image in build/baremetal-x86_64/.
#   --uefi boots it through QEMU's edk2 (OVMF) firmware instead of SeaBIOS.
#   The aarch64 flavor has its own script: run-qemu-aarch64.sh.
# Foreground (default): QEMU window, serial on this terminal (-serial stdio).
# --bg: run detached; serial -> build/baremetal/serial.log, pid ->
#   build/baremetal/qemu.pid, monitor socket /tmp/berrry-qemu-UID.sock (drive it
#   with tools/baremetal/qmon.sh: sendkey, mouse_move, screendump).
# --shot OUT.png --after SEC: headless, wait SEC seconds, screendump to a PNG,
#   quit, print the serial log.
# --audio OUT.wav: an SB16 (ISA, 0x220, IRQ 5, DMA 1/5) whose output QEMU
#   records to OUT.wav (44.1 kHz stereo s16); `none` or `coreaudio` for the
#   card without a recording. --ac97: the card is an AC97 (PCI) instead;
#   --hda: Intel HDA (-device intel-hda -device hda-duplex), what a modern PC has.
#   Build the image first for a boot test tone:
#   mk-image.sh --audiotest 'tone 440 1000'; run-qemu.sh --no-build --audio x.wav
# --net: the NIC, on QEMU user-mode networking (slirp: guest 10.0.2.15, the
#   host's 127.0.0.1 is 10.0.2.2, DNS 10.0.2.3). Default ne2k-pci (RTL8029);
#   ne2k-isa is an NE2000 at 0x300 IRQ 9. e1000e: an 82574L (8086:10d3). --net-dump writes a pcap.
# --mem MB: guest RAM (default 512; Claude Code wants 1536+, docs/baremetal-claude.md).
# --gpu: the display adapter. std (default): QEMU's std VGA, the kernel draws
#   on the VBE framebuffer Limine set up. virtio-vga: a VGA with VBE plus
#   virtio-gpu (1af4:1050); Limine boots in VBE, then the kernel switches to
#   virtio-gpu 2D (serial `gpu: virtio-gpu WxH scanout 0`; mk-image.sh
#   --gpu-size WxH picks another size). virtio: virtio-gpu-pci with no VGA at
#   all, so no VBE mode from the loader: the kernel takes the size from
#   virtio-gpu's display info. docs/baremetal-berrry-os.md, "Display".
#   virtio-vga-gl: virtio-vga with virgl (3D) on the host's GL, shown in a
#   cocoa window (`-display cocoa,gl=es`; QEMU_DISPLAY overrides): needs a
#   QEMU built with virglrenderer and its libraries, e.g.
#     QEMU=build/qemu-gl/v/bin/qemu-system-i386 \
#     QEMU_LIB=build/qemu-gl/v/lib run-qemu.sh --gpu virtio-vga-gl
#   (QEMU_LIB becomes QEMU's DYLD_FALLBACK_LIBRARY_PATH here: macOS drops
#   DYLD_* variables on the way through /bin/sh, so setting that one
#   outside does not reach QEMU.)
#   The kernel logs the host's capsets and a 3D self-test (`virgl:` lines,
#   hosts/baremetal/src/virgl.zig). --bg runs it in the background without
#   -daemonize (cocoa needs the main thread); screendump of a GL display is
#   black, so judge it by the serial log or a screen capture.
# QEMU: the qemu-system-i386 binary (default: the one on PATH). QEMU_SOCK: the
# monitor socket. QEMU_OUT: where serial.log and qemu.pid go (default
# build/baremetal), so two runs can share a checkout.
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
NET=ne2k-pci
NET_DUMP=""
MEM=512
GPU=std
QCPU=pentium3
ARCH=x86
UEFI=0
DISK=ide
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
    --hda) CARD=hda ;;
    --net) NET="$2"; shift ;;
    --net-dump) NET_DUMP="$2"; shift ;;
    --mem) MEM="$2"; shift ;;
    --gpu) GPU="$2"; shift ;;
    --qemu-cpu) QCPU="$2"; shift ;;
    --arch) ARCH="$2"; shift ;;
    --uefi) UEFI=1 ;;
    --disk) DISK="$2"; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done
if [ "$ARCH" = x86_64 ]; then
  OUT="$ROOT/build/baremetal-x86_64"
  MKARGS="$MKARGS --arch x86_64"
  [ "$QCPU" = pentium3 ] && QCPU=qemu64
elif [ "$ARCH" != x86 ]; then
  echo "--arch: x86 or x86_64 (aarch64: run-qemu-aarch64.sh)" >&2; exit 2
fi
# shellcheck disable=SC2086
[ "$BUILD" = 1 ] && sh "$ROOT/tools/baremetal/mk-image.sh" $MKARGS

IMG="$OUT/disk.img"
# unix socket paths are limited to 104 bytes: keep it short
SOCK="${QEMU_SOCK:-/tmp/berrry-qemu-$(id -u).sock}"
if [ "$ARCH" = x86_64 ]; then QEMU="${QEMU:-qemu-system-x86_64}"; else QEMU="${QEMU:-qemu-system-i386}"; fi
if [ -n "${QEMU_LIB:-}" ]; then DYLD_FALLBACK_LIBRARY_PATH="$QEMU_LIB"; export DYLD_FALLBACK_LIBRARY_PATH; fi
RUN="${QEMU_OUT:-$OUT}"
mkdir -p "$RUN"
DISPLAY_ARG=""
[ "$HEADLESS" = 1 ] && DISPLAY_ARG="-display none"
# -cpu pentium3: no SSE2 promises; the kernel is i586 + x87 only. An image
# built with mk-image.sh --cpu pentium4 (SSE2) needs an SSE2 model: --qemu-cpu n270 (Atom, 32-bit).
case "$GPU" in
  std) VGA="-vga std" ;;
  virtio-vga) VGA="-vga none -device virtio-vga" ;;
  virtio) VGA="-vga none -device virtio-gpu-pci" ;;
  virtio-vga-gl) VGA="-vga none -device virtio-vga-gl"; DISPLAY_ARG="${QEMU_DISPLAY:--display cocoa,gl=es}" ;;
  *) echo "unknown --gpu $GPU" >&2; exit 2 ;;
esac
case "$DISK" in
  ide) DRIVE="-machine pc -drive file=$IMG,format=raw,if=ide" ;;
  ahci) DRIVE="-machine pc -drive file=$IMG,format=raw,if=none,id=d0 -device ahci,id=ahci0 -device ide-hd,drive=d0,bus=ahci0.0" ;;
  q35) DRIVE="-machine q35 -drive file=$IMG,format=raw,if=none,id=d0 -device ide-hd,drive=d0,bus=ide.0" ;;
  *) echo "unknown --disk $DISK" >&2; exit 2 ;;
esac
QEMU_ARGS="$DRIVE -cpu $QCPU -m $MEM $VGA -no-reboot"
if [ "$UEFI" = 1 ]; then
  [ "$ARCH" = x86_64 ] || { echo "--uefi: with --arch x86_64" >&2; exit 2; }
  FW="$(dirname "$(dirname "$(command -v "$QEMU")")")/share/qemu/edk2-x86_64-code.fd"
  QEMU_ARGS="$QEMU_ARGS -drive if=pflash,format=raw,readonly=on,file=$FW"
fi
# HDA: the audiodev belongs to the codec, not the controller.
if [ "$CARD" = hda ]; then CARDDEV="intel-hda -device hda-duplex"; else CARDDEV="$CARD"; fi
case "$AUDIO" in
  "") ;;
  none|coreaudio) QEMU_ARGS="$QEMU_ARGS -audiodev $AUDIO,id=snd -device $CARDDEV,audiodev=snd" ;;
  *) case "$AUDIO" in /*) ;; *) AUDIO="$PWD/$AUDIO" ;; esac
     QEMU_ARGS="$QEMU_ARGS -audiodev wav,id=snd,path=$AUDIO -device $CARDDEV,audiodev=snd" ;;
esac
case "$NET" in
  ne2k-pci) NIC="-device ne2k_pci,netdev=n0" ;;
  ne2k-isa) NIC="-device ne2k_isa,iobase=0x300,irq=9,netdev=n0" ;;
  e1000) NIC="-device e1000,netdev=n0" ;;
  e1000e) NIC="-device e1000e,netdev=n0" ;;
  none) NIC="" ;;
  *) echo "unknown --net $NET" >&2; exit 2 ;;
esac
if [ -n "$NIC" ]; then
  QEMU_ARGS="$QEMU_ARGS -netdev user,id=n0 $NIC"
  if [ -n "$NET_DUMP" ]; then
    case "$NET_DUMP" in /*) ;; *) NET_DUMP="$PWD/$NET_DUMP" ;; esac
    QEMU_ARGS="$QEMU_ARGS -object filter-dump,id=d0,netdev=n0,file=$NET_DUMP"
  fi
else
  QEMU_ARGS="$QEMU_ARGS -nic none"
fi

if [ "$BG" = 0 ]; then
  # shellcheck disable=SC2086
  exec "$QEMU" $QEMU_ARGS $DISPLAY_ARG -serial stdio -monitor unix:"$SOCK",server,nowait
fi

rm -f "$SOCK" "$RUN/serial.log"
if [ "$GPU" = virtio-vga-gl ]; then
  # shellcheck disable=SC2086
  "$QEMU" $QEMU_ARGS $DISPLAY_ARG -serial file:"$RUN/serial.log" \
    -monitor unix:"$SOCK",server,nowait > "$RUN/qemu.out" 2>&1 &
  echo $! > "$RUN/qemu.pid"
else
  # shellcheck disable=SC2086
  "$QEMU" $QEMU_ARGS $DISPLAY_ARG -serial file:"$RUN/serial.log" \
    -monitor unix:"$SOCK",server,nowait -daemonize -pidfile "$RUN/qemu.pid"
fi
echo "qemu pid $(cat "$RUN/qemu.pid"), monitor $SOCK, serial $RUN/serial.log"

if [ -n "$SHOT" ]; then
  case "$SHOT" in /*) ;; *) SHOT="$PWD/$SHOT" ;; esac  # qemu -daemonize runs in /
  sleep "$AFTER"
  sh "$ROOT/tools/baremetal/qmon.sh" "screendump $SHOT -f png" >/dev/null
  sleep 1
  sh "$ROOT/tools/baremetal/qmon.sh" quit >/dev/null 2>&1 || true
  echo "screenshot: $SHOT"
  cat "$RUN/serial.log"
fi
