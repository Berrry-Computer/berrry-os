#!/usr/bin/env python3
"""Stage a vibe/data/wine/ tree for app.wine@full from a wine-assembly checkout.

  stage-data.py WINE_ASSEMBLY OUT_DATA_ROOT [file-or-dir ...]

Writes OUT_DATA_ROOT/wine/fonts/: the Win98 bitmap .FON strikes plus the open
TrueType substitutes under the file names Win98 used (ARIAL.TTF is Liberation
Sans, per wine-assembly fonts/substitutions.json -- no Microsoft font files).
Every extra argument is copied into OUT_DATA_ROOT/wine/ (a directory: all its
files, e.g. binaries/dx-sdk/bin for the samples and their .ppm/.bmp data).
The emulator asks for C:\\WINDOWS\\FONTS\\X and for files next to the .exe by
base name; app.wine resolves both against this directory.

Desktop icons: wine-assembly's icons/apps/*.png (32x32 RGBA, extracted from the
programs' own icon resources) are decoded here and written as raw RGBA to
OUT_DATA_ROOT/wine/icons/<EXE>.rgba, which ctx.drawImage takes as is (the
engine has no PNG decoder). Only icons for the programs in ICONS are staged.
"""
import json
import os
import shutil
import struct
import sys
import zlib

# exe base name -> wine-assembly icons/apps/<name>.png
ICONS = {
    'SOL': 'sol', 'WINMINE': 'winmine_wep', 'NOTEPAD': 'notepad', 'SKI32': 'ski32',
    'CALC': 'calc', 'FREECELL': 'freecell', 'MSPAINT': 'mspaint98',
}


def png_rgba(path):
    """Decode a non-interlaced 8-bit RGBA/RGB PNG -> (w, h, bytes RGBA)."""
    data = open(path, 'rb').read()
    if data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('not a PNG: ' + path)
    pos, idat, w = 8, b'', 0
    while pos < len(data):
        n, kind = struct.unpack('>I4s', data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + n]
        if kind == b'IHDR':
            w, h, depth, ctype, _, _, lace = struct.unpack('>IIBBBBB', body)
            if depth != 8 or ctype not in (2, 6) or lace:
                raise ValueError('unsupported PNG format: ' + path)
            bpp = 4 if ctype == 6 else 3
        elif kind == b'IDAT':
            idat += body
        pos += 12 + n
    raw, stride, out, prev = zlib.decompress(idat), w * bpp, bytearray(), bytearray(w * bpp)
    for y in range(h):
        f, row = raw[y * (stride + 1)], bytearray(raw[y * (stride + 1) + 1:(y + 1) * (stride + 1)])
        for i in range(stride):
            a = row[i - bpp] if i >= bpp else 0
            b, c = prev[i], prev[i - bpp] if i >= bpp else 0
            if f == 1: row[i] = (row[i] + a) & 255
            elif f == 2: row[i] = (row[i] + b) & 255
            elif f == 3: row[i] = (row[i] + (a + b) // 2) & 255
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                row[i] = (row[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        for x in range(w):
            px = row[x * bpp:x * bpp + bpp]
            out += px if bpp == 4 else px + b'\xff'
        prev = row
    return w, h, bytes(out)


def stage_icons(wa, out):
    icons_out = os.path.join(out, 'wine', 'icons')
    os.makedirs(icons_out, exist_ok=True)
    n = 0
    for exe, name in ICONS.items():
        src = os.path.join(wa, 'icons', 'apps', name + '.png')
        if not os.path.exists(src):
            continue
        w, h, rgba = png_rgba(src)
        if (w, h) != (32, 32):
            continue
        open(os.path.join(icons_out, exe + '.rgba'), 'wb').write(rgba)
        n += 1
    return n


def main(wa, out, extras):
    fonts_in = os.path.join(wa, 'fonts')
    fonts_out = os.path.join(out, 'wine', 'fonts')
    os.makedirs(fonts_out, exist_ok=True)
    n = 0
    for f in os.listdir(fonts_in):
        if f.lower().endswith('.fon'):
            shutil.copy(os.path.join(fonts_in, f), os.path.join(fonts_out, f.upper()))
            n += 1
    subs = json.load(open(os.path.join(fonts_in, 'substitutions.json')))
    for face in subs.get('faces', []):
        for style, src in face.get('styles', {}).items():
            dst = face.get('win98Files', {}).get(style)
            if dst and os.path.exists(os.path.join(fonts_in, src)):
                shutil.copy(os.path.join(fonts_in, src), os.path.join(fonts_out, dst.upper()))
                n += 1
    m = 0
    for x in extras:
        files = [os.path.join(x, f) for f in os.listdir(x)] if os.path.isdir(x) else [x]
        for f in files:
            if os.path.isfile(f):
                shutil.copy(f, os.path.join(out, 'wine', os.path.basename(f).upper()))
                m += 1
    k = stage_icons(wa, out)
    print('staged %d font files, %d program/data files, %d icons -> %s' % (n, m, k, os.path.join(out, 'wine')))


if __name__ == '__main__':
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2], sys.argv[3:])
