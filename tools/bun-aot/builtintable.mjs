// Bun's builtin table (BuiltinID -> dotted name such as "console.log"), read
// from a Bun runtime built with symbols (the public `bun-*-profile` release
// asset ships its linker map). The table is compiled into the runtime
// (JSC::AOT::builtinTableBuiltins / builtinTableTextNames); an AOT image names builtin cells by BuiltinID.
//
//   node builtintable.mjs BUN_PROFILE_ELF LINKER_MAP OUT.json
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
    if (name >= nNames) return `#${name}`;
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

if (process.argv[1] && process.argv[1].endsWith('builtintable.mjs')) {
  const [elf, map, outp] = process.argv.slice(2);
  const t = readBuiltinTable(elf, map);
  fs.writeFileSync(outp, JSON.stringify(t));
  console.log(t.length, 'builtins;', t.slice(0, 12).join(' | '), '...');
  for (const probe of ['console.log', 'Math.hypot', 'JSON.stringify', 'Map', 'Promise.resolve']) console.log(probe, t.indexOf(probe));
}
