// Aggregate facts about an image's by-name access sites (counts only; no identifier text printed
// unless --names, which is for our own corpus images).
//
//   node sitenames.mjs BIN [--names]
import { Image } from './aotimage.mjs';

const [bin, ...rest] = process.argv.slice(2);
const img = new Image((await import('fs')).readFileSync(bin));
const s = img.section('NamesOfSites'), n = s.size / 2;
const idsec = img.section('Identifiers');
let esc = 0, max = 0;
const hist = new Map();
for (let i = 0; i < n; i++) {
  const v = img.u16(s.at + 2 * i);
  if (v === 0xffff) esc++; else if (v > max) max = v;
  const b = v >> 12; hist.set(b, (hist.get(b) || 0) + 1);
}
console.log(JSON.stringify({ sites: n, escapes: esc, maxId: max, identifiersBytes: idsec.size, sections: Object.fromEntries(Object.entries(img.sections).map(([k, [o, z]]) => [k, z])) }));
if (rest.includes('--names')) {
  const { ImageText } = await import('./imagetext.mjs');
  const t = new ImageText(img);
  for (let i = 0; i < n; i++) { const v = img.u16(s.at + 2 * i); console.log(i, v, v === 0xffff ? '<escape>' : t.identifier(v)); }
}
