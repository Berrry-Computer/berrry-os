// rules-heap.mjs: raise rules for heap reads through objects of unknown shape, untyped tag tests,
// 64-bit NaN-box arithmetic and tail / indirect calls (section 7, round 5). raise.mjs calls
// `R.heap.<hook>(ctx)` at a few points; a hook returns a truthy value when it handled the
// instruction (the caller then skips its own fallback). Generic over Bun AOT images: everything
// here is keyed on descriptor fields (img.desc) and on instruction idioms, never on one program.
//
// Hooks:
//   mem(ctx)      a load / store raise.mjs did not model (before mem:heap-load / -store)
//   alu(ctx)      an integer ALU op, before the generic one (shape-word bias, NaN-box bits)
//   compare(ctx)  a cmp / cmn / tst whose operands raise.mjs could not type (before cmp:untyped)
//   refine(ctx)   a conditional branch: per-edge facts (shape ranges)
//   select(ctx)   a csel family op whose flags are not typed (before select:untyped-condition)

import { programTable } from './raise.mjs';
import { decode, format } from './arm64-decode.mjs';
import { captureCarrier } from './rules-layout.mjs';
const HEAP_OFF = (process.env.RAISE_HEAP_OFF || '').split(',');   // read once (off() runs per rule per instruction)

const M32 = 0xffffffffn, M64 = (1n << 64n) - 1n;
const f64 = (v) => { const b = new DataView(new ArrayBuffer(8)); b.setBigUint64(0, v & M64); return b.getFloat64(0); };
const numText = (x) => (Object.is(x, -0) ? '-0' : Number.isNaN(x) ? 'NaN' : x === Infinity ? 'Infinity' : x === -Infinity ? '-Infinity' : String(x));
const rk = (o) => {   // same register naming as raise.mjs
  if (!o || o.t !== 'reg') return null;
  if (o.k === 'sp' || o.k === 'wsp') return 'sp';
  if (o.k === 'xzr' || o.k === 'wzr') return 'zr';
  if ('bhsdqv'.includes(o.k)) return 'd' + o.i;
  return 'x' + o.i;
};
const isW = (o) => o && o.t === 'reg' && (o.k === 'w' || o.k === 'wzr' || o.k === 'wsp');
const immShift = (op) => (typeof op.shift === 'number' ? op.shift : op.shift === 'lsl' ? op.amt : 0);

