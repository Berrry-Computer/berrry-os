#!/bin/sh
# Boot the Berrry OS bare-metal disk image in DOSBox-X: the emulated PC
# BIOS loads Limine from the MBR, exactly as QEMU does.
#
#   tools/baremetal/run-dosbox.sh [--no-build] [--boot SPEC] [--time-limit SEC]
#                                 [--core dynamic|full|normal|simple] [--fbdump SEC]
#                                 [--audiotest 'tone|js|stream HZ MS'] [--sb 'IRQ DMA HDMA']
#                                 [--audio-out FILE.raw] [--sbtype sb16|sbpro2|sb2]
#                                 [--net slirp|none] [--mem MB] [--autoexec LINE]...
#                                 [--voodoo off|software|opengl|auto] [--voodoo-mem 4|12]
#                                 [--cycles max|auto|N] [--cputype TYPE]
#                                 [--perf] [--inputtest FILE] [--gps NAME]
#
# No window here: proof of a frame is --fbdump (a panel dump on port 0xE9,
# logged by DOSBox-X's Bochs port) and tools/baremetal/e9-frame.py.
#
# --net slirp (default): DOSBox-X's NE2000 at 0x300 IRQ 10 on its built-in
# libslirp NAT, the same layout as QEMU user networking (guest 10.0.2.15,
# the host's 127.0.0.1 as 10.0.2.2, DNS 10.0.2.3). IRQ 10, not the default
# 3, which is COM2's. --net none: no card.
#
# --mem MB: guest RAM (default 512). Claude Code needs 1024+
# (docs/baremetal-claude.md); 2048 tested (E820 reports RAM to 2 GiB).
#
# --autoexec LINE: a DOSBox-X command run before `boot c:`, e.g. AUTOTYPE,
# whose queued keystrokes arrive after the kernel has booted (tested: -w 30
# reached a booted Terminal ~60 s in):
#   --autoexec 'autotype -w 30 -p 10 c l a u d e enter'
# That is the only input a windowless run has.
#
# DOSBox-X boots a copy (build/baremetal/dosbox-disk.img), so a rebuild
# can run while it does.
#
# Sound: an SB16 at 0x220, IRQ 7, DMA 1, HDMA 5 (DOSBox-X's defaults; the
# kernel finds the IRQ through the SB16 mixer and confirms it with a forced
# DSP interrupt). --sb '5 1 5' changes them; --sbtype sbpro2 gives a
# DSP 3.x card (the 8-bit, 22.05 kHz path). --audio-out FILE.raw records
# the DOSBox-X mixer through SDL's disk audio driver: raw s16le stereo at
# 44.1 kHz (no window, no audio device needed).
#
# --mem MB (alias --memsize): guest RAM (default 512). A wine kernel
# (mk-image.sh --wine) needs 1024: the guest's linear memory alone is 512 MB.
#
# Input: DOSBox-X has no monitor to script; mk-image.sh --inputtest FILE
# has the kernel replay clicks and keys. Stop a run with kill -9: a plain
# kill opens the quit dialog and the process keeps the disk image.
#
# Emulated machine knobs (each one line of the generated dosbox-x.conf;
# values checked against DOSBox-X 2026.12.01's config strings):
#   --voodoo off|software|opengl|auto   [voodoo] voodoo_card (default off)
#       A 3dfx Voodoo Graphics (SST-1) on the PCI bus; the kernel then
#       composites the layer engine on it (voodoo.zig, voodoo_layers.zig)
#       and --fbdump reads the card's front buffer back. off writes
#       voodoo_card=false: DOSBox-X's own default is auto, which puts the
#       card in every run. opengl (and auto) also set output=opengl, which
#       needs a window.
#   --voodoo-mem 4|12                    [voodoo] voodoo_maxmem (default 4)
#       4: 2 MB frame buffer + one 2 MB TMU; 12: 4 MB frame buffer + two
#       4 MB TMUs (the kernel uses TMU0). --voodoo-maxmem = --voodoo-mem 12.
#   --cycles max|auto|N                  [cpu] cycles (default max)
#       N fixes the instruction rate (e.g. 200000 is roughly a 200 MHz
#       Pentium on the normal core), a repeatable benchmark on a loaded host.
#   --core dynamic|normal|full|simple    [cpu] core (default dynamic)
#   --cputype pentium_mmx|ppro_slow|pentium_ii|pentium_iii|pentium_4
#                                        [cpu] cputype (default pentium_iii)
#       The kernel needs a Pentium (i586, no CMOV) and an x87 FPU.
#   --mem MB (--memsize)                 [dosbox] memsize (default 512)
#
# --perf, --inputtest FILE: passed to mk-image.sh (per-frame perf lines on
# serial; scripted clicks and keys).
#
# Serial (COM1) goes to build/baremetal/dosbox-serial.log. The S3 Trio64
# (svga_s3) offers the 800x600x32 VESA mode Limine asks for; the CPU is a
# Pentium III with an x87 FPU (the kernel uses no SSE); 512 MB of RAM (--mem).
set -eu
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
OUT="$ROOT/build/baremetal"
BUILD=1
LIMIT=0
CORE=dynamic
NET=slirp
MEM=512
AUTOEXEC=""
MKARGS="--rtc-local"  # DOSBox-X keeps the host's local time in the RTC
AUDIOTEST=""
SB_IRQ=7
SB_DMA=1
SB_HDMA=5
SBTYPE=sb16
AUDIO_OUT=""
VOODOO=off
VOODOO_MAXMEM=false
CYCLES=max
CPUTYPE=pentium_iii
while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD=0 ;;
    --boot) MKARGS="$MKARGS --boot $2"; shift ;;
    --time-limit) LIMIT="$2"; shift ;;
    --core) CORE="$2"; shift ;;
    --fbdump) MKARGS="$MKARGS --fbdump $2"; shift ;;
    --audiotest) AUDIOTEST="$2"; shift ;;
    --sb) read -r SB_IRQ SB_DMA SB_HDMA <<EOS
