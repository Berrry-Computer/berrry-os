// FieldData flags and inline table accesses from oven-sh/WebKit's AOT layouts.
import { programTable } from './raise.mjs';
import { decode } from './arm64-decode.mjs';

const undefinedWord = 0xan; // JSValue::ValueUndefined

export function privateLayoutSlots(R, shape) {
  R.privSlotCache ||= new Map();
  if (R.privSlotCache.has(shape)) return R.privSlotCache.get(shape);
  const { img } = R;
  const tables = R.desc.programTables;
  const layouts = programTable(img, tables.layoutsIndex);
  const section = img.section('ProgramTables');
  const at = section.at + img.u32(layouts.at + 4 * shape);
  const count = img.u16(at + 16);
  const slots = new Map();
  for (let index = 0; index < count; index++) {
    const row = at + tables.layoutDataSize + 12 * index;
    // AOTLayoutData.h: FieldData::isPrivate() tests fieldIsPrivate in flags.
    // Keep the FieldData index because the generic private-field stubs use it.
    if (!(img.u16(row + 4) & (1 << 6))) continue;
    const slot = img.u32(row + 8);
    slots.set(slot & 0xffffff, { k: index, rep: slot >>> 24 });
  }
  R.privSlotCache.set(shape, slots);
  return slots;
}

export function instanceTablePair(R, m, o, i, mem, base, setRt) {
  if (m !== 'ldp' || i.writeback || mem.index || base?.k !== 'ifld' ||
      o[0].k !== 'x' || o[1].k !== 'x' || o[0].i === o[1].i) return false;
  const first = R.instanceTableLoad(base.name, mem.disp || 0);
  const second = R.instanceTableLoad(base.name, (mem.disp || 0) + 8);
  if (first === null || second === null) return false;
  setRt('x' + o[0].i, 'v', first);
  setRt('x' + o[1].i, 'v', second);
  return R.heap.hit('heap:instance-table-pair');
}

// A direct entry follows a wrapper that accepts only a small range of layout
// words or undefined. Preserve the whole set until the body checks the tag.
export function guardedEntryLayouts(R, f) {
  const start = R.starts[f - 1];
  const body = R.starts[f];
  const shapeWord = R.desc.jsvalue.shapeWordOffset;
  if (start === undefined || body - start < 9 * 4 || shapeWord === undefined) return undefined;
  const at = n => decode(R.img.word(start + 4 * n), start + 4 * n);
  const tag = at(0);
  if (tag.mnemonic !== 'tst' || tag.ops[0].k !== 'x' || tag.ops[0].i !== 0 ||
      tag.ops[1].k !== 'x' || `x${tag.ops[1].i}` !== R.desc.registers.notCellMask) return undefined;
  const [nonCell, load, bias, limit, reject, jump, missing, acceptMissing] =
    Array.from({ length: 8 }, (_, j) => at(j + 1));
  const reg = load.ops[0]?.i;
  if (nonCell.mnemonic !== 'b.ne' || nonCell.sem.br.target !== missing.addr ||
      !['ldur', 'ldr'].includes(load.mnemonic) || load.ops[0].k !== 'w' || reg === 0 ||
      load.ops[1]?.base?.k !== 'x' || load.ops[1].base.i !== 0 ||
      load.ops[1].disp !== shapeWord || load.ops[1].index || load.writeback ||
      bias.mnemonic !== 'add' || bias.ops[0].k !== 'w' || bias.ops[0].i !== reg ||
      bias.ops[1].i !== reg || bias.ops[2].t !== 'imm' || bias.ops[2].shift ||
      limit.mnemonic !== 'cmp' || limit.ops[0].k !== 'w' || limit.ops[0].i !== reg ||
      limit.ops[1].t !== 'imm' || limit.ops[1].shift ||
      reject.mnemonic !== 'b.hs' || reject.sem.br.target !== acceptMissing.addr + 4 ||
      jump.mnemonic !== 'b' || jump.sem.br.target !== body ||
      missing.mnemonic !== 'cmp' || missing.ops[0].k !== 'x' || missing.ops[0].i !== 0 ||
      missing.ops[1].t !== 'imm' || missing.ops[1].shift ||
      missing.ops[1].v !== undefinedWord ||
      acceptMissing.mnemonic !== 'b.eq' || acceptMissing.sem.br.target !== jump.addr) return undefined;
  const fault = decode(R.img.word(body - 8), body - 8);
  if (fault.mnemonic !== 'bl' || !/^ThrowAtSite\./.test(R.stubName(fault.sem.br.target) || '') ||
      decode(R.img.word(body - 4), body - 4).mnemonic !== 'udf') return undefined;
  const highest = Number(bias.ops[2].v);
  const count = Number(limit.ops[1].v);
  if (count < 2 || count > 8 || highest < count) return undefined;
  const shapes = Array.from({ length: count }, (_, j) => highest - j);
  if (!shapes.every(shape => R.plainLayoutKeys(shape))) return undefined;
  return shapes;
}

// A W-register pair can fuse the layout guard's word with a field load.
export function shapeWordPair(R, m, o, i, mem, br, F, setRt, st, usedLocal) {
  const base = F[br];
  if (m !== 'ldp' || i.writeback || mem.index || mem.disp !== R.desc.jsvalue.shapeWordOffset ||
      o[0].k !== 'w' || o[1].k !== 'w' || o[0].i === o[1].i || base?.shape == null) return false;
  const shapeReg = 'x' + o[0].i, fieldReg = 'x' + o[1].i;
  if (br === shapeReg || br === fieldReg ||
      !R.fieldAccess(true, [fieldReg], [true], br, F, mem.disp + 4, 4, setRt, st, usedLocal, false)) return false;
  if (typeof base.shape === 'number') {
    F[shapeReg] = { k: 'c', v: BigInt.asUintN(32, -BigInt(base.shape)) };
  } else {
    setRt(shapeReg, 'w', `$shape(${usedLocal(br)})`);
    Object.assign(F[shapeReg], { shapeOf: br, ofFact: base });
  }
  return R.heap.hit('heap:shape-word-pair');
}

export function mergeCompressed(a, b) {
  if (a?.cptr && b?.cptr) {
    const limit = a.compressedLimit ?? b.compressedLimit;
    return { cptr: true, compressedLimit: (a.compressedLimit ?? limit) === (b.compressedLimit ?? limit) ? limit : undefined };
  }
  if (b?.cptr) [a, b] = [b, a];
  if (a?.cptr && b?.k === 'c' && b.v === undefinedWord) {
    return { t: 'v', cptr: true, compressedLimit: Number(undefinedWord) };
  }
  return null;
}

// Direct entries skip the capture loads in the closure prologue. The adapter
// supplies those captures to the normal entry using the same callable carrier
// the heap helpers recognize for closures.
export function captureCarrier(captures) {
  return `Object.assign(() => $fb("call of a capture carrier"), { $c: [${captures.join(', ')}] })`;
}