export class HeapRules {
  constructor(R) {
    this.R = R; this.desc = R.desc;
    this.counts = {};
    this.usedOffs = new Set();
    this.extensionLayouts = new Map();
  }
  /** LayoutData has an ExtensionLayoutData prefix when bit 29 is set. Its fields keep
   *  offsets in the logical extension, separate from the fields in the object cell. */
  extensionLayout(shape) {
    if (typeof shape !== 'number' || shape <= 0) return null;
    if (this.extensionLayouts.has(shape)) return this.extensionLayouts.get(shape);
    const img = this.R.img, tables = this.desc.programTables;
    const layouts = programTable(img, tables?.layoutsIndex);
    const section = img.section('ProgramTables');
    let result = null;
    if (layouts && shape < layouts.n) {
      const offset = img.u32(layouts.at + 4 * shape), at = section.at + offset;
      if (offset >= 20 && offset + tables.layoutDataSize <= section.size) {
        const header = img.u32(at), count = img.u16(at + 16);
        if ((header & 0x20000000) && offset + tables.layoutDataSize + count * 12 <= section.size) {
          const ext = at - (header & 0x10000000 ? 20 : 16);
          const slot = img.u32(ext), size = img.u32(ext + 4), fields = new Map();
          for (let k = 0; k < count; k++) {
            const row = at + tables.layoutDataSize + 12 * k, flags = img.u16(row + 4), word = img.u32(row + 8);
            const off = word & 0xffffff;
            if (!(flags & 2) || off < 8 || off >= size) continue;
            const name = this.R.ident(img.u32(row) & 0xffffff);
            if (name !== null) fields.set(off, { name, flags, rep: word >>> 24 });
          }
          result = { slot: slot & 0xffffff, rep: slot >>> 24, fields };
        }
      }
    }
    this.extensionLayouts.set(shape, result);
    return result;
  }
  /** A packed extension read that converts a missing granule to undefined. Match
   *  through the select so the virtual extension can use that same value for a
   *  missing field, with only the selected granule represented in the bitmap. */
  extensionRead(ins, k, end, shape) {
    const vector = end === k + 5, load = vector ? k + 10 : k + 8;
    const first = ins[k], cage = ins[k + 1], branch = ins[end], next = ins[load + 6];
    if ((!vector && end !== k + 4) || !next || cage.mnemonic !== 'add' || rk(cage.ops[1]) !== 'x25' ||
        cage.ops[2].t !== 'imm' || immShift(cage.ops[2]) !== 12 || branch.mnemonic !== 'tbz') return null;
    const layout = this.extensionLayout(shape);
    if (layout?.rep !== 2 || layout.slot !== first.ops[1].disp) return null;
    const word = rk(first.ops[0]), address = rk(cage.ops[0]), object = rk(first.ops[1].base);
    if (word === address || object === word || object === address ||
        rk(branch.ops[0]) !== word || branch.sem.br.target !== ins[load + 2].addr) return null;
    const text = j => format(ins[j]).replace(/, /g, ',');
    if (text(k + 2) !== `add ${address},${address},${word},lsl #3` ||
        text(k + 3) !== `ldur ${word},[${address}]`) return null;
    let bit = Number(branch.ops[1].v);
    if (vector) {
      const shift = ins[k + 4], fp = rk(ins[k + 6].ops[0]), vectorReg = `v${fp?.slice(1)}.16b`;
      if (bit !== 63 || shift.mnemonic !== 'lsl' || rk(shift.ops[0]) !== word || rk(shift.ops[1]) !== word ||
          shift.ops[2].t !== 'imm' || !fp?.startsWith('d') ||
          text(k + 6) !== `fmov ${fp},${word}` || text(k + 7) !== `cnt ${vectorReg},${vectorReg}` ||
          text(k + 8) !== `addv b${fp.slice(1)},${vectorReg}` || text(k + 9) !== `fmov ${word},${fp}` ||
          text(load) !== `ldr ${address},[${address},${word},lsl #3]`) return null;
      bit -= Number(shift.ops[2].v);
    } else {
      const mask = (1 << bit) - 1;
      if (bit > 2 || text(k + 5) !== `and ${word},${word},#${mask}` ||
          text(k + 6) !== `sub ${word},${word},${word},lsr #1` ||
          text(k + 7) !== `add ${address},${address},${word},lsl #3` ||
          text(load) !== `ldur ${address},[${address},#8]`) return null;
    }
    const field = layout.fields.get((bit + 1) * 8);
    if (field?.rep !== 0 || field.flags & 0x4040) return null;
    const jump = ins[load + 1], select = ins[load + 5], missing = rk(select.ops[2]);
    if (jump.mnemonic !== 'b' || jump.sem.br.target !== ins[load + 3].addr ||
        text(load + 2) !== `mov ${address},#0` || text(load + 3) !== `mov ${missing},#0xa` ||
        text(load + 4) !== `tst ${address},${address}` ||
        select.mnemonic !== 'csel' || select.cc !== 'ne' || rk(select.ops[1]) !== address ||
        !next.sem.writes.includes(word) || next.sem.reads.includes(word)) return null;
    return { k: 'extensionSlot', address, word, object, field: field.name, bitmap: 1n << BigInt(bit),
      loadAt: ins[load].addr, countAt: vector ? ins[k + 6].addr : undefined };
  }
  /** a JS-value word at a fixed offset of an object whose shape is not known here: when some layout
   *  of the image has a value field at that offset, the read / write is `$heapGet(o, off)` /
   *  `$heapSet(o, off, v)`, resolved at run time through the object's own shape (objects the raised
   *  code lays out carry it, $shapes) and a per-offset table emitted with the prelude ($FLD). An
   *  object with no such field there stops with a fallback at run time instead of guessing */
  mem(c) {
    const { m, o, F, d, mem, br, base, isLoad, setRt, st, usedLocal, ins, k } = c;
    if (!['ldr', 'ldur', 'str', 'stur'].includes(m) || c.i.writeback || mem.index) return false;
    // a cell's whole 64-bit header word (structure id, indexing type, JSType, flags, cell state): only
    // compared with the instance's barrier threshold (see compare); any other use falls back there
    if (isLoad && !isW(o[0]) && !(mem.disp || 0) && !d.startsWith('d') && F[br] && F[br].k === 'rt' && (F[br].t === 'v' || F[br].t === '?') && !this.off('cell-header')) {
      F[d] = { k: 'hdr', of: br }; return this.hit('heap:cell-header');
    }
    // The use of the loaded word in a cell-base add proves the representation. The compiler can
    // first compare it with the largest sentinel for the slot and branch around the decode.
    const off = mem.disp || 0;
    if (isLoad && o[0].k === 'd' && off >= 16 && off % 8 === 0 &&
        base?.k === 'rt' && ['v', '?'].includes(base.t) && !base.coll && this.fieldsAt(off, 'd')) {
      this.usedOffs.add('d' + off);
      setRt(d, 'f', `$heapTyped(${usedLocal(br)}, "d${off}", "double")`);
      if (this.desc.programTables?.layoutReps?.doubleEmpty) F[d].optionalDouble = true;
      return this.hit('heap:double');
    }
    if (isLoad && isW(o[0]) && off >= 16 && off % 4 === 0 &&
        base?.k === 'rt' && ['v', '?'].includes(base.t) && !base.coll && !this.off('heap-compressed')) {
      const a = ins[k + 1], b = ins[k + 2], e = ins[k + 3];
      const limit = a?.mnemonic === 'cmp' && rk(a.ops[0]) === d && isW(a.ops[0]) && a.ops[1].t === 'imm' && !immShift(a.ops[1]) &&
        b?.mnemonic === 'b.ls' ? Number(a.ops[1].v) : null;
      const add = limit === null ? a : e;
      if ((limit === null || limit === 1 || limit === 10) && add?.mnemonic === 'add' && !isW(add.ops[0]) &&
          rk(add.ops[1]) === 'x25' && rk(add.ops[2]) === d && add.ops[2].amt === 3 &&
          (add.ops[2].ext === 'uxtw' || ['uxtw', 'lsl'].includes(add.ops[2].shift))) {
        if (limit === null && this.R.methodSlot(base.shape, off)?.at === 'scope') {
          this.R.methodScopeLoads = true;
          setRt(d, 'v', `$methodScope(${usedLocal(br)}, ${off})`);
          F[d].cptr = true;
          const key = base.shape + ':' + off;
          const fact = this.R.dep('F' + key, this.R.fieldFacts?.get(key));
          if (fact) F[d].shape = fact.shape;
          return this.hit('heap:method-scope');
        }
        if (base.shape === undefined && this.fieldsAt(off, 'c')) {
          this.usedOffs.add('c' + off);
          setRt(d, 'v', `$heapTyped(${usedLocal(br)}, "c${off}", "compressed")`);
          F[d].cptr = true;
          if (limit !== null) F[d].compressedLimit = limit;
          return this.hit('heap:compressed');
        }
      }
    }
    return this.fieldWords(isLoad, [d], [isW(o[0])], br, F, mem.disp || 0, setRt, st, usedLocal);
  }
  /** ldp / stp of two field words */
  memPair(c) {
    const { m, o, F, i, mem, setRt, st, usedLocal } = c;
    if (!['ldp', 'stp'].includes(m) || i.writeback || mem.index) return false;
    const base = rk(mem.base), bb = F[base];
    if (m === 'ldp' && F.$matchIndices && bb?.t === 'matchVector' && isW(o[0]) && isW(o[1]) && (mem.disp || 0) >= 0 && (mem.disp || 0) % 8 === 0) {
      const regs = [rk(o[0]), rk(o[1])], index = (mem.disp || 0) / 8;
      if (regs[0] === regs[1]) return false;
      // Read the vector before an overlapping destination overwrites its register.
      for (const j of regs[0] === base ? [1, 0] : [0, 1]) {
        setRt(regs[j], 'w', `(${usedLocal(base)}[${index}]?.[${j}] ?? -1)`);
      }
      return this.hit('heap:match-vector-pair');
    }
    // a butterfly's length and capacity words in one load (`ldp w2, w3, [bf, #-8]`, the inline push):
    // obj.length, and a capacity that is never reached (the host array grows itself)
    if (m === 'ldp' && bb && bb.k === 'rt' && bb.t === 'bf' && (mem.disp || 0) === -8 && isW(o[0]) && isW(o[1]) && !this.off('bf-length-pair')) {
      const r0 = rk(o[0]), r1 = rk(o[1]), obj = usedLocal(rk(mem.base));
      setRt(r0, 'w', `${obj}.length`);
      F[r1] = { k: 'c', v: 0x7fffffffn };
      return this.hit('heap:bf-length-pair');
    }
    // two elements read through a butterfly (`ldp x3, x4, [bf, #0x30]`, a captured array of known length read by
    // constant index): obj[6], obj[7] (2.1.339 f1894)
    if (m === 'ldp' && bb && bb.k === 'rt' && bb.t === 'bf' && !bb.str && (mem.disp || 0) >= 0 && (mem.disp || 0) % 8 === 0 && !isW(o[0]) && !isW(o[1]) && !this.off('bf-load-pair')) {
      const r0 = rk(o[0]), r1 = rk(o[1]), obj = usedLocal(rk(mem.base)), k0 = (mem.disp || 0) / 8;
      if (r0 === rk(mem.base) || r0 === r1) return false;
      setRt(r0, r0.startsWith('d') ? 'f' : 'v', `${obj}[${k0}]`); setRt(r1, r1.startsWith('d') ? 'f' : 'v', `${obj}[${k0 + 1}]`);
      return this.hit('heap:bf-load-pair');
    }
    // two elements stored through a butterfly (`stp x2, x3, [bf, #16]`, an array the caller fills): obj[2], obj[3]
    if (m === 'stp' && bb && bb.k === 'rt' && bb.t === 'bf' && !bb.str && (mem.disp || 0) >= 0 && (mem.disp || 0) % 8 === 0 && !isW(o[0]) && !isW(o[1]) && !this.off('bf-store-pair')) {
      const es = [rk(o[0]), rk(o[1])].map((r) => { const sf = F[r]; return r === 'zr' || r.startsWith('d') ? null : sf && sf.k === 'c' ? this.R.constAs(sf.v, 'v', r) : sf && sf.k === 'rt' ? usedLocal(r) : null; });
      if (es.includes(null)) return false;
      const obj = usedLocal(rk(mem.base)), k0 = (mem.disp || 0) / 8;
      st(`${obj}[${k0}] = ${es[0]}; ${obj}[${k0 + 1}] = ${es[1]};`);
      return this.hit('heap:bf-store-pair');
    }
    return this.fieldWords(m === 'ldp', [rk(o[0]), rk(o[1])], [isW(o[0]), isW(o[1])], rk(mem.base), F, mem.disp || 0, setRt, st, usedLocal);
  }
  fieldWords(isLoad, regs, ws, br, F, disp, setRt, st, usedLocal) {
    const base = F[br];
    if (this.off('heap-get') || !base || base.k !== 'rt' || (base.t !== 'v' && base.t !== '?') || base.coll) return false;
    const plan = [];
    for (let k = 0; k < regs.length; k++) {
      const off = disp + 8 * k, r = regs[k];
      if (ws[k] || r.startsWith('d') || off < 8 || off % 8) return false;
      let fw = this.fieldsAt(off);
      if (!fw) return false;
      // word 1 is an object's butterfly, but a scope cell's first slot ($s8; 2.1.339 f1600 stores a closure's
      // captured variables as a pair from there): read as the scope slot (scopes hold JS values there)
      if (off === 8) fw = { t: 'v' };
      let e = null;
      if (!isLoad) {
        const sf = F[r];
        if (r === 'zr') e = fw.t === 'v' ? null : '0';
        else if (sf && sf.k === 'c') e = fw.t === 'v' ? this.R.constAs(sf.v, 'v', r) : fw.t === 'fb' ? numText(f64(sf.v)) : String(Number(BigInt.asIntN(64, sf.v)));
        else if (sf && sf.k === 'rt' && (fw.t !== 'v' || sf.t === 'v' || sf.t === '?')) e = usedLocal(r);
        if (e === null) return false;
      }
      plan.push({ r, off, t: fw.t, e });
    }
    const obj = usedLocal(br);
    for (const p of plan) {
      this.usedOffs.add(p.off);
      if (isLoad) { setRt(p.r, p.t, `$heapGet(${obj}, ${p.off})`); F[p.r].field = true; } else st(`$heapSet(${obj}, ${p.off}, ${p.e});`);
    }
    return this.hit(isLoad ? 'heap:get' : 'heap:set');
  }
  /** {t, by: shape -> name} for every layout with a whole-word field at off (reps 0/1 a JS value 'v',
   *  9/10 double bits 'fb', 8 an int64 'i'; layouts with a narrow field there are skipped); t is '?'
   *  when they disagree. Null when no layout has one */
  fieldsAt(off, representation = '') {
    this.byOff ||= new Map();
    const key = representation ? representation + off : off;
    if (this.byOff.has(key)) return this.byOff.get(key);
    const T = this.desc.programTables || {}, lays = programTable(this.R.img, T.layoutsIndex);
    const tOf = representation === 'c' ? (rep) => rep === 2 || rep === 3 ? 'v' : null
      : representation === 'd' ? (rep) => rep === 9 || rep === 10 ? 'f' : null
      : (rep) => [0, 1].includes(rep) ? 'v' : [9, 10].includes(rep) ? 'fb' : rep === 8 ? 'i' : null;
    let by = {}, t, n = 0;
    for (let sh = 0; lays && sh < lays.n; sh++) {
      const fs = this.R.layoutFields(sh), f = fs && fs.get(off);
      if (!f) continue;
      const ft = tOf(f.rep);
      if (!ft || (representation && this.R.privateLayout(sh))) continue;
      t = t === undefined || t === ft ? ft : "?"; by[sh] = f.name; n++;   // layouts disagree: the word is untyped (the property holds the JS number either way)
    }
    const r = by && n ? { t, by } : null;
    this.byOff.set(key, r);
    return r;
  }
  /** the layouts with a boolean byte field (rep boolByte) at offset off: {by: {shape: name}} or null */
  boolFieldsAt(off) {
    if (this.off('heap-bool')) return null;
    this.byOffB ||= new Map();
    if (this.byOffB.has(off)) return this.byOffB.get(off);
    const T = this.desc.programTables || {}, lays = programTable(this.R.img, T.layoutsIndex), B = T.layoutReps?.boolByte;
    const by = {}; let n = 0;
    for (let sh = 0; lays && sh < lays.n; sh++) { const fs = this.R.layoutFields(sh), f = fs && fs.get(off); if (f && f.rep === B) { by[sh] = f.name; n++; } }
    const r = n ? { t: 'v', by } : null;
    this.byOffB.set(off, r);
    return r;
  }
  /** the run-time property reference of that boolean field: `obj[$heapName(obj, "b" + off)]` */
  boolRef(obj, off) {
    this.usedOffs.add('b' + off); this.hit('heap:bool');
    return `${obj}[$heapName(${obj}, "b${off}")]`;
  }
  /** a tail jump a few instructions into another function, past its argument moves (a method's entry
   *  `mov x2, x1; mov x1, x0; mov x0, x8` puts this and the arguments in place; the jump enters
   *  with them already there): {g, moves: [[src, dst]]}, the callee and the moves to undo so the
   *  callee can be called from its start. Null when the skipped instructions are not register moves */
  tailEntry(t) {
    this.tails ||= new Map();
    if (this.tails.has(t)) return this.tails.get(t);
    let r = null;
    const R = this.R;
    if (!this.off('tail-entry')) for (let k = 1; k <= 8 && !r; k++) {
      const g = R.startSet.get(t - 4 * k);
      if (g === undefined) continue;
      const moves = [];
      for (let j = 0; j < k; j++) {
        const i = decode(R.img.word(t - 4 * (k - j)), t - 4 * (k - j));
        // a closure's generic entry loading its captures (`ldur xR, [x10, #16 + 8c]`): the direct entry past
        // them takes the captures in those registers
        if ((i.mnemonic === 'ldur' || i.mnemonic === 'ldr') && i.ops[0].t === 'reg' && !isW(i.ops[0]) && i.ops[1].t === 'mem' && rk(i.ops[1].base) === 'x10' && !i.ops[1].index && (i.ops[1].disp || 0) >= 16 && i.ops[1].disp % 8 === 0) { moves.push(['cap', rk(i.ops[0]), (i.ops[1].disp - 16) / 8]); continue; }
        if (i.mnemonic !== 'mov' || i.ops[0].t !== 'reg' || i.ops[1].t !== 'reg' || isW(i.ops[0]) || isW(i.ops[1])) { moves.length = 0; break; }
        moves.push([rk(i.ops[1]), rk(i.ops[0])]);
      }
      if (moves.length !== k) break;
      // each source read before any move overwrites it, each destination written once
      const dsts = moves.map((m) => m[1]);
      if (new Set(dsts).size !== k || moves.some(([src], j) => dsts.slice(0, j).includes(src))) break;
      if (moves.some((m) => m[0] === 'cap') && (!moves.every((m) => m[0] === 'cap') || dsts.includes('x10'))) break;
      r = { g, moves };
    }
    // the same entry reached by a jump: the function's start is its argument moves then `b t` (a constructor
    // function's generic entry `mov x0, x8; b body`, the body further down past a shape test)
    if (!r && !this.off('tail-entry')) {
      const g = R.img.functionAt(t);
      if (g !== undefined && g >= 0 && R.img.starts()[g] !== t) {
        const s0 = R.img.starts()[g], moves = [];
        for (let a = s0; a < s0 + 4 * 9; a += 4) {
          const i = decode(R.img.word(a), a);
          if (i.mnemonic === 'b' && i.sem && i.sem.br && i.sem.br.target === t) { if (moves.length && R.startSet.get(s0) === g) r = { g, moves }; break; }
          if (i.mnemonic !== 'mov' || i.ops[0].t !== 'reg' || i.ops[1].t !== 'reg' || isW(i.ops[0]) || isW(i.ops[1])) break;
          moves.push([rk(i.ops[1]), rk(i.ops[0])]);
        }
        if (r) { const dsts = r.moves.map((m) => m[1]); if (new Set(dsts).size !== dsts.length || r.moves.some(([src], j) => dsts.slice(0, j).includes(src))) r = null; }
      }
    }
    this.tails.set(t, r);
    return r;
  }
  /** the register values a call from the callee's start needs: a source register takes the value
   *  its destination holds now (in reverse, so a chain x8 -> x0 -> x1 -> x2 unwinds) */
  tailCall(t, F, st, usedLocal) {
    const { moves } = this.tailEntry(t);
    if (moves[0][0] === 'cap') {   // the callee object the generic entry reads its captures from
      const caps = [];
      for (const [, dst, c] of moves) { const f = F[dst]; caps[c] = f && f.k === 'rt' ? usedLocal(dst) : f && f.k === 'c' ? this.R.constAs(f.v, 'v', dst) : 'undefined'; }
      st(`${usedLocal('x10')} = ${captureCarrier(Array.from(caps, (e) => e || 'undefined'))};`);
      F.x10 = { k: 'rt', t: 'v' };
      this.hit('tail:capture-entry');
      return;
    }
    const tmp = moves.map(([, dst]) => ({ dst, f: F[dst], e: F[dst] && F[dst].k === 'rt' ? usedLocal(dst) : null }));
    const lhs = [], rhs = [];
    moves.forEach(([src], j) => { F[src] = tmp[j].f; if (tmp[j].e !== null) { lhs.push(usedLocal(src)); rhs.push(tmp[j].e); } });
    if (lhs.length) st(`[${lhs.join(', ')}] = [${rhs.join(', ')}];`);   // all at once: the moves form a chain
    this.hit('tail:entry-moves');
  }
  /** prelude text for the helpers the emitted code uses */
  prelude() {
    if (!this.usedOffs.size) return '';
    const tab = {};
    for (const off of [...this.usedOffs].sort((a, b) => String(a).localeCompare(String(b)))) {
      tab[off] = typeof off === 'number' ? this.fieldsAt(off).by :
        off[0] === 'b' ? this.boolFieldsAt(+off.slice(1)).by : this.fieldsAt(+off.slice(1), off[0]).by;
    }
    // every field name of each candidate layout, to recognise an object the host made by its keys
    const lay = {};
    for (const [off, by] of Object.entries(tab)) if (!['c', 'd'].includes(off[0])) for (const sh of Object.keys(by)) if (!(sh in lay)) { const fs = this.R.layoutFields(+sh); lay[sh] = fs ? [...new Set([...fs.values()].map((f) => f.name))] : []; }
    return `  // a field word of an object whose shape the code did not know: the name by the object's own shape
  const $FLD = ${JSON.stringify(tab)};
  const $LAYN = ${JSON.stringify(lay)};
  // an object the host made (a builtin's result the compiler knew the layout of): the one candidate name it has
  const $heapName = (o, off) => { const s = $shapes.get(o); let n = s === undefined ? undefined : $FLD[off][s];
    if (s === undefined && o !== null && typeof o === "object") { let c = [...new Set(Object.values($FLD[off]))].filter((k) => k in o);
      // several: the name from the layouts the object's keys match best (most of its fields present, then the largest share)
      if (c.length > 1) { const sc = Object.entries($FLD[off]).filter(([, k]) => k in o).map(([sh, k]) => { const h = $LAYN[sh].filter((q) => q in o).length; return [k, h + h / ($LAYN[sh].length + 1)]; });
        const top = Math.max(...sc.map((x) => x[1])); c = [...new Set(sc.filter((x) => x[1] === top).map((x) => x[0]))]; }
      if (c.length === 1) n = c[0]; }
    if (n === undefined) $fb("heap word " + off + " of an object with no field there"); return n; };
  // a closure's captures are words 2.. of its cell (an inlined call of a known closure reads them: 2.1.339's lazy module holders)
  const $heapGet = (o, off) => (typeof o === "function" && o.$c !== undefined && off >= 16 ? o.$c[(off - 16) >> 3] : o[$heapName(o, off)]);
  const $heapTyped = (o, key, representation) => {
    const name = $FLD[key][$shapes.get(o)];
    if (name === undefined) $fb(representation + " heap word " + key.slice(1) + " of an object with no field there");
    return o[name];
  };
  // and the code that made one may store a capture the closure body left to it (2.1.339 f1826: a four-register
  // NewSlimClosure, then a store to word 6, its fifth capture)
  const $heapSet = (o, off, v) => { if (typeof o === "function" && o.$n !== undefined && off >= 16) (o.$c ||= [])[(off - 16) >> 3] = v; else o[$heapName(o, off)] = v; };
`;
  }
  /** pass-through argument registers of value-operator stubs (a function whose body is just
   *  `bl BinaryOperation.Add; ret` reads its own x0 / x1 there): calling convention, not the rule */
  stubReads(name) {
    if (this.off('stub-reads')) return [];
    if (/^BinaryOperation\./.test(name)) return ['x0', 'x1'];
    if (/^BinaryWithDouble\./.test(name)) return ['x0', 'd0'];
    if (/^(UnaryOperation|ToNumber|ToString|ToBoolean|ValueIsTruthy|TypeOf)/.test(name)) return ['x0'];
    return [];
  }
  /** after raise.mjs's meet: a shape word stays one when both paths load it from the same register
   *  (its object's fact is the merged one, so a later shape test still refines it) */
  meet(A, B, R, keys = Object.keys(R)) {
    for (const k of keys) {
      const a = A[k], b = B[k], r = R[k];
      if (!a || !b || r.k !== 'rt' || r.shapeOf || !a.shapeOf || a.shapeOf !== b.shapeOf || a.shapeOf === k || (a.bias || 0n) !== (b.bias || 0n)) continue;
      const o = R[a.shapeOf];
      if (!o || o.k !== 'rt') continue;
      r.shapeOf = a.shapeOf; r.ofFact = o; if (a.bias) r.bias = a.bias;
    }
  }
  /** a block whose first instruction reads the flags a predecessor set (cset after fcmp; b.vs) */
  readsFlagsFirst(i) { return !this.off('flags-first') && ['csel', 'csinc', 'csinv', 'csneg', 'cset', 'csetm', 'cinc', 'cinv', 'cneg', 'fcsel'].includes(i.mnemonic); }
  /** unsigned order tests of a JS value against a small immediate (`cmp x0, #0xa; b.ls`: x0 is one of the
   *  non-number immediates null / false / true / undefined, i.e. not a cell and not a number) */
  orderedFlags(c) {
    const { m, o, F, usedLocal } = c;
    if (m !== 'cmp' || isW(o[0]) || o[1].t !== 'imm' || this.off('imm-order')) return null;
    const fa = F[rk(o[0])];
    const k = Number(BigInt(o[1].v) << BigInt(immShift(o[1])));
    // an untyped word may be a raw count; against the undefined tag (`cmp x, #0xa; b.ls`, the compiler's
    // "an immediate, not a cell or a number") it is read as the JS value it is in a callee's arguments
    if (!fa || fa.k !== 'rt' || !(fa.t === 'v' || (fa.t === '?' && k === 10 && !this.off('imm-order-untyped')))) return null;
    if (k > 16) return null;
    const v = usedLocal(rk(o[0])), IMM = [[2, 'null'], [6, 'false'], [7, 'true'], [10, 'undefined']];
    const any = (pred) => { const l = IMM.filter(([n]) => pred(n)).map(([, j]) => `${v} === ${j}`); return l.length ? `(${l.join(' || ')})` : 'false'; };
    this.hit('tag:imm-order');
    return { ls: any((n) => n <= k), lo: any((n) => n < k), hi: `!${any((n) => n <= k)}`, hs: `!${any((n) => n < k)}` };
  }

