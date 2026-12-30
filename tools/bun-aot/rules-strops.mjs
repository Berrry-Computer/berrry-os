// Leaf string operations and the frame-reloading array truncation thunk.
import { decode } from './arm64-decode.mjs';
import { slotName, slotOfThunk } from './bunops.mjs';

function isTruncation(R, target) {
  if (!Number.isInteger(target) || target < 0 || target + 8 > R.img.codeSize) return false;
  const move = decode(R.img.word(target), target);
  if (move.mnemonic !== 'mov' || move.ops[0].r !== 'x17' || move.ops[1].t !== 'imm') return false;
  const load = decode(R.img.word(target + 4), target + 4);
  const mem = load.ops[1];
  if (!/^ldu?r$/.test(load.mnemonic) || load.ops[0].r !== 'x10' || mem?.base?.r !== 'x29'
    || mem.index?.r !== 'x17' || mem.amt || load.writeback) return false;
  return slotName(R.desc, slotOfThunk(R.img, target + 8)) === 'TruncateNewArray';
}

export function stropsRule(R, name, { F, F0, val, set, fail, st, emitting, usedLocal, target, spSlot }) {
  // A preserving thunk that reloads an array from a far frame slot can be matched
  // as OwnPropertyKeys. Look past its indexed reload to the runtime-table slot.
  if (R.img.formatVersion === 5 && /^CallOperationPreservingRegisters.*->OwnPropertyKeys$/.test(name) && isTruncation(R, target)) {
    const array = val('x10');
    const length = F.x11;
    if (array === null || length?.k !== 'c') fail('stub:TruncateNewArray-args');
    else {
      if (emitting) st(`${array}.length = ${Number(BigInt.asUintN(32, length.v))};`);
      set('x10', 'v', array);
    }
    return true;
  }
  if (!/^TailCallOperation\.None->StringFindSeparators(8|16)$/.test(name)) return false;

  // AOTStringOperations takes flat characters, an unsigned length and separator,
  // a constant count with a high-bit flag, and a caller-owned uint32_t buffer.
  // Both native character widths use the raiser's string of UTF-16 code units.
  const chars = F.x0;
  const length = R.intExpr({ t: 'reg', k: 'w', i: 1 }, F, usedLocal, true);
  const separator = R.intExpr({ t: 'reg', k: 'w', i: 2 }, F, usedLocal, true);
  const encoded = F.x3?.k === 'c' ? Number(BigInt.asUintN(32, F.x3.v)) : null;
  const count = encoded & 0x7fffffff;
  const out = F.x4;
  if (chars?.k !== 'rt' || chars.t !== 'sch' || !length || !separator || encoded === null
    || count > 1024 || out?.k !== 'sp') {
    fail('stub:StringFindSeparators-args');
    return true;
  }

  if (emitting) {
    R.stropsUsed = true;
    const string = usedLocal(chars.alias || 'x0');
    st(`{ const $separators = $findSeparators(${string}, ${length.e}, ${separator.e}, ${encoded});`);
  }
  for (let i = 0; i < 2 * count; i++) {
    const slot = spSlot(out.off + 4 * i);
    F0['@' + slot] = { k: 'rt', t: 'w' };
    if (emitting) st(`${usedLocal(slot)} = $separators[${i + 1}];`);
  }
  set('x0', 'w', '$separators[0]');
  if (emitting) st('}');
  return true;
}

export const stropsPrelude = `
  const $findSeparators = (string, length, separator, encodedCount) => {
    const count = encodedCount & 0x7fffffff;
    const subject = string.slice(0, length >>> 0);
    const needle = (separator >>> 0) <= 0xffff ? String.fromCharCode(separator) : null;
    const bounds = new Array(1 + 2 * count).fill(-1);
    let start = 0;
    for (let piece = 0; piece < count; piece++) {
      const end = needle === null ? -1 : subject.indexOf(needle, start);
      bounds[1 + 2 * piece] = start;
      bounds[2 + 2 * piece] = end < 0 ? subject.length : end;
      if (end < 0) {
        bounds[0] = piece + 1;
        return bounds;
      }
      start = end + 1;
    }
    bounds[0] = count;
    if (encodedCount >>> 31) {
      bounds[0]++;
      if (needle !== null) {
        for (let end = subject.indexOf(needle, start); end >= 0; end = subject.indexOf(needle, end + 1)) bounds[0]++;
      }
    }
    return bounds;
  };
`;
