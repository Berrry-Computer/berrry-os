#!/bin/sh
# Build the Berrry OS bare-metal disk image:
#   build/baremetal/disk.img   64 MiB + the data partition, MBR, Limine (BIOS)
#     partition 1: 63 MiB FAT32 boot volume
#       /boot/limine/limine-bios.sys  /boot/limine/limine.conf
#       /boot/berrry.elf              the Zig kernel + engine (multiboot1)
#       /boot/root.tar                ramfs: the widget tree + fonts
#     partition 2: --data-mb MiB FAT32 data volume (default 512; 1 KiB clusters)
#       /state /data                  /vibe/state and /vibe/data, written
#                                     through by the kernel (persist.zig)
#       /data/berry-os/os             the widget tree as a project for Claude
#                                     Code (--project; kept across rebuilds)
#       /claude                       Claude Code (claude/install.sh)
#   The data partition is carried over from the previous disk.img when there
#   is one (--fresh-data starts it empty). When --data-mb differs from the
#   old partition's size, a bigger partition gets the old volume grown in
#   place (fat32-grow.py: same clusters, a bigger FAT; no file is read out),
#   a smaller one a fresh volume with the files copied over by mtools.
#
#   tools/baremetal/mk-image.sh [--demo] [--boot SPEC] [--overlay-keyboard] [--tiny]
#                               [--tz +HHMM] [--rtc-local | --rtc-none] [--ntp HOST|off]
#                               [--cpu pentium|pentiumpro|pentium4]
#                               [--fbdump SEC] [--fresh-data] [--data-mb N] [--no-accel] [--perf]
#                               [--project | --no-project] [--refresh-project]
#                               [--inputtest FILE]
#                               [--audiotest 'tone|js HZ MS'] [--blaster 'A220 I5 D1 H5']
#                               [--net-test URL]... [--net-conf LINE]... [--disk-conf LINE]...
#                               [--extra-ca CA.pem] [--wine] [--wine-apps 'sol notepad']
#                               [--boot-params JSON] [--no-soundfont]
#                               [--gpu-size WxH|off] [--gpu-conf LINE]...
#                               [--gps null|cpu|off|auto]
#                               [--arch x86|x86_64|aarch64 [--board virt|raspi3|raspi4]]
#
# --arch x86_64: the same disk layout in build/baremetal-x86_64/, the kernel
# booted by Limine's own protocol (long mode), from BIOS or UEFI
# (/EFI/BOOT/BOOTX64.EFI on the boot partition).
# --arch aarch64: the ramfs is linked into the kernel (-Droot_tar) and the
# result lands in build/baremetal-aarch64-<board>/zig-out/bin/: berrry.elf
# (virt, QEMU -kernel) or kernel8.img (Pi). --board virt also gets a
# disk.img with the PC layout but no boot volume (partition 1 left
# unformatted): partition 2 is the same data partition, a virtio-blk disk
# for the kernel (run-qemu-aarch64.sh attaches it), so claude/install.sh
# --arch aarch64 works on it.
# --board raspi3|raspi4 writes build/baremetal-aarch64-<board>/sd.img
# instead, the Pi's SD card: the PC disk layout with partition 1 the Pi's
# boot volume (kernel8.img, config.txt, + the firmware with --pi-firmware)
# and partition 2 the same data volume (persist.zig over sdhci.zig). Its
# size is a power of two (QEMU's -drive if=sd insists): --data-mb defaults
# to 448 (a 512 MiB card) and is rounded up to fill the next power of two.
# --pi-firmware: fetch the Raspberry Pi boot firmware (bootcode.bin,
# start*.elf, fixup*.dat, the Pi 3/4 DTBs, two overlays) once from
# github.com/raspberrypi/firmware at a pinned tag into
# build/baremetal/pi-firmware/ and put it on partition 1, so sd.img boots
# a real Pi when written to a card (NOTICE.md). QEMU does not need it.
#
# --net-test URL: list URL in /vibe/nettest for app.nettest@full (dev/),
# which fetches each with env.http once DHCP is up and logs the results.
# --net-conf LINE: a line of /vibe/net.conf (`off`, `ne2k=0x300,9`).
# --disk-conf LINE: a line of /vibe/disk.conf: `pio` keeps IDE on PIO (no
# bus-master DMA, no AHCI; A/B timing), `swap=off` (hosts/baremetal/src/vm.zig).
# --extra-ca CA.pem: /vibe/ca-extra.pem, roots trusted for HTTPS on top of
# the embedded Mozilla bundle. For local test servers only; never ship an
# image built with it.
#
# --no-accel: pointer moves 1:1 (/vibe/mouse.conf gain=1,1). For scripts
# that drive QEMU's monitor: `mouse_move` arrives as one big packet, which
# the default acceleration would multiply.
#
# --inputtest FILE: scripted input lines ("SEC click X Y", "SEC type TEXT",
# "SEC key Enter", "SEC fbdump"), replayed by the kernel (host.zig).
#
# --fbdump 'SEC [EVERY]': SEC seconds after boot the kernel dumps the panel (half
# size) to port 0xE9, then every EVERY seconds when given (a slide show
# of a windowless DOSBox-X run); tools/baremetal/e9-frame.py makes a PNG.
#
# --audiotest 'tone 440 1000': play a 440 Hz sine for 1000 ms at boot, from
# the kernel straight into the mixer ('tone') or through env.pcm ('js').
# --blaster: /vibe/sb16.conf, a BLASTER string for the SB16 driver (plus
# 'bits=8' to force the 8-bit DMA path, 'rate=22050').
#
# BM_X87_NAN_SAFE=false (environment): QuickJS without the NaN test before
# x87 compares (build.zig -Dx87_nan_safe), for A/B timing. Leave it on for
# DOSBox-X, whose FPU gets NaN compares wrong.
#
# --project (default) copies the widget tree (the files the ramfs gets, git's
# view of os/) to ::/data/berry-os/os when the partition has no
# ::/data/berry-os yet; Claude Code starts there (claude_term.zig). Claude's
# edits live in that copy, so a rebuild leaves an existing one alone;
# --refresh-project replaces it with this checkout's tree. --no-project skips.
#
# --wine: link the Windows guest into the kernel (-Dwine=true; env.wine,
# app.wine@full) and put the programs named by --wine-apps (catalog ids,
# default 'sol winmine_wep notepad') plus the Win98 fonts on the data
# partition. Those are third-party Windows programs: an image built with
# --wine is for local testing only and must not be published (the script
# says so). --boot-params: the boot widget's env.params, e.g.
# --boot app.wine@full --boot-params '{"app":"sol"}'.
#
# The data partition gets GeneralUser GS (wine/midi/GeneralUser-GS.sf2,
# 32 MB), the General MIDI SoundFont the wine app fetches on the other hosts,
# so env.midi plays (synthwave's music, wine MIDI) with no download. It is
# fetched once into build/baremetal/dl/ from a pinned commit and sha256-checked,
# and added only when the partition lacks it. --no-soundfont skips it.
#
# --gpu-size WxH: /vibe/gpu.conf `size=WxH`: on virtio-gpu (run-qemu.sh
# --gpu virtio-vga) the panel is WxH instead of the VBE 800x600 (e.g.
# 600x800, 1236x1648). `off` keeps VBE even when there is a virtio-gpu.
# Ignored on plain VBE (DOSBox-X, std VGA, real hardware).
# --gpu-conf LINE: one more gpu.conf line (repeatable): `cursor=sw`, or
# `fail_after=N` (test only: fake the device dying after N flushes, to see
# the fall back to VBE).
#
# --gps NAME: /vibe/gps.conf, the executor of wine's GPU stream (Glide, D3DIM,
# OpenGL; hosts/baremetal/src/gps_bm.zig): null (count, draw nothing: the
# guest alone), cpu (engine/wine/gps/gps_soft.c), off, auto (default: cpu).
#
# --tz: the display timezone written to /vibe/clock.conf (default: this
# host's `date +%z`). --rtc-local: the machine's RTC keeps local time
# (DOSBox-X, a PC that dual-boots Windows); default UTC (QEMU).
# --rtc-none: ignore the RTC (the clock starts at the epoch, as on a Pi):
# tests that sntp.zig sets it after DHCP. --ntp HOST|off: the SNTP server
# (default pool.ntp.org) or no network time (/vibe/clock.conf ntp=).
# --tiny leaves the widget tree out of the ramfs (fonts only): a fast-loading
# image for debugging the boot path in slow emulators (DOSBox-X int13).
#
# Limine's binary release is fetched once into build/baremetal/limine
# (NOTICE.md); nothing fetched is committed. Needs mtools, curl, cc.
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
OUT="$ROOT/build/baremetal"
LIMINE_DIR="$OUT/limine"
LIMINE_URL="https://github.com/limine-bootloader/limine/archive/refs/heads/v8.x-binary.tar.gz"
DEMO=false
BOOT_SPEC=""
BOOT_PARAMS=""
WINE=false
WINE_APPS="sol winmine_wep notepad"
OVERLAY_KBD=false
TINY=false
TZ_OFF="$(date +%z)"
RTC=utc
CPU=pentium  # i586: DOSBox-X cannot run CMOV (build.zig)
FRESH_DATA=false
DATA_MB=512
DATA_MB_SET=false
PI_FIRMWARE=false
PI_FW_TAG=1.20250430
PROJECT=true
REFRESH_PROJECT=false
SOUNDFONT=true
FBDUMP=""
NO_ACCEL=false
AUDIOTEST=""
BLASTER=""
NET_TEST=""
NET_CONF=""
DISK_CONF=""
EXTRA_CA=""
GPU_SIZE=""
GPU_CONF=""
GPS=""
ARCH=x86
BOARD=""
while [ $# -gt 0 ]; do
  case "$1" in
    --demo) DEMO=true ;;
    --boot) BOOT_SPEC="$2"; shift ;;
    --boot-params) BOOT_PARAMS="$2"; shift ;;
    --wine) WINE=true ;;
    --wine-apps) WINE_APPS="$2"; shift ;;
    --overlay-keyboard) OVERLAY_KBD=true ;;
    --tiny) TINY=true ;;
    --tz) TZ_OFF="$2"; shift ;;
    --rtc-local) RTC=local ;;
    --rtc-none) RTC=none ;;
    --ntp) NTP="$2"; shift ;;
    --cpu) CPU="$2"; shift ;;
    --fresh-data) FRESH_DATA=true ;;
    --data-mb) DATA_MB="$2"; DATA_MB_SET=true; shift ;;
    --pi-firmware) PI_FIRMWARE=true ;;
    --project) PROJECT=true ;;
    --no-project) PROJECT=false ;;
    --refresh-project) PROJECT=true; REFRESH_PROJECT=true ;;
    --no-soundfont) SOUNDFONT=false ;;
    --fbdump) FBDUMP="$2"; shift ;;
    --inputtest) INPUTTEST="$2"; shift ;;
    --perf) PERF=1 ;;
    --no-accel) NO_ACCEL=true ;;
    --audiotest) AUDIOTEST="$2"; shift ;;
    --blaster) BLASTER="$2"; shift ;;
    --net-test) NET_TEST="$NET_TEST$2