  /** before raise.mjs's compare: an untyped word (a direct callee's argument holds a JS value) against
   *  the null / false / true tag is the JS value test or a raw compare: both readings are accepted
   *  (a JS number equal to the tag word itself is the case this gets wrong) */
  preCompare(c) {
    const { m, o, F, usedLocal } = c;
    // a word tested against the number tag / not-cell mask is a JS value from here on (the compiler
    // only tag-tests JS values): later tag compares on it read it as one
    if ((m === 'tst' || m === 'cmp') && !isW(o[0]) && !this.off('promote')) {
      const ra = rk(o[0]), fa = F[ra], regs = this.desc.registers, NT = BigInt(this.desc.jsvalue.numberTag) & M64;
      const tagOp = o[1].t === 'reg' ? [regs.numberTag, regs.notCellMask].includes(rk(o[1])) : m === 'tst' && (BigInt(o[1].v) & M64) === NT;
      if (fa && fa.k === 'rt' && fa.t === '?' && tagOp) { F[ra] = { ...fa, t: 'v' }; this.hit('tag:promote'); }
    }
    if (m === 'cmp' && isW(o[0]) && o[1].t === 'imm' && !immShift(o[1])) {
      const reg = rk(o[0]), fact = F[reg], word = Number(o[1].v);
      if (word === fact?.compressedLimit || (word === 1 && fact?.deferredMethod && fact.cptr)) {
        const cell = `$isCell(${usedLocal(reg)})`;
        return { kind: 'bool', cc: { hi: cell, ls: '!' + cell } };
      }
    }
    if (m !== 'cmp' || isW(o[0]) || o[1].t !== 'imm' || this.off('tag-imm')) return null;
    const fa = F[rk(o[0])];
    if (!fa || fa.k !== 'rt' || fa.t !== '?') return null;
    const k = Number(BigInt(o[1].v) << BigInt(immShift(o[1])));
    const j = { 2: 'null', 6: 'false', 7: 'true' }[k];
    if (!j) return null;
    // both readings, as raise.mjs does for undefined: the JS value, or the raw word (a count) k
    const v = usedLocal(rk(o[0]));
    this.hit('tag:imm-eq');
    return { kind: 'bool', eqTrue: `(${v} === ${j} || ${v} === ${k})` };
  }

