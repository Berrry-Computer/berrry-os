// Tests of native representations whose raised registers already hold JS values.
import { canon } from './arm64-decode.mjs';

const reg = (op) => op?.t === 'reg' ? canon(op) : null;
const isUndefined = (R, word) => typeof word === 'bigint' && R.desc.jsvalue.constants[`0x${word.toString(16)}`] === 'undefined';

export const typedArrayPrelude = `  const $typedArrayKind = Function.prototype.call.bind(
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get);
  const $includesKind = Function.prototype.call.bind(Array.prototype.includes);
`;

// The type byte minus a base, compared unsigned with the size of a JSType range.
// Only ranges covered entirely by the descriptor are known. The intrinsic getter
// reads the typed-array brand across realms and ignores an own Symbol.toStringTag.
export function typedArrayRange(flags, cc, types) {
  if (flags.kind !== 'jt' || flags.sub === undefined || (cc !== 'lo' && cc !== 'hs') || !types.typedArrays) return null;
  const [first, names] = types.typedArrays, start = flags.sub - first, end = start + flags.c;
  if (start < 0 || end > names.length || end <= start) return null;
  const test = `$includesKind(${JSON.stringify(names.slice(start, end))}, $typedArrayKind(${flags.v}))`;
  return cc === 'lo' ? test : '!' + test;
}

function emptySelect(test, select) {
  const source = reg(test?.ops[0]);
  if (test?.mnemonic !== 'tst' || test.ops[1].r !== test.ops[0].r || test.ops[1].shift ||
      select?.mnemonic !== 'csel' || select.cc !== 'ne' || select.ops[0].k !== 'x' ||
      select.ops[1].k !== 'x' || reg(select.ops[1]) !== source) return null;
  return source;
}

// A compressed slot may substitute ValueUndefined for zero before a cell-base
// add. The surrounding instructions identify the slot when its layout is unknown.
export function compressedEmptyLoad(R, { i, F, d, mem, br, base, setRt, usedLocal, ins, k, end }) {
  const off = mem.disp || 0;
  if (i.ops[0].k !== 'w' || !['ldr', 'ldur'].includes(i.mnemonic) || i.writeback || mem.index ||
      off < 16 || off % 4 || base?.k !== 'rt' || !['v', '?'].includes(base.t) ||
      base.shape !== undefined || base.coll || k + 4 > end || R.heap.off('heap-compressed')) return false;
  const [tag, test, select, add] = ins.slice(k + 1, k + 5);
  if (emptySelect(test, select) !== d || test.ops[0].k !== 'w' ||
      tag.mnemonic !== 'mov' || reg(tag.ops[0]) === d || reg(tag.ops[0]) !== reg(select.ops[2]) ||
      tag.ops[1].t !== 'imm' || tag.ops[1].shift || !isUndefined(R, tag.ops[1].v) ||
      add.mnemonic !== 'add' || add.ops[0].k !== 'x' || reg(add.ops[1]) !== 'x25' ||
      add.ops[2].k !== 'w' || reg(add.ops[2]) !== reg(select.ops[0]) ||
      add.ops[2].ext !== 'uxtw' || add.ops[2].amt !== 3 || !R.heap.fieldsAt(off, 'c')) return false;
  const key = 'c' + off;
  R.heap.usedOffs.add(key);
  setRt(d, 'v', `$heapTyped(${usedLocal(br)}, "${key}", "compressed")`);
  F[d].cptr = true;
  F[d].compressedLimit = Number(tag.ops[1].v);
  return true;
}

// The heap read has already decoded empty as undefined. Both arms of this
// select therefore give the decoded field. Its native flags are left unknown.
export function selectEmptyCompressed(R, i, select, F, setRt, usedLocal) {
  const source = emptySelect(i, select);
  if (!source || i.ops[0].k !== 'w') return false;
  const value = F[source], missing = F[reg(select.ops[2])];
  if (value?.k !== 'rt' || !value.cptr || value.deferredMethod ||
      missing?.k !== 'c' || !isUndefined(R, missing.v)) return false;
  const dest = reg(select.ops[0]);
  setRt(dest, 'v', usedLocal(source));
  F[dest].cptr = true;
  F[dest].compressedLimit = Number(missing.v);
  return true;
}
