// Module bodies entered: a yardstick for how far a run got.
// usage: node modcount.mjs BIN ENTRIES [OUT]
//   ENTRIES: one function number per line (a raised run's BUNAOT_PROFILE without its `cN` lines, or the
//   functions aotcalltrace.c saw the real binary enter); OUT: the module numbers, one per line.
// A module's program (ProgramTables 101 / 102, as raise.mjs reads them) names its body functions with op 2;
// a module counts as entered when one of its body functions was.
import fs from 'fs';
import { Image } from './aotimage.mjs';
import { programTable } from './raise.mjs';

const [bin, entries, out] = process.argv.slice(2);
if (!bin || !entries) { console.error('usage: node modcount.mjs BIN ENTRIES [OUT]'); process.exit(2); }
const img = Image.open(bin, '/dev/null');
const idx = programTable(img, 101), ins = programTable(img, 102);
const prog = (m) => {
  const res = [];
  let k = img.u32(idx.at + 4 * m);
  for (let j = 0; k < ins.n && j < 65536; j++, k++) {
    const w = img.u32(ins.at + 4 * k), op = w & 15, arg = w >>> 5;
    if (op === 0 || (op === 4 && j > 0)) break;
    res.push([op, arg]);
    if (op === 9 || op === 8) break;
  }
  return res;
};
const bodyOf = new Map();
let withBody = 0;
for (let m = 0; m < idx.n; m++) {
  let b = false;
  for (const [op, a] of prog(m)) if (op === 2) { b = true; if (!bodyOf.has(a)) bodyOf.set(a, []); bodyOf.get(a).push(m); }
  if (b) withBody++;
}
const ent = new Set(fs.readFileSync(entries, 'utf8').split('\n').filter((l) => /^\d/.test(l)).map((l) => +l.split(/\s+/)[0]));
const mods = new Set();
for (const f of ent) for (const m of bodyOf.get(f) || []) mods.add(m);
console.log(`modules ${idx.n}, with a body ${withBody}; functions entered ${ent.size}; module bodies entered ${[...ent].filter((f) => bodyOf.has(f)).length}; modules ${mods.size}`);
if (out) fs.writeFileSync(out, [...mods].sort((a, b) => a - b).join('\n') + '\n');