"; shift ;;
    --net-conf) NET_CONF="$NET_CONF$2
"; shift ;;
    --disk-conf) DISK_CONF="$DISK_CONF$2
"; shift ;;
    --extra-ca) EXTRA_CA="$2"; shift ;;
    --gpu-size) GPU_SIZE="$2"; shift ;;
    --gpu-conf) GPU_CONF="$GPU_CONF$2
"; shift ;;
    --gps) GPS="$2"; shift ;;
    --arch) ARCH="$2"; shift ;;
    --board) BOARD="$2"; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done
case "$DATA_MB" in
  ''|*[!0-9]*) echo "--data-mb: a number of MiB" >&2; exit 2 ;;
esac
# FAT32 with 1 KiB clusters needs 65525+ of them; 4 GiB is MBR's sector-count limit here.
if [ "$DATA_MB" -lt 80 ] || [ "$DATA_MB" -gt 4000 ]; then echo "--data-mb: 80..4000" >&2; exit 2; fi
case "$ARCH" in
  x86) ;;
  x86_64)
    OUT="$ROOT/build/baremetal-x86_64"
    if [ "$WINE" = true ]; then echo "--wine: i386 only" >&2; exit 2; fi ;;
  aarch64)
    # No disk image: QEMU loads the kernel ELF (virt) or the Pi firmware
    # kernel8.img directly, with the ramfs linked in (-Droot_tar).
    BOARD="${BOARD:-virt}"
    if [ "$BOARD" != virt ] && [ "$DATA_MB_SET" = false ]; then DATA_MB=448; fi
    # No audio driver on a Pi: leave the 32 MB SoundFont off its card (it
    # would cost a minute of PIO reads at every boot under QEMU).
    if [ "$BOARD" != virt ]; then SOUNDFONT=false; fi
    OUT="$ROOT/build/baremetal-aarch64-$BOARD"
    # --wine on a Pi: kernel8.img grows from 10 to 18 MB with the guest, and the
    # 512 MiB linear memory comes out of the Pi's RAM (QEMU raspi3b: 1 GiB).
    ;;
  *) echo "--arch: x86, x86_64 or aarch64" >&2; exit 2 ;;
