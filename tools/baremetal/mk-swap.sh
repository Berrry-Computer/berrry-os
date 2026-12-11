#!/bin/sh
# Put a swap file on the bare-metal image's data partition:
#
#   tools/baremetal/mk-swap.sh --mb N [--arch x86_64] | --off [--arch x86_64]
#
# Writes ::/swap.bin (N MiB of zeros) to build/baremetal[-x86_64]/disk.img.
# The kernel (hosts/baremetal/src/vm.zig) pages its heap out to the longest
# contiguous run of the file when RAM runs short (RAM < 1536 MiB, or
# mk-image.sh --disk-conf swap=on). mcopy writes a new file into one run
# on a volume with that much contiguous free space; check the boot log's
# `vm: swap ... MiB` line for what the kernel got. --off removes it.
# The file survives mk-image.sh rebuilds (the data partition is kept).
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)"
OUT="$ROOT/build/baremetal"
MB=""
OFF=0
while [ $# -gt 0 ]; do
  case "$1" in
    --mb) MB="$2"; shift ;;
    --off) OFF=1 ;;
    --arch) [ "$2" = x86_64 ] && OUT="$ROOT/build/baremetal-x86_64"; shift ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
  shift
done
IMG="$OUT/disk.img"
[ -f "$IMG" ] || { echo "no $IMG: run tools/baremetal/mk-image.sh first" >&2; exit 1; }
export MTOOLS_SKIP_CHECK=1
D="$IMG@@$((131072 * 512))"
mdel -i "$D" ::/swap.bin >/dev/null 2>&1 || true
if [ "$OFF" = 1 ]; then echo "swap: removed"; exit 0; fi
case "$MB" in ''|*[!0-9]*) echo "--mb: a number of MiB" >&2; exit 2 ;; esac
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
dd if=/dev/zero of="$TMP/swap.bin" bs=1048576 count="$MB" 2>/dev/null
mcopy -i "$D" "$TMP/swap.bin" ::/swap.bin
echo "swap: ::/swap.bin $MB MiB"
mdir -i "$D" ::/ | tail -2
