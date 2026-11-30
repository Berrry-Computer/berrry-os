#!/bin/sh
# Boot the Berrry OS bare-metal disk image in DOSBox-X: the emulated PC
# BIOS loads Limine from the MBR, exactly as QEMU does.
#
#   tools/baremetal/run-dosbox.sh [--no-build] [--boot SPEC] [--time-limit SEC]
#                                 [--core dynamic|full|normal|simple] [--fbdump SEC]
#
# No window here: proof of a frame is --fbdump (a panel dump on port 0xE9,
# logged by DOSBox-X's Bochs port) and tools/baremetal/e9-frame.py.
#
# DOSBox-X boots a copy (build/baremetal/dosbox-disk.img), so a rebuild
# can run while it does.
#
# Serial (COM1) goes to build/baremetal/dosbox-serial.log. The S3 Trio64
# (svga_s3) offers the 800x600x32 VESA mode Limine asks for; the CPU is a
# Pentium III with an x87 FPU (the kernel uses no SSE); 512 MB of RAM.
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/build/baremetal"
BUILD=1
LIMIT=0
CORE=dynamic
MKARGS="--rtc-local"  # DOSBox-X keeps the host's local time in the RTC
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD=0 ;;
    --boot) MKARGS="$MKARGS --boot $2"; shift ;;
    --time-limit) LIMIT="$2"; shift ;;
    --core) CORE="$2"; shift ;;
    --fbdump) MKARGS="$MKARGS --fbdump $2"; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
if [ "$BUILD" = 1 ]; then
  # shellcheck disable=SC2086
  sh "$ROOT/tools/baremetal/mk-image.sh" $MKARGS
fi
command -v dosbox-x >/dev/null || { echo "dosbox-x not found (brew install dosbox-x)" >&2; exit 1; }

cp "$OUT/disk.img" "$OUT/dosbox-disk.img"
CONF="$OUT/dosbox-x.conf"
cat > "$CONF" <<EOF
[sdl]
autolock=true
priority=highest,highest
output=surface
[dosbox]
machine=svga_s3
memsize=512
fastbioslogo=true
startbanner=false
bochs debug port e9=true
[cpu]
core=$CORE
cputype=pentium_iii
cycles=max
[video]
vmemsize=8
[render]
aspect=false
[log]
logfile=$OUT/dosbox-debug.log
int10=true
[serial]
serial1=file file:$OUT/dosbox-serial.log
[autoexec]
imgmount 2 "$OUT/dosbox-disk.img" -t hdd -fs none
boot c:
EOF

set -- -conf "$CONF" -fastlaunch
[ "$LIMIT" -gt 0 ] && set -- "$@" -time-limit "$LIMIT"
echo "dosbox-x $*"
exec dosbox-x "$@"