esac
mkdir -p "$OUT"
# --wine puts third-party Windows programs (Microsoft's Solitaire, Notepad,
# ...) on the image. Berrry OS does not distribute them (docs/berrry-wine.md,
# "Windows content"): such an image is for local testing, never published.
wine_warning() {
  echo "WARNING: --wine: this image contains third-party Windows programs ($WINE_APPS)." >&2
  IMGNAME=disk.img
  case "$BOARD" in raspi*) IMGNAME=sd.img ;; esac
  echo "WARNING: for local testing only; do not publish or share $OUT/$IMGNAME." >&2
}
if [ "$WINE" = true ]; then wine_warning; fi

# ---- Limine ------------------------------------------------------------------
LIMINE_DIR="$ROOT/build/baremetal/limine"  # shared by the x86 flavors
if [ "$ARCH" != aarch64 ] && [ ! -x "$LIMINE_DIR/limine" ]; then
  mkdir -p "$ROOT/build/baremetal/dl" "$LIMINE_DIR"
  [ -f "$ROOT/build/baremetal/dl/limine.tar.gz" ] || curl -fsSL "$LIMINE_URL" -o "$ROOT/build/baremetal/dl/limine.tar.gz"
  tar -xzf "$ROOT/build/baremetal/dl/limine.tar.gz" -C "$LIMINE_DIR" --strip-components=1
  cc -O2 -o "$LIMINE_DIR/limine" "$LIMINE_DIR/limine.c"
fi

# ---- QuickJS sources (shared with the Kindle build) ----------------------------
QJS_VERSION="2026-06-04"
ART="$ROOT/hosts/kindle/artifacts"
QJS_DIR="$ART/quickjs-$QJS_VERSION"
if [ ! -d "$QJS_DIR" ]; then
  mkdir -p "$ART"
  [ -f "$ART/quickjs-$QJS_VERSION.tar.xz" ] || curl -fsSL "https://bellard.org/quickjs/quickjs-$QJS_VERSION.tar.xz" -o "$ART/quickjs-$QJS_VERSION.tar.xz"
  tar -xf "$ART/quickjs-$QJS_VERSION.tar.xz" -C "$ART"
