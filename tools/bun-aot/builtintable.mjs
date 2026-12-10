// Bun's builtin table (BuiltinID -> dotted name such as "console.log"), read
// from a Bun runtime built with symbols (the public `bun-*-profile` release
// asset ships its linker map). The table is compiled into the runtime
// (JSC::AOT::builtinTableBuiltins / builtinTableTextNames); an AOT image names builtin cells by BuiltinID.
//
//   node builtintable.mjs BUN_PROFILE_ELF LINKER_MAP OUT.json
//   node builtintable.mjs --from BIN BUN_PROFILE_ELF LINKER_MAP OUT.json
//       the table of another Bun runtime (BIN: any executable with a stripped Bun in it, e.g. an older
//       release): its text names are found by the profile build's first texts, its records by the
//       profile build's first four records (same kind / holder / name text). BuiltinIDs differ between
//       releases (1.4.6 v5 vs the canary: 17 of 7,443 ids agree), so an image must be raised with the
//       table of the Bun that built it.
//
// Record layout (struct Builtin, aot/builtins/AOTBuiltinTable.h, 40 bytes):
// kind u8 @0, holder u16 @16 (0xffff = none), name u16 @18. Kept per Bun version in the descriptor.
import fs from 'fs';

function symbols(mapText, names) {
  const out = {};
  for (const ln of mapText.split('\n')) {
    const m = /^\s*([0-9a-f]+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+\d+\s+(\S.*)$/.exec(ln);
    if (!m) continue;
    const sym = m[3].trim();
    for (const n of names) if (sym === n || sym === 'JSC::AOT::' + n) out[n] = { va: parseInt(m[1], 16), size: parseInt(m[2], 16) };
  }
  return out;
}

function elfLoads(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const phoff = Number(dv.getBigUint64(0x20, true)), es = dv.getUint16(0x36, true), n = dv.getUint16(0x38, true);
  const segs = [];
  for (let k = 0; k < n; k++) {
    const p = phoff + k * es;
    if (dv.getUint32(p, true) !== 1) continue;
    segs.push({ off: Number(dv.getBigUint64(p + 8, true)), va: Number(dv.getBigUint64(p + 16, true)), fsz: Number(dv.getBigUint64(p + 32, true)) });
  }
  return (va) => { for (const s of segs) if (va >= s.va && va < s.va + s.fsz) return va - s.va + s.off; throw new Error('va not in file: ' + va.toString(16)); };
}

// name ids past the text table: count + 2 + k is JSC's k-th well-known symbol (checked on the canary:
// Function.prototype -> hasInstance, Array -> species, Map.prototype -> toStringTag, Array.prototype ->
// unscopables); written [Symbol.x], which runtime/bunhost.js resolves
const WELL_KNOWN = ['asyncIterator', 'hasInstance', 'isConcatSpreadable', 'iterator', 'match', 'matchAll', 'replace', 'search', 'species', 'split', 'toPrimitive', 'toStringTag', 'unscopables'];
const symbolName = (k) => (k >= 2 && k - 2 < WELL_KNOWN.length ? `[Symbol.${WELL_KNOWN[k - 2]}]` : `#${k}`);

export function readBuiltinTable(elfPath, mapPath) {
  const buf = fs.readFileSync(elfPath);
  const S = symbols(fs.readFileSync(mapPath, 'utf8'), ['builtinTableBuiltins', 'builtinTableTextNameSlots', 'builtinTableTextNames']);
  const off = elfLoads(buf);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const B = S.builtinTableBuiltins, SL = S.builtinTableTextNameSlots, TX = S.builtinTableTextNames;
  const REC = 40, nb = B.size / REC;
  const bo = off(B.va), so = off(SL.va), to = off(TX.va);
  // builtinTableTextNames: u32 count, count+1 u32 offsets, then NUL-terminated texts
  const nNames = dv.getUint32(to, true), t0 = to + 4 + 4 * (nNames + 1);
  const nameText = (name) => {
    if (name >= nNames) return symbolName(name - nNames);
    const a = dv.getUint32(to + 4 + 4 * name, true), b = dv.getUint32(to + 8 + 4 * name, true);
    return buf.toString('latin1', t0 + a, t0 + b - 1);
  };
  const rec = (i) => ({ kind: buf[bo + REC * i], holder: dv.getUint16(bo + REC * i + 16, true), name: dv.getUint16(bo + REC * i + 18, true) });
  const out = [];
  for (let i = 0; i < nb; i++) {
    const path = [];
    let id = i, guard = 0;
    while (guard++ < 12) { const r = rec(id); path.push(nameText(r.name)); if (r.holder === 0xffff || r.holder === id) break; id = r.holder; }
    out.push(path.reverse().filter((x, k, a) => !(k === 0 && a.length > 1 && x === 'globalThis')).join('.'));
  }
  return out;
}

/** BIN's own builtin table, located with the profile build's table as a pattern (see the header) */
export function readBuiltinTableLike(binPath, elfPath, mapPath) {
  const buf = fs.readFileSync(elfPath), cb = fs.readFileSync(binPath);
  const S = symbols(fs.readFileSync(mapPath, 'utf8'), ['builtinTableBuiltins', 'builtinTableTextNames']);
  const off = elfLoads(buf), dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const to = off(S.builtinTableTextNames.va), nNames = dv.getUint32(to, true), t0 = to + 4 + 4 * (nNames + 1), bo = off(S.builtinTableBuiltins.va);
  const pt = cb.indexOf(buf.subarray(t0, t0 + 64));
  if (pt < 0) throw new Error('text names not found in ' + binPath);
  let cTo = -1;
  for (let n = 1000; n < 60000 && cTo < 0; n++) { const c = pt - 4 - 4 * (n + 1); if (c >= 0 && cb.readUInt32LE(c) === n && cb.readUInt32LE(c + 4) === 0) cTo = c; }
  if (cTo < 0) throw new Error('text name count not found');
  const cn = cb.readUInt32LE(cTo), ct0 = cTo + 4 + 4 * (cn + 1);
  const cname = (i) => (i >= cn ? symbolName(i - cn) : cb.toString('latin1', ct0 + cb.readUInt32LE(cTo + 4 + 4 * i), ct0 + cb.readUInt32LE(cTo + 8 + 4 * i) - 1));
  const pname = (i) => buf.toString('latin1', t0 + dv.getUint32(to + 4 + 4 * i, true), t0 + dv.getUint32(to + 8 + 4 * i, true) - 1);
  const idx = new Map(); for (let i = 0; i < cn; i++) idx.set(cname(i), i);
  const want = [0, 1, 2, 3].map((i) => ({ kind: buf[bo + 40 * i], holder: dv.getUint16(bo + 40 * i + 16, true), nid: idx.get(pname(dv.getUint16(bo + 40 * i + 18, true))) }));
  let at = -1;
  for (let p = 0; p + 160 < cb.length && at < 0; p += 8) {
    let ok = true;
    for (let i = 0; i < 4 && ok; i++) { const q = p + 40 * i; ok = cb[q] === want[i].kind && cb.readUInt16LE(q + 16) === want[i].holder && cb.readUInt16LE(q + 18) === want[i].nid; }
    if (ok) at = p;
  }
  if (at < 0) throw new Error('builtin records not found');
  // records run while kind < 0x20, byte 1 <= 1 and holder/name are in range
  let nb = 0;
  for (;; nb++) { const p = at + 40 * nb, h = cb.readUInt16LE(p + 16); if (!(cb[p] < 0x20 && cb[p + 1] <= 1 && (h === 0xffff || h < 60000) && cb.readUInt16LE(p + 18) < cn + 4000)) break; }
  const rec = (i) => ({ holder: cb.readUInt16LE(at + 40 * i + 16), name: cb.readUInt16LE(at + 40 * i + 18) });
  const out = [];
  for (let i = 0; i < nb; i++) {
    const path = [];
    let id = i, guard = 0;
    while (guard++ < 12) { const r = rec(id); path.push(cname(r.name)); if (r.holder === 0xffff || r.holder === id || r.holder >= nb) break; id = r.holder; }
    out.push(path.reverse().filter((x, k, a) => !(k === 0 && a.length > 1 && x === 'globalThis')).join('.'));
  }
  return out;
}

if (process.argv[1] && process.argv[1].endsWith('builtintable.mjs')) {
  const a = process.argv.slice(2), from = a[0] === '--from' ? a.splice(0, 2)[1] : null;
  const [elf, map, outp] = a;
  const t = from ? readBuiltinTableLike(from, elf, map) : readBuiltinTable(elf, map);
  fs.writeFileSync(outp, JSON.stringify(t));
  console.log(t.length, 'builtins;', t.slice(0, 12).join(' | '), '...');
  for (const probe of ['console.log', 'Math.hypot', 'JSON.stringify', 'Map', 'Promise.resolve']) console.log(probe, t.indexOf(probe));
}
