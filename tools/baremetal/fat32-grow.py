#!/usr/bin/env python3
"""Grow a FAT32 volume into a bigger partition, keeping every file.

    python3 -I tools/baremetal/fat32-grow.py OLD.img NEW.img OFFSET SECTORS

OLD.img is the old partition (a raw FAT32 volume). It is written into
NEW.img at byte OFFSET as a volume of SECTORS sectors. Cluster numbers stay
the same: the reserved area is copied (boot sector, FSInfo, backup boot
sector, with the new size and FAT size), each FAT is the old one followed by
free entries, and the data region is copied after the bigger FATs. Directory
entries, long names, timestamps and file contents are moved as raw bytes;
no file is ever read out of the volume. Used by mk-image.sh when the data
partition grows (--data-mb). Shrinking is refused (exit 3).
"""
import struct
import sys

CHUNK = 4 << 20


def u16(b, o):
    return struct.unpack_from('<H', b, o)[0]


def u32(b, o):
    return struct.unpack_from('<I', b, o)[0]


def main():
    if len(sys.argv) != 5:
        print(__doc__.strip().splitlines()[2].strip(), file=sys.stderr)
        return 2
    old_path, new_path, offset, new_total = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
    with open(old_path, 'rb') as old:
        bs = bytearray(old.read(512))
        if bs[510:512] != b'\x55\xaa' or u16(bs, 11) != 512 or u16(bs, 22) != 0:
            print('fat32-grow: not a FAT32 volume with 512-byte sectors', file=sys.stderr)
            return 1
        spc, rsvd, nfats = bs[13], u16(bs, 14), bs[16]
        old_total, old_fatsz = u32(bs, 32), u32(bs, 36)
        fsinfo, backup = u16(bs, 48), u16(bs, 50)
        if new_total < old_total:
            print('fat32-grow: new size %d < old size %d sectors' % (new_total, old_total), file=sys.stderr)
            return 3
        # Smallest FAT that covers the clusters it leaves room for.
        fatsz = old_fatsz
        while True:
            clusters = (new_total - rsvd - nfats * fatsz) // spc
            need = ((clusters + 2) * 4 + 511) // 512
            if need <= fatsz:
                break
            fatsz = need
        old_data = rsvd + nfats * old_fatsz
        old_clusters = (old_total - old_data) // spc
        new_data = rsvd + nfats * fatsz
        old.seek(0)
        reserved = bytearray(old.read(rsvd * 512))
        for s in {0, backup} - {0xffff}:
            if s < rsvd:
                struct.pack_into('<I', reserved, s * 512 + 32, new_total)
                struct.pack_into('<I', reserved, s * 512 + 36, fatsz)
        # FSInfo: free count and next-free hint unknown (recomputed on mount).
        if fsinfo < rsvd and reserved[fsinfo * 512:fsinfo * 512 + 4] == b'RRaA':
            struct.pack_into('<II', reserved, fsinfo * 512 + 488, 0xffffffff, 0xffffffff)
        old.seek(rsvd * 512)
        fat = old.read(old_fatsz * 512)
        # Entries past the old last cluster must read as free.
        keep = (old_clusters + 2) * 4
        fat = fat[:keep] + bytes(fatsz * 512 - keep)
        with open(new_path, 'r+b') as new:
            new.seek(offset)
            new.write(reserved)
            for _ in range(nfats):
                new.write(fat)
            new.seek(offset + new_data * 512)
            old.seek(old_data * 512)
            left = old_clusters * spc * 512
            while left > 0:
                buf = old.read(min(CHUNK, left))
                if not buf:
                    break
                new.write(buf)
                left -= len(buf)
            # The rest of the data region is free: zero it (the new image is
            # already zero-filled, but be explicit about the volume's end).
            end = offset + new_total * 512
            if new.seek(0, 2) < end:
                new.truncate(end)
    print('fat32-grow: %d -> %d sectors, FAT %d -> %d sectors, %d -> %d clusters' % (
        old_total, new_total, old_fatsz, fatsz, old_clusters, (new_total - new_data) // spc))
    return 0


if __name__ == '__main__':
    sys.exit(main())
