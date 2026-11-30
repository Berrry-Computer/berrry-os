#!/bin/sh
# Build the Berrry OS bare-metal disk image:
#   build/baremetal/disk.img   64 MiB, MBR, one FAT32 partition, Limine (BIOS)
#     /boot/limine/limine-bios.sys  /boot/limine/limine.conf
#     /boot/berrry.elf              the Zig kernel + engine (multiboot1)
#     /boot/root.tar                ramfs: the widget tree + fonts
#
#   tools/baremetal/mk-image.sh [--demo] [--boot SPEC] [--overlay-keyboard] [--tiny]
#                               [--tz +HHMM] [--rtc-local] [--cpu pentium|pentiumpro]
#                               [--fbdump SEC]
#
# --fbdump SEC: SEC seconds after boot the kernel dumps the panel (half
# size) to port 0xE9 once; tools/baremetal/e9-frame.py makes a PNG of it.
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
OVERLAY_KBD=false
TINY=false
TZ_OFF="$(date +%z)"
RTC=utc
CPU=pentium  # i586: DOSBox-X cannot run CMOV (build.zig)
FBDUMP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --demo) DEMO=true ;;
    --boot) BOOT_SPEC="$2"; shift ;;
    --overlay-keyboard) OVERLAY_KBD=true ;;
    --tiny) TINY=true ;;
    --tz) TZ_OFF="$2"; shift ;;
    --rtc-local) RTC=local ;;
    --cpu) CPU="$2"; shift ;;
    --fbdump) FBDUMP="$2"; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done
mkdir -p "$OUT"

# ---- Limine ------------------------------------------------------------------
if [ ! -x "$LIMINE_DIR/limine" ]; then
  mkdir -p "$OUT/dl" "$LIMINE_DIR"
  [ -f "$OUT/dl/limine.tar.gz" ] || curl -fsSL "$LIMINE_URL" -o "$OUT/dl/limine.tar.gz"
  tar -xzf "$OUT/dl/limine.tar.gz" -C "$LIMINE_DIR" --strip-components=1
  cc -O2 -o "$LIMINE_DIR/limine" "$LIMINE_DIR/limine.c"
fi

# ---- QuickJS sources (shared with the Kindle build) ----------------------------
QJS_VERSION="2026-06-04"
ART="$ROOT/tools/kindle/artifacts"
QJS_DIR="$ART/quickjs-$QJS_VERSION"
if [ ! -d "$QJS_DIR" ]; then
  mkdir -p "$ART"
  [ -f "$ART/quickjs-$QJS_VERSION.tar.xz" ] || curl -fsSL "https://bellard.org/quickjs/quickjs-$QJS_VERSION.tar.xz" -o "$ART/quickjs-$QJS_VERSION.tar.xz"
  tar -xf "$ART/quickjs-$QJS_VERSION.tar.xz" -C "$ART"
fi
sh "$ROOT/tools/kindle/patch-quickjs.sh" "$QJS_DIR"

# ---- kernel ----------------------------------------------------------------------
. "$ROOT/tools/baremetal/zig.sh"
bm_ensure_zig
echo "zig: $ZIG ($("$ZIG" version))"
( cd "$ROOT/engine/hosts/baremetal" && "$ZIG" build -Ddemo="$DEMO" -Dcpu="$CPU" -p "$OUT/zig-out" )
KERNEL="$OUT/zig-out/bin/berrry.elf"

# ---- ramfs: the widget tree + fonts as one ustar ------------------------------------
STAGE="$OUT/ramfs"
rm -rf "${STAGE:?}"
mkdir -p "$STAGE/vibe/fonts" "$STAGE/vibe/data" "$STAGE/vibe/state"
PLAT="$ROOT/vibe/android/eink/minimal_phone"
# Copy the tree without dev-only / heavy data (the ramfs lives in RAM).
if [ "$TINY" = false ]; then
  ( cd "$ROOT/vibe/android/eink" && tar -cf - --exclude '.DS_Store' minimal_phone ) | ( mkdir -p "$STAGE/vibe/android/eink" && cd "$STAGE/vibe/android/eink" && tar -xf - )
fi
# Fonts: the tracked testbed set (Inter + mono); fallback faces are optional.
for f in Inter-Regular.ttf Inter-Bold.ttf DroidSansMono.ttf default.ttf; do
  [ -f "$ROOT/testbed/fonts/$f" ] && cp "$ROOT/testbed/fonts/$f" "$STAGE/vibe/fonts/"
done
cp "$STAGE/vibe/fonts/DroidSansMono.ttf" "$STAGE/vibe/fonts/Hack-Regular.ttf" 2>/dev/null || true
if [ -n "$BOOT_SPEC" ]; then printf '%s\n' "$BOOT_SPEC" > "$STAGE/vibe/boot"; fi
if [ "$OVERLAY_KBD" = true ]; then : > "$STAGE/vibe/overlay-keyboard"; fi
printf 'tz=%s\nrtc=%s\n' "$TZ_OFF" "$RTC" > "$STAGE/vibe/clock.conf"
if [ -n "$FBDUMP" ]; then printf '%s\n' "$FBDUMP" > "$STAGE/vibe/fbdump"; fi
ROOTTAR="$OUT/root.tar"
rm -f "$ROOTTAR"
( cd "$STAGE" && COPYFILE_DISABLE=1 tar --format ustar --no-xattrs --no-mac-metadata -cf "$ROOTTAR" vibe )

# ---- disk image ----------------------------------------------------------------------
IMG="$OUT/disk.img"
SECTORS=131072              # 64 MiB
PSTART=2048
PSIZE=$((SECTORS - PSTART))
rm -f "$IMG"
dd if=/dev/zero of="$IMG" bs=512 count=$SECTORS 2>/dev/null
# One bootable FAT32 (LBA) partition at 1 MiB. Bytes: status, CHS, type,
# CHS, LBA start (LE), sector count (LE).
printf '\200\376\377\377\014\376\377\377\000\010\000\000\000\000\000\000' | dd of="$IMG" bs=1 seek=446 conv=notrunc 2>/dev/null
# the sector count (bytes 458-461), little endian:
printf "$(printf '\\%03o\\%03o\\%03o\\%03o' $((PSIZE & 255)) $(((PSIZE >> 8) & 255)) $(((PSIZE >> 16) & 255)) $(((PSIZE >> 24) & 255)))" | dd of="$IMG" bs=1 seek=458 conv=notrunc 2>/dev/null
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
mcopy -i "$P" "$KERNEL" "$ROOTTAR" ::/boot/
"$LIMINE_DIR/limine" bios-install "$IMG" >/dev/null
echo "image: $IMG ($(du -h "$ROOTTAR" | cut -f1) ramfs, kernel $(du -h "$KERNEL" | cut -f1))"