  /** arithmetic stubs on boxed values with no rule in raise.mjs (NaN-box math done by the runtime):
   *  BinaryWithDouble.<Op>[WithNumberOn<Side>] (x0 a JS value, d0 a double -> d0),
   *  UnaryOperation.<Op> (x0 -> x0) */
  stub(c) {
    const { name, F, val, set, usedLocal } = c;
    if (this.off('arith-stubs')) return false;
    let m;
    if ((m = /^BinaryWithDouble\.(Add|Sub|Mul|Div|Mod)(WithNumberOn(Left|Right))?(?:\.\w+)*$/.exec(name))) {
      const a = val('x0'), fd = F.d0, d = fd && fd.k === 'rt' ? usedLocal('d0') : fd && fd.k === 'c' ? numText(f64(fd.v)) : null;
      if (a === null || d === null) return false;
      const op = { Add: '+', Sub: '-', Mul: '*', Div: '/', Mod: '%' }[m[1]];
      if (op === '+') return false;   // + on a non-number may concatenate: not a double result
      const e = m[3] === 'Left' ? `${d} ${op} ${a}` : `${a} ${op} ${d}`;
      set('d0', 'f', e);
      return this.hit('math:binary-with-double');
    }
    if ((m = /^UnaryOperation\.(Negate|BitNot|Increment|Decrement|ToNumber|Plus)(?:\.\w+)*$/.exec(name))) {
      const a = val('x0');
      if (a === null) return false;
      const e = { Negate: `-${a}`, BitNot: `~${a}`, Increment: `${a} + 1`, Decrement: `${a} - 1`, ToNumber: `+${a}`, Plus: `+${a}` }[m[1]];
      set('x0', 'v', e);
      return this.hit('math:unary');
    }
    return false;
  }