fi
sh "$ROOT/hosts/kindle/patch-quickjs.sh" "$QJS_DIR"

# ---- kernel ----------------------------------------------------------------------
. "$ROOT/tools/baremetal/zig.sh"
bm_ensure_zig
echo "zig: $ZIG ($("$ZIG" version))"
# --wine: the generated guest C first (wasm2c + gen-bind.py, build/wine/),
# then the kernel with it linked in (wine_build.zig).
if [ "$WINE" = true ]; then
  WINE_SPLIT="${WINE_SPLIT:-8}" WINE_GEN_ONLY=1 QJS_DIR="$QJS_DIR" sh "$ROOT/tools/wine/build-wine.sh" >/dev/null
fi
if [ "$ARCH" = x86_64 ]; then
  ( cd "$ROOT/hosts/baremetal" && "$ZIG" build -Darch=x86_64 -Ddemo="$DEMO" -p "$OUT/zig-out" )
fi
[ "$ARCH" != x86 ] || ( cd "$ROOT/hosts/baremetal" && "$ZIG" build -Ddemo="$DEMO" -Dcpu="$CPU" -Dwine="$WINE" -Dwine-split="${WINE_SPLIT:-8}" -Dx87_nan_safe="${BM_X87_NAN_SAFE:-true}" -p "$OUT/zig-out" )
# The image gets berrry-boot.elf (loaded segments only, build.zig): the
# std.crypto code behind HTTPS brings ~45 MB of DWARF, which Limine would
# read from disk on every boot. zig-out/bin/berrry.elf keeps symbols and
# DWARF for symbolizing panic addresses (same load addresses).
KERNEL="$OUT/zig-out/bin/berrry-boot.elf"

# ---- ramfs: the widget tree + fonts as one ustar ------------------------------------
STAGE="$OUT/ramfs"
rm -rf "${STAGE:?}"
mkdir -p "$STAGE/vibe/fonts" "$STAGE/vibe/data" "$STAGE/vibe/state"
PLAT="$ROOT/os"
# Copy the tree without dev-only / heavy data (the ramfs lives in RAM).
# In a checkout, only what git would track: the working copy's edits and new
# files, never the gitignored runtime data under os/data/ (the
# wine programs a host run fetched into data/wine/, screenshots, notes).
if [ "$TINY" = false ]; then
  if git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    ( cd "$ROOT" && git ls-files -co --exclude-standard os \
        | while IFS= read -r f; do [ -f "$f" ] && printf '%s\n' "$f"; done \
        | tar -cf - -T - ) | ( cd "$STAGE" && tar -xf - )
  else
    ( cd "$ROOT" && tar -cf - --exclude '.DS_Store' --exclude 'os/data/wine' os ) | ( cd "$STAGE" && tar -xf - )
  fi
fi
# Our license and the third-party notices (NOTICE.md), plus the font
# licenses, as the release payload carries them.
cp "$ROOT/LICENSE" "$ROOT/NOTICE.md" "$STAGE/vibe/"
mkdir -p "$STAGE/vibe/fonts/licenses"
for f in tools/ios/font-licenses/Fonts-NOTICE.txt tools/ios/font-licenses/Apache-2.0.txt \
         tools/ios/font-licenses/OFL-1.1.txt tools/ios/font-licenses/Hack-LICENSE.md testbed/fonts/Inter-LICENSE.txt; do
  [ -f "$ROOT/$f" ] && cp "$ROOT/$f" "$STAGE/vibe/fonts/licenses/"
done
# Fonts: the tracked testbed set (Inter + mono); fallback faces are optional.
for f in Inter-Regular.ttf Inter-Bold.ttf DroidSansMono.ttf default.ttf; do
  [ -f "$ROOT/testbed/fonts/$f" ] && cp "$ROOT/testbed/fonts/$f" "$STAGE/vibe/fonts/"
done
# The terminal's glyph fallback (Claude Code's TUI: ❯, box drawing, blocks,
# ⎿ ⏺ ✻ ✢ ✓ ...). Droid Sans Mono has none of them. Real Hack (unmodified)
# covers box drawing, blocks and ❯; Noto Sans Symbols 1/2, cut to the symbol
# blocks a TUI uses (pyftsubset when installed, else whole), cover the rest.
# Taken from vibe/fonts (scripts/fetch-fonts.sh, this or the main checkout)
# or fetched into build/baremetal/dl/fonts. ~0.55 MB of ramfs subset.
FONT_DL="$OUT/dl/fonts"
MAIN_CO="$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)/.."
font_src() {  # name url -> path of a local copy, or nothing
  for d in "$ROOT/vibe/fonts" "$MAIN_CO/vibe/fonts" "$FONT_DL"; do
    [ -f "$d/$1" ] && { echo "$d/$1"; return; }
  done
  mkdir -p "$FONT_DL"
  curl -fsSL -o "$FONT_DL/$1.part" "$2" && mv "$FONT_DL/$1.part" "$FONT_DL/$1" && echo "$FONT_DL/$1"
}
TUI_UNICODES="U+00B7,U+2022,U+2026,U+203B,U+2190-21FF,U+2300-23FF,U+2460-24FF,U+25A0-25FF,U+2600-26FF,U+2700-27BF,U+2B00-2BFF"
GF=https://github.com/google/fonts/raw/main/ofl
FALLBACK=""
if HACK="$(font_src Hack-Regular.ttf https://github.com/source-foundry/Hack/raw/master/build/ttf/Hack-Regular.ttf)" && [ -n "$HACK" ]; then
  cp "$HACK" "$STAGE/vibe/fonts/Hack-Regular.ttf"
  FALLBACK="Hack-Regular.ttf"
