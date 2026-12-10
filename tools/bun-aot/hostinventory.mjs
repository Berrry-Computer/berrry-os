// What a Bun AOT image needs from its host: the builtins it references (ProgramTables.builtinCells
// and the code that loads them), the runtime operations it calls, by static reference count.
// Counts only: no string constant, identifier or function of the program is read.
//
//   node hostinventory.mjs BIN --builtins T.json [--map M] [--out inv.json]
//
//   T.json  the id -> name table of BIN's own Bun runtime (builtintable.mjs; for an image built by
//           another Bun than the profile release, `builtintable.mjs --from BIN ...` reads BIN's table)
//   M       stub names (BIN.map, or stubmatch.mjs's map for a v5 image) for operation counts
//
// A builtin reference is one of
//   cell load   ldur xA, [x26, #-0x18] ; ldr xB, [xA, #8*N]     (inline, or a per-cell stub entry:
//               then every bl/b to that entry is one reference)
//   site cell   bl CreateConstantAtSite.BuiltinCell(xN) ; .word N
//   fill value  mov/movk x10, #key ; bl ...->FillBuiltinValue    (key & 0xffffff = BuiltinID)
// Output: {builtins: {name: {cells, refs}}, groups: {group: {names, refs}}, operations: {op: sites}}
// where group = the namespace a host provides it from (node:fs, Bun, process, %NodeJSFS%, ...).
import fs from 'fs';
import { Image } from './aotimage.mjs';
import { builtinCells } from './raise.mjs';
import { stubRegions } from './stubmatch.mjs';
import { BunMap } from './bunmap.mjs';

export function builtinGroup(name) {
  if (!name) return '?';
  const p = name.split('.');
  if (/^(node|bun|internal|native):/.test(p[0])) return p[0];
  if (p[0] === 'globalThis') return p[1] || p[0];
  return p[0];
}

export function inventory(img, table, map) {
  const dv = img.dv, base = img.codeFile, size = img.codeSize, st = img.starts();
  const regs = stubRegions(img), inStub = (t) => regs.some(([lo, hi]) => t >= lo && t < hi);
  const cells = builtinCells(img);
  const w = (a) => dv.getUint32(base + a, true);
  const LDUR_X26_M18 = (0xf8400000 | (0x1e8 << 12) | (26 << 5)) >>> 0;
  // 1. cell loads anywhere in the code
  const entryCell = new Map(), inlineRefs = new Map();
  const cellAt = (a) => {
    const rA = w(a) & 31;
    for (let k = 1; k <= 3 && a + 4 * k < size; k++) {
      const v = w(a + 4 * k);
      if (((v & 0xffc00000) >>> 0) === 0xf9400000 && ((v >> 5) & 31) === rA) return ((v >> 10) & 0xfff);   // ldr [xA, #imm12*8]
      if (((v & 0xffe00c00) >>> 0) === 0xf8400000 && ((v >> 5) & 31) === rA) { const i9 = ((v >> 12) & 0x1ff) << 23 >> 23; return i9 >= 0 && i9 % 8 === 0 ? i9 / 8 : null; }
    }
    return null;
  };
  for (let a = 0; a < size; a += 4) {
    if (((w(a) & 0xffffffe0) >>> 0) !== LDUR_X26_M18) continue;
    const n = cellAt(a);
    if (n === null) continue;
    if (inStub(a)) entryCell.set(a, n); else inlineRefs.set(n, (inlineRefs.get(n) || 0) + 1);
  }
  // 2. calls from the functions: per-cell stub entries, site cells, fill values, runtime operations
  const refs = new Map(inlineRefs), fills = new Map(), ops = {};
  const add = (m, k, d = 1) => m.set(k, (m.get(k) || 0) + d);
  const tname = (t) => (map ? map.target(t) : null);
  const blob = img.stubBlob();
  for (let f = 0; f < st.length; f++) {
    if (f === blob.index) continue;
    const lo = st[f], hi = img.functionEnd(f);
    for (let a = lo; a < hi; a += 4) {
      const v = w(a), op = (v & 0xfc000000) >>> 0;
      if (op !== 0x94000000 && op !== 0x14000000) continue;
      const t = a + (((v & 0x3ffffff) << 6) >> 4);
      if (entryCell.has(t)) { add(refs, entryCell.get(t)); continue; }
      const nm = tname(t);
      if (!nm) continue;
      if (/^CreateConstantAtSite\.BuiltinCell/.test(nm.name) && a + 4 < hi) { add(refs, w(a + 4)); continue; }
      if (nm.operation === 'FillBuiltinValue' || /FillBuiltinValue$/.test(nm.name)) {
        let key = 0;
        for (let b = a - 4, k = 0; k < 3 && b >= lo; k++, b -= 4) {
          const u = w(b);
          if ((u & 0x1f) !== 10) break;
          if (((u & 0xff800000) >>> 0) === 0xd2800000) key |= ((u >> 5) & 0xffff) * 2 ** (16 * ((u >> 21) & 3));          // movz
          else if (((u & 0xff800000) >>> 0) === 0xf2800000) key |= ((u >> 5) & 0xffff) * 2 ** (16 * ((u >> 21) & 3));     // movk
          else break;
        }
        add(fills, key & 0xffffff);
        continue;
      }
      if (nm.operation) ops[nm.operation] = (ops[nm.operation] || 0) + 1;
    }
  }
  // 3. name them
  const builtins = {};
  const byName = (nm) => (builtins[nm] || (builtins[nm] = { cells: 0, refs: 0 }));
  cells.forEach((key, n) => { const nm = table[key & 0xffffff] || '#' + (key & 0xffffff); byName(nm).cells++; byName(nm).refs += refs.get(n) || 0; });
  for (const [id, c] of fills) byName(table[id] || '#' + id).refs += c;
  const groups = {};
  for (const [nm, b] of Object.entries(builtins)) { const g = builtinGroup(nm); const e = groups[g] || (groups[g] = { names: 0, refs: 0 }); e.names++; e.refs += b.refs; }
  const unknownCells = [...refs.keys()].filter((n) => n >= cells.length).length;
  return { builtins, groups, operations: ops, totals: { cells: cells.length, cellRefs: [...refs.values()].reduce((s, x) => s + x, 0), fillRefs: [...fills.values()].reduce((s, x) => s + x, 0), cellStubEntries: entryCell.size, unknownCells } };
}

if (process.argv[1] && process.argv[1].endsWith('hostinventory.mjs')) {
  const args = process.argv.slice(2), opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const img = new Image(fs.readFileSync(args[0]));
  const map = opt('--map', null) ? BunMap.open(opt('--map')) : BunMap.open(args[0] + '.map');
  const table = JSON.parse(fs.readFileSync(opt('--builtins'), 'utf8'));
  const inv = inventory(img, table, map);
  if (opt('--out', null)) fs.writeFileSync(opt('--out'), JSON.stringify(inv, null, 1));
  const top = (o, k, n) => Object.entries(o).sort((a, b) => b[1][k] - a[1][k]).slice(0, n);
  console.log(JSON.stringify(inv.totals));
  for (const [g, e] of top(inv.groups, 'refs', 30)) console.log(`${String(e.refs).padStart(8)} ${String(e.names).padStart(5)}  ${g}`);
}