  /** an indexed butterfly element with a 32-bit index (`ldr x10, [bf, w1, uxtw #3]`): obj[i] */
  memIndexed(c) {
    const { m, o, F, d, mem, base, setRt, st, usedLocal, R } = c;
    // an element of a typed array's vector (the local holds the typed array, type 'tav'): obj[i], the index scaled by the element size
    if (base && base.k === 'rt' && base.t === 'tav' && !mem.disp && /^ldr(s?b|s?h|sw)?$/.test(m) && !this.off('ta-index')) {
      const ie = R.intExpr({ ...mem.index, shift: undefined, amt: undefined }, F, usedLocal, false);
      if (!ie) return false;
      setRt(d, d.startsWith('d') || d.startsWith('s') ? 'f' : 'w', `${usedLocal(rk(mem.base))}[${ie.e}]`);
      return this.hit('heap:ta-index');
    }
    if (!base || base.k !== 'rt' || base.t !== 'bf' || mem.disp || mem.amt !== 3 || !['uxtw', 'sxtw'].includes(mem.ext) || this.off('bf-index32')) return false;
    const ie = R.intExpr({ ...mem.index, ext: mem.ext, shift: undefined, amt: undefined }, F, usedLocal, false);
    if (!ie) return false;
    const obj = usedLocal(rk(mem.base));
    if (m === 'ldr') { setRt(d, d.startsWith('d') ? 'f' : 'v', `${obj}[${ie.e}]`); return this.hit('heap:bf-index32'); }
    if (m === 'str') {
      const sf = F[d], e = sf && sf.k === 'c' ? R.constAs(sf.v, d.startsWith('d') ? 'f' : 'v', d) : sf && sf.k === 'rt' ? usedLocal(d) : null;
      if (e !== null) { st(`${obj}[${ie.e}] = ${e};`); return this.hit('heap:bf-index32'); }
    }
    return false;
  }