else
  cp "$STAGE/vibe/fonts/DroidSansMono.ttf" "$STAGE/vibe/fonts/Hack-Regular.ttf" 2>/dev/null || true
fi
for pair in "NotoSansSymbols.ttf $GF/notosanssymbols/NotoSansSymbols%5Bwght%5D.ttf" \
            "NotoSansSymbols2-Regular.ttf $GF/notosanssymbols2/NotoSansSymbols2-Regular.ttf"; do
  name="${pair%% *}"
  src="$(font_src "$name" "${pair#* }")" || src=""
  [ -n "$src" ] || continue
  sub="${name%.ttf}-tui.ttf"
  if [ ! -f "$FONT_DL/$sub" ] || [ "$src" -nt "$FONT_DL/$sub" ]; then
    mkdir -p "$FONT_DL"
    if command -v pyftsubset >/dev/null 2>&1; then
      pyftsubset "$src" --unicodes="$TUI_UNICODES" --no-hinting --output-file="$FONT_DL/$sub" 2>/dev/null || cp "$src" "$FONT_DL/$sub"
    else
      cp "$src" "$FONT_DL/$sub"
    fi
  fi
  cp "$FONT_DL/$sub" "$STAGE/vibe/fonts/$sub"
  FALLBACK="$FALLBACK $sub"
done
if [ -n "$FALLBACK" ]; then
  printf '%s\n' $FALLBACK > "$STAGE/vibe/fonts/fallback.conf"
else
  echo "warning: no fallback fonts (offline?): the terminal draws ? for TUI symbols" >&2
fi
if [ -n "$BOOT_SPEC" ]; then printf '%s\n' "$BOOT_SPEC" > "$STAGE/vibe/boot"; fi
if [ -n "$BOOT_PARAMS" ]; then printf '%s\n' "$BOOT_PARAMS" > "$STAGE/vibe/boot-params"; fi
if [ "$OVERLAY_KBD" = true ]; then : > "$STAGE/vibe/overlay-keyboard"; fi
printf 'tz=%s\nrtc=%s\n' "$TZ_OFF" "$RTC" > "$STAGE/vibe/clock.conf"
if [ -n "${NTP:-}" ]; then printf 'ntp=%s\n' "$NTP" >> "$STAGE/vibe/clock.conf"; fi
if [ -n "${PERF:-}" ]; then echo on > "$STAGE/vibe/perf.conf"; fi
if [ -n "$FBDUMP" ]; then printf '%s\n' "$FBDUMP" > "$STAGE/vibe/fbdump"; fi
if [ -n "${INPUTTEST:-}" ]; then cp "$INPUTTEST" "$STAGE/vibe/inputtest"; fi
if [ "$NO_ACCEL" = true ]; then printf 'gain=1,1\n' > "$STAGE/vibe/mouse.conf"; fi
if [ -n "$AUDIOTEST" ]; then printf '%s\n' "$AUDIOTEST" > "$STAGE/vibe/audiotest"; fi
if [ -n "$BLASTER" ]; then printf '%s\n' "$BLASTER" > "$STAGE/vibe/sb16.conf"; fi
if [ -n "$NET_TEST" ]; then printf '%s' "$NET_TEST" > "$STAGE/vibe/nettest"; fi
case "$GPU_SIZE" in
  "") ;;
  off) GPU_CONF="${GPU_CONF}off
" ;;
  *x*) GPU_CONF="${GPU_CONF}size=$GPU_SIZE
" ;;
  *) echo "--gpu-size: WxH or off" >&2; exit 2 ;;
esac
if [ -n "$GPU_CONF" ]; then printf '%s' "$GPU_CONF" > "$STAGE/vibe/gpu.conf"; fi
if [ -n "$NET_CONF" ]; then printf '%s' "$NET_CONF" > "$STAGE/vibe/net.conf"; fi
if [ -n "$DISK_CONF" ]; then printf '%s' "$DISK_CONF" > "$STAGE/vibe/disk.conf"; fi
if [ -n "$GPS" ]; then printf '%s\n' "$GPS" > "$STAGE/vibe/gps.conf"; fi
if [ -n "$EXTRA_CA" ]; then cp "$EXTRA_CA" "$STAGE/vibe/ca-extra.pem"; echo "WARNING: test image: extra HTTPS root $EXTRA_CA"; fi
ROOTTAR="$OUT/root.tar"
rm -f "$ROOTTAR"
( cd "$STAGE" && COPYFILE_DISABLE=1 tar --format ustar --no-xattrs --no-mac-metadata -cf "$ROOTTAR" vibe $( [ -d "$STAGE/os" ] && echo os ) )

