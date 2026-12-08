#!/bin/sh
# Build the Berrry OS bare-metal disk image:
#   build/baremetal/disk.img   192 MiB, MBR, Limine (BIOS)
#     partition 1: 63 MiB FAT32 boot volume
#       /boot/limine/limine-bios.sys  /boot/limine/limine.conf
#       /boot/berrry.elf              the Zig kernel + engine (multiboot1)
#       /boot/root.tar                ramfs: the widget tree + fonts
#     partition 2: 128 MiB FAT32 data volume (1 KiB clusters, 130k+ of them)
#       /state /data                  /vibe/state and /vibe/data, written
#                                     through by the kernel (persist.zig)
#   The data partition is carried over from the previous disk.img when there
#   is one (--fresh-data starts it empty).
#
#   tools/baremetal/mk-image.sh [--demo] [--boot SPEC] [--overlay-keyboard] [--tiny]
#                               [--tz +HHMM] [--rtc-local] [--cpu pentium|pentiumpro|pentium4]
#                               [--fbdump SEC] [--fresh-data] [--no-accel] [--perf]
#                               [--inputtest FILE]
#                               [--audiotest 'tone|js HZ MS'] [--blaster 'A220 I5 D1 H5']
#                               [--net-test URL]... [--net-conf LINE]...
#                               [--extra-ca CA.pem] [--wine] [--wine-apps 'sol notepad']
#                               [--boot-params JSON] [--no-soundfont]
#                               [--gpu-size WxH|off] [--gpu-conf LINE]...
#
# --net-test URL: list URL in /vibe/nettest for app.nettest@full (dev/),
# which fetches each with env.http once DHCP is up and logs the results.
# --net-conf LINE: a line of /vibe/net.conf (`off`, `ne2k=0x300,9`).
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
# --tz: the display timezone written to /vibe/clock.conf (default: this
# host's `date +%z`). --rtc-local: the machine's RTC keeps local time
# (DOSBox-X, a PC that dual-boots Windows); default UTC (QEMU).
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
SOUNDFONT=true
FBDUMP=""
NO_ACCEL=false
AUDIOTEST=""
BLASTER=""
NET_TEST=""
NET_CONF=""
EXTRA_CA=""
GPU_SIZE=""
GPU_CONF=""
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
    --cpu) CPU="$2"; shift ;;
    --fresh-data) FRESH_DATA=true ;;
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
    --extra-ca) EXTRA_CA="$2"; shift ;;
    --gpu-size) GPU_SIZE="$2"; shift ;;
    --gpu-conf) GPU_CONF="$GPU_CONF$2
"; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done
mkdir -p "$OUT"
# --wine puts third-party Windows programs (Microsoft's Solitaire, Notepad,
# ...) on the image. Berrry OS does not distribute them (docs/berrry-wine.md,
# "Windows content"): such an image is for local testing, never published.
wine_warning() {
  echo "WARNING: --wine: this image contains third-party Windows programs ($WINE_APPS)." >&2
  echo "WARNING: for local testing only; do not publish or share $OUT/disk.img." >&2
}
if [ "$WINE" = true ]; then wine_warning; fi

# ---- Limine ------------------------------------------------------------------
if [ ! -x "$LIMINE_DIR/limine" ]; then
  mkdir -p "$OUT/dl" "$LIMINE_DIR"
  [ -f "$OUT/dl/limine.tar.gz" ] || curl -fsSL "$LIMINE_URL" -o "$OUT/dl/limine.tar.gz"
  tar -xzf "$OUT/dl/limine.tar.gz" -C "$LIMINE_DIR" --strip-components=1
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
  WINE_GEN_ONLY=1 QJS_DIR="$QJS_DIR" sh "$ROOT/tools/wine/build-wine.sh" >/dev/null
fi
( cd "$ROOT/hosts/baremetal" && "$ZIG" build -Ddemo="$DEMO" -Dcpu="$CPU" -Dwine="$WINE" -Dx87_nan_safe="${BM_X87_NAN_SAFE:-true}" -p "$OUT/zig-out" )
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
if [ -n "$EXTRA_CA" ]; then cp "$EXTRA_CA" "$STAGE/vibe/ca-extra.pem"; echo "WARNING: test image: extra HTTPS root $EXTRA_CA"; fi
ROOTTAR="$OUT/root.tar"
rm -f "$ROOTTAR"
( cd "$STAGE" && COPYFILE_DISABLE=1 tar --format ustar --no-xattrs --no-mac-metadata -cf "$ROOTTAR" vibe $( [ -d "$STAGE/os" ] && echo os ) )

# ---- disk image ----------------------------------------------------------------------
IMG="$OUT/disk.img"
PSTART=2048
PSIZE=$((131072 - PSTART))  # boot partition: 1 MiB .. 64 MiB
DSTART=131072
DSIZE=262144                # data partition: 128 MiB
SECTORS=$((DSTART + DSIZE)) # 192 MiB
OLD_DATA="$OUT/data-part.img"
rm -f "$OLD_DATA"
if [ "$FRESH_DATA" = false ] && [ -f "$IMG" ] && [ "$(wc -c < "$IMG" | tr -d ' ')" -eq $((SECTORS * 512)) ]; then
  dd if="$IMG" of="$OLD_DATA" bs=512 skip=$DSTART count=$DSIZE 2>/dev/null
fi
rm -f "$IMG"
dd if=/dev/zero of="$IMG" bs=512 count=$SECTORS 2>/dev/null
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
export MTOOLS_SKIP_CHECK=1
P="$IMG@@$((PSTART * 512))"
mformat -i "$P" -F -T $PSIZE -v BERRRY ::
mmd -i "$P" ::/boot ::/boot/limine
cat > "$OUT/limine.conf" <<EOF
timeout: 0
verbose: yes

/Berrry OS
    protocol: multiboot1
    path: boot():/boot/berrry.elf
    module_path: boot():/boot/root.tar
    module_string: root.tar
    resolution: 800x600x32
EOF
mcopy -i "$P" "$LIMINE_DIR/limine-bios.sys" "$OUT/limine.conf" ::/boot/limine/
mcopy -i "$P" "$KERNEL" ::/boot/berrry.elf
mcopy -i "$P" "$ROOTTAR" ::/boot/
"$LIMINE_DIR/limine" bios-install "$IMG" >/dev/null
if [ -f "$OLD_DATA" ]; then
  dd if="$OLD_DATA" of="$IMG" bs=512 seek=$DSTART conv=notrunc 2>/dev/null
  rm -f "$OLD_DATA"
  echo "data partition: kept from the previous image"
else
  D="$IMG@@$((DSTART * 512))"
  mformat -i "$D" -F -c 2 -T $DSIZE -v BDATA ::
  mmd -i "$D" ::/state ::/data
  echo "data partition: fresh"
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
