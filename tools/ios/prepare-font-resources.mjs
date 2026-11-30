#!/usr/bin/env node
// Stage the existing redistributable fonts needed by the iOS framebuffer.
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
// argv[2]: another destination (scripts/build-mac.sh stages the Mac app's fonts).
const destination = process.argv[2] ? resolve(process.argv[2]) : join(root, 'build/ios-resources/fonts');
const sources = {
  'default.ttf': join(root, 'testbed/fonts/default.ttf'),
  'DroidSansMono.ttf': join(root, 'testbed/fonts/DroidSansMono.ttf'),
  // Inter is the UI face (regular + real bold for ctx.setFont(size, 'bold'));
  // default.ttf stays as the fallback the engine uses when Inter is absent.
  'Inter-Regular.ttf': join(root, 'testbed/fonts/Inter-Regular.ttf'),
  'Inter-Bold.ttf': join(root, 'testbed/fonts/Inter-Bold.ttf'),
  'fallback.conf': join(root, 'testbed/fonts/fallback.conf'),
};
for (const name of ['NotoSansSymbols.ttf', 'NotoSansSymbols2-Regular.ttf', 'NotoEmoji.ttf', 'NotoSansCJKsc-Regular.otf'])
  sources[name] = join(root, 'vibe/fonts', name);
for (const name of ['Fonts-NOTICE.txt', 'Apache-2.0.txt', 'OFL-1.1.txt', 'NotoCJK-LICENSE.txt'])
  sources[name] = join(root, 'tools/ios/font-licenses', name);
const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };
const missing = Object.values(sources).filter((path) => !isFile(path)).map((path) => relative(root, path));
if (missing.length) {
  console.error('Missing fonts: ' + missing.join(', ') + '. Run bash scripts/fetch-fonts.sh first.');
  process.exit(1);
}
const cjk = sources['NotoSansCJKsc-Regular.otf'];
if (createHash('sha256').update(readFileSync(cjk)).digest('hex') !== '2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b') {
  console.error('Unexpected CJK font checksum; run bash scripts/fetch-fonts.sh');
  process.exit(1);
}
mkdirSync(destination, { recursive: true });
for (const [name, source] of Object.entries(sources)) {
  // Copy contents, mode and timestamps (as shutil.copy2 did).
  const target = join(destination, name);
  const info = statSync(source);
  copyFileSync(source, target);
  chmodSync(target, info.mode & 0o7777);
  utimesSync(target, info.atime, info.mtime);
}
appendFileSync(join(destination, 'fallback.conf'), '\n# CJK outline fallback (SC regional glyph shapes).\nNotoSansCJKsc-Regular.otf\n');
console.log('Staged Inter, default, mono, symbol, monochrome emoji and CJK faces in ' + relative(root, destination));