# ---- aarch64: the kernel with the ramfs inside, no disk -----------------------------
if [ "$ARCH" = aarch64 ]; then
  ( cd "$ROOT/hosts/baremetal" && "$ZIG" build -Darch=aarch64 -Dboard="$BOARD" -Ddemo="$DEMO" -Dwine="$WINE" -Droot_tar="$ROOTTAR" -p "$OUT/zig-out" )
  K="$OUT/zig-out/bin/berrry.elf"
  [ -f "$OUT/zig-out/bin/kernel8.img" ] && K="$OUT/zig-out/bin/kernel8.img"
  echo "kernel: $K ($(du -h "$K" | cut -f1), ramfs $(du -h "$ROOTTAR" | cut -f1) inside)"
  KERNEL="$K"   # virt: disk.img (virtio-blk); a Pi: sd.img
fi
PI=false
case "$BOARD" in raspi*) PI=true ;; esac

# ---- disk image ----------------------------------------------------------------------
IMG="$OUT/disk.img"
PSTART=2048
PSIZE=$((131072 - PSTART))  # boot partition: 1 MiB .. 64 MiB
DSTART=131072
DSIZE=$((DATA_MB * 2048))   # data partition: --data-mb MiB
SECTORS=$((DSTART + DSIZE))
if [ "$PI" = true ]; then
  # The SD card: a power-of-two size (QEMU), the data partition to the end.
  IMG="$OUT/sd.img"
  P2=1; while [ "$P2" -lt "$SECTORS" ]; do P2=$((P2 * 2)); done
  SECTORS=$P2
  DSIZE=$((SECTORS - DSTART))
  DATA_MB=$((DSIZE / 2048))
fi
OLD_DATA="$OUT/data-part.img"   # the previous partition, as it was
NEW_DATA="$OUT/data-new.img"    # the partition this image gets, when carried over
MIG=""
# Both hold the Claude login when there is one: private, and gone on exit.
cleanup_data() { rm -f "$OLD_DATA" "$NEW_DATA"; if [ -n "$MIG" ]; then rm -rf "${MIG:?}"; fi; }
cleanup_data
trap cleanup_data EXIT
export MTOOLS_SKIP_CHECK=1
# The previous image's partition 2, from its MBR entry (type, LBA start, size).
OLD_DSIZE=0
if [ "$FRESH_DATA" = false ] && [ -f "$IMG" ]; then
  le32_at() { od -An -tu4 -j "$2" -N4 "$1" | tr -d ' '; }
  OLD_TYPE="$(od -An -tu1 -j 466 -N1 "$IMG" | tr -d ' ')"
  OLD_DSTART="$(le32_at "$IMG" 470)"
  OLD_DSIZE="$(le32_at "$IMG" 474)"
  IMG_SECTORS=$(($(wc -c < "$IMG" | tr -d ' ') / 512))
  if { [ "$OLD_TYPE" = 12 ] || [ "$OLD_TYPE" = 11 ]; } && [ "$OLD_DSIZE" -gt 0 ] && [ $((OLD_DSTART + OLD_DSIZE)) -le "$IMG_SECTORS" ]; then
    ( umask 077
      if [ $((OLD_DSTART % 2048)) -eq 0 ] && [ $((OLD_DSIZE % 2048)) -eq 0 ]; then
        dd if="$IMG" of="$OLD_DATA" bs=1048576 skip=$((OLD_DSTART / 2048)) count=$((OLD_DSIZE / 2048)) 2>/dev/null
      else
        dd if="$IMG" of="$OLD_DATA" bs=512 skip="$OLD_DSTART" count="$OLD_DSIZE" 2>/dev/null
      fi )
  else
    echo "data partition: previous image has none, starting fresh" >&2
    OLD_DSIZE=0
  fi
fi
# Build the carried-over partition before the old image goes, so a failure
# here leaves disk.img as it was.
DATA_NOTE="fresh ($DATA_MB MiB)"
if [ -f "$OLD_DATA" ] && [ "$OLD_DSIZE" -eq "$DSIZE" ]; then
  mv "$OLD_DATA" "$NEW_DATA"
  DATA_NOTE="kept from the previous image ($DATA_MB MiB)"
elif [ -f "$OLD_DATA" ]; then
  ( umask 077; dd if=/dev/zero of="$NEW_DATA" bs=1048576 count=0 seek="$DATA_MB" 2>/dev/null )
  if [ "$OLD_DSIZE" -lt "$DSIZE" ]; then
    # Grown in place: same clusters, bigger FAT; no file (the Claude login
    # among them) is read out of the volume.
    python3 -I "$ROOT/tools/baremetal/fat32-grow.py" "$OLD_DATA" "$NEW_DATA" 0 "$DSIZE" ||
      { echo "data partition: growing failed; disk.img left as it was" >&2; exit 1; }
    DATA_NOTE="grown $((OLD_DSIZE / 2048)) -> $DATA_MB MiB, files kept"
  else
    # Smaller: a fresh volume and the files copied across by mtools, through
    # a private directory removed right after.
    mformat -i "$NEW_DATA" -F -c 2 -T "$DSIZE" -v BDATA ::
    MIG="$(mktemp -d "$OUT/data-migrate.XXXXXX")"
    chmod 700 "$MIG"
    ( umask 077
      mcopy -i "$OLD_DATA" -s -m -Q -n ::/ "$MIG/" >/dev/null
      mcopy -i "$NEW_DATA" -s -m -Q -o "$MIG/"* ::/ >/dev/null ) ||
      { echo "data partition: the files do not fit in $DATA_MB MiB; disk.img left as it was" >&2; exit 1; }
    rm -rf "${MIG:?}"; MIG=""
    DATA_NOTE="shrunk $((OLD_DSIZE / 2048)) -> $DATA_MB MiB, files copied"
  fi
  rm -f "$OLD_DATA"