  /** compares raise.mjs could not type (cmp:untyped otherwise) */
  compare(c) {
    const { m, o, F, usedLocal, R } = c;
    // a W compare of JS values: their int32 payloads (the code proved them int32 before)
    if ((m === 'cmp' || m === 'cmn') && isW(o[0]) && !this.off('w-payload')) {
      const fa = F[rk(o[0])];
      if (fa && fa.k === 'rt' && fa.t === 'v') {
        const A = R.intExpr(o[0], F, usedLocal, true), B = R.intExpr(o[1], F, usedLocal, true);
        if (A && B) { this.hit('tag:w-payload'); return m === 'cmn' ? { kind: 'i', a: A, b: { e: `-(${B.e})`, c: B.c !== undefined ? (-B.c) & M32 : undefined }, w: true } : { kind: 'i', a: A, b: B, w: true }; }
      }
    }
    const ra = rk(o[0]), fa = F[ra];
    if (m === 'tst' && fa && fa.k === 'either' && o[1].t === 'reg' && rk(o[1]) === this.desc.registers.notCellMask) {
      this.hit('tag:both-cells');
      return { kind: 'bool', ne: `!($isCell(${usedLocal(fa.a)}) && $isCell(${usedLocal(fa.b)}))` };
    }
    // write-barrier check: a cell's header word against the instance's threshold (`cmp hdr, thr; b.lo slow`).
    // Raised code has no collector: no cell ever needs the barrier, the header word is always above
    const fb1 = o[1].t === 'reg' ? F[rk(o[1])] : null, thr = (x) => x && x.k === 'ifld' && x.name === 'barrierThreshold';
    if (m === 'cmp' && !isW(o[0]) && fa && fb1 && ((fa.k === 'hdr' && thr(fb1)) || (thr(fa) && fb1.k === 'hdr')) && !this.off('barrier')) {
      this.hit('tag:barrier');
      return fa.k === 'hdr' ? { kind: 'i', a: { c: 1n, e: '1' }, b: { c: 0n, e: '0' }, w: false } : { kind: 'i', a: { c: 0n, e: '0' }, b: { c: 1n, e: '1' }, w: false };
    }
    const cst = (op) => (op.t === 'imm' ? (BigInt(op.v) << BigInt(immShift(op))) & (isW(o[0]) ? M32 : M64) : F[rk(op)] && F[rk(op)].k === 'c' ? F[rk(op)].v : rk(op) === 'zr' ? 0n : null);
    // raw double bits (fmov x, d) against a constant: the double is that exact value (-0 included)
    if (m === 'cmp' && !isW(o[0]) && fa && fa.k === 'rt' && fa.t === 'fb' && !this.off('double-bits')) {
      const k = cst(o[1]);
      if (k !== null) {
        const x = f64(k), v = usedLocal(ra);
        this.hit('tag:double-bits');
        return { kind: 'bool', eqTrue: Number.isNaN(x) ? `Number.isNaN(${v})` : `Object.is(${v}, ${numText(x)})` };
      }
    }
    return null;
  }
  off(rule) { return HEAP_OFF.includes(rule); }
  hit(rule) { this.counts[rule] = (this.counts[rule] || 0) + 1; return true; }

