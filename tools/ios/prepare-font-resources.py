#!/usr/bin/env python3
"""Stage the existing redistributable fonts needed by the iOS framebuffer."""
from pathlib import Path
import shutil
import hashlib

root = Path(__file__).resolve().parents[2]
destination = root / 'build/ios-resources/fonts'
sources = {
    'default.ttf': root / 'testbed/fonts/default.ttf',
    'DroidSansMono.ttf': root / 'testbed/fonts/DroidSansMono.ttf',
    # Inter is the UI face (regular + real bold for ctx.setFont(size, 'bold'));
    # default.ttf stays as the fallback the engine uses when Inter is absent.
    'Inter-Regular.ttf': root / 'testbed/fonts/Inter-Regular.ttf',
    'Inter-Bold.ttf': root / 'testbed/fonts/Inter-Bold.ttf',
    'fallback.conf': root / 'testbed/fonts/fallback.conf',
}
for name in ('NotoSansSymbols.ttf', 'NotoSansSymbols2-Regular.ttf', 'NotoEmoji.ttf', 'NotoSansCJKsc-Regular.otf'):
    sources[name] = root / 'vibe/fonts' / name
for name in ('Fonts-NOTICE.txt', 'Apache-2.0.txt', 'OFL-1.1.txt', 'NotoCJK-LICENSE.txt'):
    sources[name] = root / 'tools/ios/font-licenses' / name
missing = [str(path.relative_to(root)) for path in sources.values() if not path.is_file()]
if missing:
    raise SystemExit('Missing fonts: ' + ', '.join(missing) + '. Run bash scripts/fetch-fonts.sh first.')
cjk = sources['NotoSansCJKsc-Regular.otf']
if hashlib.sha256(cjk.read_bytes()).hexdigest() != '2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b':
    raise SystemExit('Unexpected CJK font checksum; run bash scripts/fetch-fonts.sh')
destination.mkdir(parents=True, exist_ok=True)
for name, source in sources.items():
    shutil.copy2(source, destination / name)
with (destination / 'fallback.conf').open('a') as config:
    config.write('\n# CJK outline fallback (SC regional glyph shapes).\nNotoSansCJKsc-Regular.otf\n')
print('Staged Inter, default, mono, symbol, monochrome emoji and CJK faces for iOS')