fi
rm -f "$IMG"
# A sparse file of the full size (dd seek past the end writes nothing).
dd if=/dev/zero of="$IMG" bs=1048576 count=0 seek=$((SECTORS / 2048)) 2>/dev/null
# One bootable FAT32 (LBA) partition at 1 MiB. Bytes: status, CHS, type,
# CHS, LBA start (LE), sector count (LE).
printf '\200\376\377\377\014\376\377\377\000\010\000\000\000\000\000\000' | dd of="$IMG" bs=1 seek=446 conv=notrunc 2>/dev/null
# the sector count (bytes 458-461), little endian:
printf "$(printf '\\%03o\\%03o\\%03o\\%03o' $((PSIZE & 255)) $(((PSIZE >> 8) & 255)) $(((PSIZE >> 16) & 255)) $(((PSIZE >> 24) & 255)))" | dd of="$IMG" bs=1 seek=458 conv=notrunc 2>/dev/null
# Partition 2: FAT32 (LBA), not bootable.
printf '\000\376\377\377\014\376\377\377' | dd of="$IMG" bs=1 seek=462 conv=notrunc 2>/dev/null
le32() { printf "$(printf '\\%03o\\%03o\\%03o\\%03o' $(($1 & 255)) $((($1 >> 8) & 255)) $((($1 >> 16) & 255)) $((($1 >> 24) & 255)))"; }
le32 $DSTART | dd of="$IMG" bs=1 seek=470 conv=notrunc 2>/dev/null
le32 $DSIZE | dd of="$IMG" bs=1 seek=474 conv=notrunc 2>/dev/null
printf '\125\252' | dd of="$IMG" bs=1 seek=510 conv=notrunc 2>/dev/null
P="$IMG@@$((PSTART * 512))"
if [ "$PI" = true ]; then
mformat -i "$P" -F -T $PSIZE -v BERRRY ::
  # The Pi's boot volume: the GPU firmware reads config.txt and loads
  # kernel8.img at 0x80000 (docs/baremetal-berrry-os.md, "On a real Pi").
  {
    echo "arm_64bit=1"
    echo "kernel=kernel8.img"
    echo "enable_uart=1"
    echo "dtoverlay=disable-bt"
    echo "core_freq_min=500"
    echo "framebuffer_width=800"
    echo "framebuffer_height=600"
    # The Pi 4's USB-C port (DWC2) as a USB host; the Pi 3's DWC2 is
    # always one.
    if [ "$BOARD" = raspi4 ]; then echo "dtoverlay=dwc2,dr_mode=host"; fi
  } > "$OUT/config.txt"
  mcopy -i "$P" "$KERNEL" ::/kernel8.img
  mcopy -i "$P" "$OUT/config.txt" ::/config.txt
  if [ "$PI_FIRMWARE" = true ]; then
    FW="$ROOT/build/baremetal/pi-firmware/$PI_FW_TAG"
    FW_URL="https://raw.githubusercontent.com/raspberrypi/firmware/$PI_FW_TAG/boot"
    FW_FILES="bootcode.bin start.elf fixup.dat start4.elf fixup4.dat bcm2710-rpi-3-b.dtb bcm2710-rpi-3-b-plus.dtb bcm2711-rpi-4-b.dtb LICENCE.broadcom"
    mkdir -p "$FW/overlays"
    for f in $FW_FILES overlays/disable-bt.dtbo overlays/dwc2.dtbo; do
      [ -s "$FW/$f" ] || curl -fsSL --retry 3 -o "$FW/$f" "$FW_URL/$f"
    done
    mmd -i "$P" ::/overlays
    for f in $FW_FILES; do mcopy -i "$P" "$FW/$f" ::/; done
    mcopy -i "$P" "$FW/overlays/disable-bt.dtbo" "$FW/overlays/dwc2.dtbo" ::/overlays/
    echo "pi firmware: raspberrypi/firmware $PI_FW_TAG on partition 1"
  else
    echo "pi firmware: not on the card (--pi-firmware adds it; QEMU does not need it)"
  fi
elif [ "$ARCH" != aarch64 ]; then
# aarch64 virt: partition 1 stays unformatted (no boot volume).
mformat -i "$P" -F -T $PSIZE -v BERRRY ::
mmd -i "$P" ::/boot ::/boot/limine
cat > "$OUT/limine.conf" <<EOF
timeout: 0
verbose: yes

/Berrry OS
    protocol: $( [ "$ARCH" = x86_64 ] && echo limine || echo multiboot1 )
    path: boot():/boot/berrry.elf
    module_path: boot():/boot/root.tar
    $( [ "$ARCH" = x86_64 ] && echo module_cmdline || echo module_string ): root.tar
    resolution: 800x600x32