  // ---------------------------------------------------------------- shape words
  /** number of shapes (layouts) in the image */
  get nShapes() {
    if (this._n === undefined) {
      const pt = this.desc.programTables, lays = pt ? programTable(this.R.img, pt.layoutsIndex) : null;
      this._n = lays ? lays.n : 0;
    }
    return this._n;
  }

  /** add / sub of an immediate to a shape word keeps it a shape word with a bias */
  alu(c) {
    const { m, o, F, d } = c;
    if (m === 'add' && d === rk(o[1]) && F[d]?.k === 'extensionSlot' &&
        rk(o[2]) === F[d].word && o[2].amt === 3 && F[F[d].word]?.v === 0n) return true;
    // `orr x0, x0, #6` on a 0/1 word: boxing a boolean (false = 6, true = 7); !! reads the word the
    // same whether the raised local holds 0/1 or already a JS boolean
    if (m === 'orr' && !isW(o[0]) && o[2] && o[2].t === 'imm' && BigInt(o[2].v) === 6n && !this.off('box-bool')) {
      const a = F[rk(o[1])];
      if (a && a.k === 'rt' && ['w', 'i', '?'].includes(a.t)) {
        c.setRt(d, 'v', `!!${c.usedLocal(rk(o[1]))}`); F[d].bool = true;
        return this.hit('nanbox:box-bool');
      }
    }
    // and of two untyped words, then `cmp x, numberTag`: both are int32 (the 'both' test of raise.mjs,
    // which only took typed values; a direct callee's arguments are untyped words that hold JS values)
    if (m === 'and' && !isW(o[0]) && o[2] && o[2].t === 'reg' && !o[2].shift && !this.off('both-untyped')) {
      const a = F[rk(o[1])], b = F[rk(o[2])];
      if ([a, b].every((x) => x && x.k === 'rt' && (x.t === 'v' || x.t === '?'))) { F[d] = { k: 'both', a: rk(o[1]), b: rk(o[2]) }; return this.hit('tag:both-int32'); }
    }
    // orr of two JS values, then `tst x, notCellMask`: both are cells (no tag bit set in either)
    if (m === 'orr' && !isW(o[0]) && o[2] && o[2].t === 'reg' && !o[2].shift && !this.off('either-cell')) {
      const a = F[rk(o[1])], b = F[rk(o[2])];
      if ([a, b].every((x) => x && x.k === 'rt' && (x.t === 'v' || x.t === '?'))) { F[d] = { k: 'either', a: rk(o[1]), b: rk(o[2]) }; return this.hit('tag:both-cells'); }
    }
    // value - tag of an untyped word (`sub x1, x0, #6; cmp x1, #1; b.ls`: a boolean test), as raise.mjs
    // does for typed values
    if (m === 'sub' && !isW(o[0]) && o[2] && o[2].t === 'imm' && !o[2].shift && [2, 6, 10].includes(Number(o[2].v)) && !this.off('tag-sub')) {
      const a = F[rk(o[1])];
      if (a && a.k === 'rt' && a.t === '?') { F[d] = { k: 'jm', of: rk(o[1]), c: Number(o[2].v) }; return this.hit('tag:sub'); }
    }
    if ((m === 'add' || m === 'sub') && isW(o[0]) && o[2] && o[2].t === 'imm') {
      const s = F[rk(o[1])];
      if (s && s.shapeOf && !this.off('shape-bias')) {
        const k = BigInt(o[2].v) << BigInt(immShift(o[2]));
        const bias = ((s.bias || 0n) + (m === 'add' ? k : -k)) & M32;
        c.setRt(d, 'w', `($shape(${c.usedLocal(s.shapeOf)}) + ${Number(BigInt.asIntN(32, bias))}) | 0`);
        Object.assign(F[d], { shapeOf: s.shapeOf, ofFact: s.ofFact, bias });
        return this.hit('shape-bias');
      }
    }
    return false;
  }

