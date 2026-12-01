#!/usr/bin/env python3
"""Turn a kernel panel dump on port 0xE9 into a PNG.

    python3 -I tools/baremetal/e9-frame.py LOG OUT.png

LOG is anything holding the dump lines, with or without a prefix per line:
a DOSBox-X log ("LOG: Bochs port E9h: F12,40:..."), a QEMU -debugcon file,
or a Bochs log. The kernel writes them when /vibe/fbdump is set
(mk-image.sh --fbdump SEC): "FB <w> <h>", "F<y>,<x>:<rrggbb...>", "FB end".
With repeated dumps (--fbdump 'SEC EVERY'), an OUT holding a printf
pattern (frame-%03d.png) gets one PNG per dump; a plain OUT gets the last.
Uses only the standard library (zlib for the PNG).
"""
import re
import struct
import sys
import zlib

HEAD = re.compile(r'FB (\d+) (\d+)\s*$')
ROW = re.compile(r'F(\d+),(\d+):([0-9a-f]+)\s*$')


def main(log, out):
    w = h = None
    px = None
    got = 0
    n = 0
    with open(log, 'r', errors='replace') as f:
        for line in f:
            m = HEAD.search(line)
            if m:
                if px is not None and '%' in out:
                    write(out % n, w, h, px, got)
                    n += 1
                w, h = int(m.group(1)), int(m.group(2))
                px = bytearray(w * h * 3)
                got = 0
                continue
            if px is None:
                continue
            m = ROW.search(line)
            if not m:
                continue
            y, x, hx = int(m.group(1)), int(m.group(2)), m.group(3)
            data = bytes.fromhex(hx[: len(hx) // 6 * 6])
            o = (y * w + x) * 3
            px[o:o + len(data)] = data
            got += len(data) // 3
    if px is None:
        sys.exit('no "FB w h" header in ' + log)
    write(out % n if '%' in out else out, w, h, px, got)


def write(out, w, h, px, got):
    raw = b''.join(b'\0' + bytes(px[y * w * 3:(y + 1) * w * 3]) for y in range(h))

    def chunk(kind, body):
        c = kind + body
        return struct.pack('>I', len(body)) + c + struct.pack('>I', zlib.crc32(c) & 0xffffffff)

    png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')
    with open(out, 'wb') as f:
        f.write(png)
    print(f'{out}: {w}x{h}, {got}/{w * h} pixels')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