EOF
mcopy -i "$P" "$LIMINE_DIR/limine-bios.sys" "$OUT/limine.conf" ::/boot/limine/
if [ "$ARCH" = x86_64 ]; then
  # UEFI (OVMF, a PC's firmware): the removable-media path on this FAT volume.
  mmd -i "$P" ::/EFI ::/EFI/BOOT
  mcopy -i "$P" "$LIMINE_DIR/BOOTX64.EFI" ::/EFI/BOOT/
fi
mcopy -i "$P" "$KERNEL" ::/boot/berrry.elf
mcopy -i "$P" "$ROOTTAR" ::/boot/
"$LIMINE_DIR/limine" bios-install "$IMG" >/dev/null
fi
D="$IMG@@$((DSTART * 512))"
if [ -f "$NEW_DATA" ]; then
  dd if="$NEW_DATA" of="$IMG" bs=1048576 seek=$((DSTART / 2048)) conv=notrunc 2>/dev/null
  rm -f "$NEW_DATA"
else
  mformat -i "$D" -F -c 2 -T $DSIZE -v BDATA ::
  mmd -i "$D" ::/state ::/data
fi
echo "data partition: $DATA_NOTE"
# --project: the widget tree as Claude Code's project folder (see the top).
if [ "$PROJECT" = true ]; then
  if [ "$REFRESH_PROJECT" = true ]; then mdeltree -i "$D" ::/data/berry-os >/dev/null 2>&1 || true; fi
  if mdir -i "$D" ::/data/berry-os >/dev/null 2>&1; then
    echo "project: ::/data/berry-os kept (Claude's copy; --refresh-project replaces it)"
  elif [ -d "$STAGE/os" ]; then
    mmd -i "$D" ::/data/berry-os
    mcopy -i "$D" -s -m -Q "$STAGE/os" ::/data/berry-os/
    echo "project: widget tree -> ::/data/berry-os/os ($(du -sh "$STAGE/os" | cut -f1))"
  else
    echo "project: no widget tree staged (--tiny), ::/data/berry-os not made" >&2
  fi
fi
# The GM SoundFont (see the top): same URL, size and sha256 as SOUNDFONT in
# os/lib/_wine_apps.js and the NOTICE.md entry.
SF_URL=https://raw.githubusercontent.com/mrbumpy409/GeneralUser-GS/97049183643d5fc5a9322a69c5b09efb667c6c3a/GeneralUser-GS.sf2
SF_SHA=9575028c7a1f589f5770fccc8cff2734566af40cd26ed836944e9a5152688cfe
sha256_of() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{ print $1 }'; else sha256sum "$1" | awk '{ print $1 }'; fi; }
if [ "$SOUNDFONT" = true ]; then
  D="$IMG@@$((DSTART * 512))"
  if mdir -i "$D" ::/data/wine/midi/GeneralUser-GS.sf2 >/dev/null 2>&1; then
    echo "soundfont: already on the data partition"
  else
    SF="$OUT/dl/GeneralUser-GS.sf2"
    if [ ! -f "$SF" ] || [ "$(sha256_of "$SF")" != "$SF_SHA" ]; then
      mkdir -p "$OUT/dl"
      curl -fsSL --retry 3 -o "$SF.part" "$SF_URL"
      [ "$(sha256_of "$SF.part")" = "$SF_SHA" ] || { echo "soundfont: sha256 mismatch for $SF_URL" >&2; rm -f "$SF.part"; exit 1; }
      mv "$SF.part" "$SF"
    fi
    for d in ::/data ::/data/wine ::/data/wine/midi; do mmd -i "$D" "$d" 2>/dev/null || true; done
    mcopy -i "$D" -o "$SF" ::/data/wine/midi/
    echo "soundfont: GeneralUser GS on the data partition"
  fi
fi
# --wine: the programs (lib/_wine_apps.js layout: wine/apps/<id>/,
# wine/fonts/) onto the data partition, fetched the way the app would
# (tools/wine/fetch-apps.js; WINE_DATA=<dir> reuses a filled data root).
if [ "$WINE" = true ]; then
  WD="${WINE_DATA:-$ROOT/build/wine/data}"
  if [ -z "${WINE_DATA:-}" ]; then node "$ROOT/tools/wine/fetch-apps.js" --data "$WD" $WINE_APPS >&2; fi
  D="$IMG@@$((DSTART * 512))"
  mmd -i "$D" ::/data/wine ::/data/wine/apps 2>/dev/null || true
  mcopy -i "$D" -s -o -Q "$WD/wine/fonts" ::/data/wine/
  for a in $WINE_APPS; do
    [ -d "$WD/wine/apps/$a" ] || { echo "no $WD/wine/apps/$a" >&2; exit 1; }
    mcopy -i "$D" -s -o -Q "$WD/wine/apps/$a" ::/data/wine/apps/
  done
  echo "wine: $WINE_APPS + fonts on the data partition"
  wine_warning
fi
echo "image: $IMG ($(du -h "$ROOTTAR" | cut -f1) ramfs, kernel $(du -h "$KERNEL" | cut -f1))"
