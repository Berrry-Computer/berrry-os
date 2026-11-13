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
"""
import json
import os
import shutil
import sys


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
    print('staged %d font files, %d program/data files -> %s' % (n, m, os.path.join(out, 'wine')))


if __name__ == '__main__':
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2], sys.argv[3:])