  /** a compare of a (biased) shape word with a constant: flags for refine() */
  shapeCompare(m, o, F) {
    if (m !== 'cmp' && m !== 'cmn') return null;
    const fa = F[rk(o[0])];
    if (!fa || !fa.shapeOf || !isW(o[0])) return null;
    let c;
    if (o[1].t === 'imm') c = BigInt(o[1].v) << BigInt(immShift(o[1]));
    else { const fb = F[rk(o[1])]; if (!fb || fb.k !== 'c') return null; c = fb.v; }
    if (m === 'cmn') c = -c;
    return { of: fa.shapeOf, ofFact: fa.ofFact, bias: fa.bias || 0n, c: c & M32 };
  }

  /** shapes s (word = -s mod 2^32) for which `(word + bias) cc c` holds, when that set is small */
  shapeSet(st, cc) {
    const N = this.nShapes;
    if (!N) return null;
    const S = 0x80000000n, MAX = 4096n;
    // the condition as an interval of t, with v = (t + off) mod 2^32 (off = 2^31 for signed orders)
    let lo, hi, off = 0n, c = st.c;
    const sgn = ['lt', 'ge', 'gt', 'le'].includes(cc);
    if (sgn) { off = S; c = (c + S) & M32; }
    switch (cc) {
      case 'eq': lo = c; hi = c; break;
      case 'lo': case 'lt': lo = 0n; hi = c - 1n; break;
      case 'ls': case 'le': lo = 0n; hi = c; break;
      case 'hs': case 'ge': lo = c; hi = M32; break;
      case 'hi': case 'gt': lo = c + 1n; hi = M32; break;
      default: return null;
    }
    if (hi < lo || hi - lo >= MAX) return null;
    const out = [];
    for (let t = lo; t <= hi; t++) {
      const v = (t + S + off + S) & M32;       // (t + off) mod 2^32
      const s = Number((st.bias - v) & M32);   // word = v - bias = -s
      if (s >= 1 && s < N) out.push(s);
    }
    return out;
  }
  static invert(cc) { return { eq: 'ne', ne: 'eq', lo: 'hs', hs: 'lo', hi: 'ls', ls: 'hi', lt: 'ge', ge: 'lt', gt: 'le', le: 'gt' }[cc]; }

  /** per-edge facts after a conditional branch on a shape compare */
  refine(c) {
    const { last, flags, F } = c;
    const st = flags && flags.shapeRange;
    if (this.off('shape-range')) return null;
    if (!st || F[st.of] !== st.ofFact || !last.cc) return null;
    const one = (cc) => { const s = this.shapeSet(st, cc); return s && s.length ? { ...F, [st.of]: { ...F[st.of], shape: s.length === 1 ? s[0] : s } } : null; };
    const taken = one(last.cc), fall = one(HeapRules.invert(last.cc));
    if (!taken && !fall) return null;
    this.hit('shape-range');
    return { taken: taken || undefined, fall: fall || undefined };
  }
}
