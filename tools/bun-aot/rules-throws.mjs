import { decode } from './arm64-decode.mjs';

// A constructor's home object comes from the preserving thunk's register
// move. In a super call this can differ from the new.target carried in x0.
export function preservedSuperBase(raiser, name, target, value) {
  if (!/^CallOperationPreservingRegisters(?:\.\w+)?(?:->GetSuperBase)?$/.test(name)) return undefined;
  const home = raiser.superBaseThunk(target);
  if (home === null) return undefined;
  return value(home);
}

// The generic by-name dispatch exposes the arity even when the fast path
// checks int32 arguments with comparisons that a cell-test scan misses.
export function guardedMethodArity(raiser, target, inferred, callArgc) {
  const arities = raiser.guardedMethodArities ??= new Map();
  if (!arities.has(target)) arities.set(target, callArgc(raiser, target));
  return arities.get(target) ?? inferred;
}

// A direct builtin's cache check can precede the branches that choose its
// operand. Keep looking through that setup, within the caller's own body.
export function directFunctionCell(raiser, callAt, refineStub) {
  const start = raiser.starts[raiser.curFn], end = raiser.img.functionEnd(raiser.curFn);
  for (let addr = callAt - 4; addr >= Math.max(start, callAt - 32 * 4); addr -= 4) {
    const check = decode(raiser.img.word(addr), addr);
    if (check.mnemonic !== 'cbz' || !check.sem.br) continue;
    let slow = check.sem.br.target;
    if (slow < start || slow >= end) continue;
    for (let i = 0; i < 3 && slow < end; i++, slow += 4) {
      const call = decode(raiser.img.word(slow), slow);
      if (call.mnemonic !== 'bl' || !call.sem.br) continue;
      const target = call.sem.br.target;
      const match = /^BuiltinCell#(\d+)$/.exec(refineStub(raiser, raiser.stubName(target) || '', target) || '');
      if (match) {
        const cell = raiser.cellName(+match[1]);
        if (cell) return cell;
      }
      break;
    }
  }
  return null;
}

export function tailCapturePrelude(usesTailCaptures, usesHeapOffsets) {
  // The synthetic object holds the capture registers at a direct entry.
  // Track its identity separately from properties on program objects.
  const cells = usesTailCaptures ? `  const $tailCaptureCells = new WeakSet();
  const $tailCaptureCell = (captures) => {
    const cell = { $c: captures };
    $tailCaptureCells.add(cell);
    return cell;
  };
` : '';
  if (!usesHeapOffsets) return cells;
  const synthetic = usesTailCaptures ? '$tailCaptureCells.has(o) || ' : '';
  return cells + `  const $heapGet = (o, off) =>
    off >= 16 && (${synthetic}typeof o === "function" && o.$c !== undefined)
      ? o.$c[(off - 16) >> 3] : o[$heapName(o, off)];
  const $heapSet = (o, off, v) => {
    if (off >= 16 && (${synthetic}typeof o === "function" && o.$n !== undefined))
      (o.$c ||= [])[(off - 16) >> 3] = v;
    else o[$heapName(o, off)] = v;
  };
`;
}