$2
EOS
      shift ;;
    --audio-out) AUDIO_OUT="$2"; shift ;;
    --sbtype) SBTYPE="$2"; shift ;;
    --net) NET="$2"; shift ;;
    --mem|--memsize) MEM="$2"; shift ;;
    --voodoo) VOODOO="$2"; shift ;;
    --voodoo-maxmem) VOODOO_MAXMEM=true ;;
    --voodoo-mem)
      case "$2" in 4) VOODOO_MAXMEM=false ;; 12) VOODOO_MAXMEM=true ;;
        *) echo "--voodoo-mem 4|12, not $2" >&2; exit 2 ;; esac
      shift ;;
    --cycles) CYCLES="$2"; shift ;;
    --cputype) CPUTYPE="$2"; shift ;;
    --gps) MKARGS="$MKARGS --gps $2"; shift ;;
    --perf) MKARGS="$MKARGS --perf" ;;
    --inputtest) MKARGS="$MKARGS --inputtest $2"; shift ;;
    --autoexec) AUTOEXEC="$AUTOEXEC$2
"; shift ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done
case "$VOODOO" in
  off) VOODOO_CARD=false ;;
  software|opengl|auto) VOODOO_CARD=$VOODOO ;;
  *) echo "--voodoo off|software|opengl|auto, not $VOODOO" >&2; exit 2 ;;
esac
case "$CYCLES" in
  max|auto) ;;
  *[!0-9]*|"") echo "--cycles max|auto|N, not $CYCLES" >&2; exit 2 ;;
  *) CYCLES="fixed $CYCLES" ;;
esac
case "$CORE" in dynamic|normal|full|simple) ;; *) echo "--core dynamic|normal|full|simple, not $CORE" >&2; exit 2 ;; esac
case "$CPUTYPE" in
  pentium|pentium_mmx|ppro_slow|pentium_ii|pentium_iii|pentium_4) ;;
  *) echo "--cputype pentium_mmx|ppro_slow|pentium_ii|pentium_iii|pentium_4, not $CPUTYPE" >&2; exit 2 ;;
esac
OUTPUT=surface
case "$VOODOO" in opengl|auto) OUTPUT=opengl ;; esac
if [ "$BUILD" = 1 ]; then
  # shellcheck disable=SC2086
  if [ -n "$AUDIOTEST" ]; then
    sh "$ROOT/tools/baremetal/mk-image.sh" $MKARGS --audiotest "$AUDIOTEST"
  else
    sh "$ROOT/tools/baremetal/mk-image.sh" $MKARGS
  fi
fi
# DOSBOX_X picks the binary. Otherwise the official macOS app wins over the
# Homebrew formula: Homebrew's 2026.01.02 (SDL 2.32.10, arm64) failed to get
# a GL context on macOS 14 and died in glGetString before the guest booted.
# Tested 2026-12-06 with 2026.12.01: the app and Homebrew (sdl2-compat on
# SDL3) both boot this image (first frame 585 / 408 ms).
if [ -z "${DOSBOX_X:-}" ]; then
  for c in /Applications/dosbox-x.app/Contents/MacOS/dosbox-x "$HOME/Applications/dosbox-x.app/Contents/MacOS/dosbox-x"; do
    [ -x "$c" ] && { DOSBOX_X="$c"; break; }
  done
fi
DOSBOX_X="${DOSBOX_X:-$(command -v dosbox-x || true)}"
[ -n "$DOSBOX_X" ] || { echo "dosbox-x not found (the app from dosbox-x.com, or brew install dosbox-x)" >&2; exit 1; }

cp "$OUT/disk.img" "$OUT/dosbox-disk.img"
CONF="$OUT/dosbox-x.conf"
cat > "$CONF" <<EOF
[sdl]
autolock=true
priority=highest,highest
output=$OUTPUT
[dosbox]
machine=svga_s3
memsize=$MEM
fastbioslogo=true
startbanner=false
bochs debug port e9=true
[cpu]
core=$CORE
cputype=$CPUTYPE
cycles=$CYCLES
[video]
vmemsize=8
[render]
aspect=false
[log]
logfile=$OUT/dosbox-debug.log
int10=true
[serial]
serial1=file file:$OUT/dosbox-serial.log
[mixer]
nosound=false
rate=44100
[sblaster]
sbtype=$SBTYPE
sbbase=220
irq=$SB_IRQ
dma=$SB_DMA
hdma=$SB_HDMA
oplmode=none
[voodoo]
voodoo_card=$VOODOO_CARD
voodoo_maxmem=$VOODOO_MAXMEM
[ne2000]
ne2000=$( [ "$NET" = slirp ] && echo true || echo false )
nicbase=300
nicirq=10
macaddr=AC:DE:48:88:99:AA
backend=slirp
[ethernet, slirp]
restricted=false
disable_host_loopback=false
[autoexec]
$AUTOEXEC
imgmount 2 "$OUT/dosbox-disk.img" -t hdd -fs none
boot c:
EOF

set -- -conf "$CONF" -fastlaunch
[ "$LIMIT" -gt 0 ] && set -- "$@" -time-limit "$LIMIT"
echo "$DOSBOX_X $*"
if [ -n "$AUDIO_OUT" ]; then
  case "$AUDIO_OUT" in /*) ;; *) AUDIO_OUT="$PWD/$AUDIO_OUT" ;; esac
  export SDL_AUDIODRIVER=disk SDL_DISKAUDIOFILE="$AUDIO_OUT"
fi
exec "$DOSBOX_X" "$@"
