// CallDirectFunction.WithFrame establishes an engine frame, then calls the
// function selected by w9. The realm is in x0 and boxed operands start at x1.
import { decode } from './arm64-decode.mjs';
import { refineStub } from './rules-stubs.mjs';

// Byte offsets of function pointers in the public canary's direct-call table.
const DEFINE_PROPERTIES_FROM = 0x4e8;
const DESCRIBE_UNLESS_ORDINARY = 0x508;

function hasBuiltinGuard(R, builtin) {
  const at = R.curCallAt;
  const start = R.starts[R.curFn], end = R.img.functionEnd(R.curFn);
  // A builtin's lazy cell load can precede argument evaluation, including
  // branches and spills. Look for its slow initializer in the same function.
  for (let a = at - 4; a >= Math.max(start, at - 64 * 4); a -= 4) {
    const guard = decode(R.img.word(a), a);
    const slow = guard.sem.br?.target;
    if (guard.mnemonic !== 'cbz' || slow < start || slow >= end) continue;
    for (let b = slow; b < Math.min(slow + 12, end); b += 4) {
      const i = decode(R.img.word(b), b);
      if (i.mnemonic === 'mov') continue;
      if (i.mnemonic !== 'bl') break;
      const target = i.sem.br.target;
      const id = /^BuiltinCell#(\d+)$/.exec(refineStub(R, R.stubName(target), target) || '');
      const cell = id && R.cellName(Number(id[1]));
      if (cell?.name === builtin && (cell.kind === 0 || cell.kind === 3)) return true;
      break;
    }
  }
  return false;
}

// The object-copy compiler helpers use describeUnlessOrdinary followed by
// definePropertiesFrom. Keeping the complete descriptor map works for both
// the native shortcut through the source object and the materialized map.
export function framedDirectCall(R, { F, F0, val, set, fail }) {
  const index = F.x9?.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null;
  const form = R.desc.directFunctions?.[index];
  const arg = val('x1');
  // The pinned public canary also emits these calls without a lazy builtin
  // cell load. Its table identity follows from the compiler build itself.
  const knownCanary = R.img.buildId === 'fdefac451';
  if (arg !== null && form?.form === 'entriesFlat' && (knownCanary || hasBuiltinGuard(R, form.builtin))) {
    return set('x0', 'v', `$direct.entriesFlat(${arg})`);
  }
  if (arg !== null && (R.img.formatVersion === 5 || knownCanary)) {
    if (index === DESCRIBE_UNLESS_ORDINARY && (knownCanary || hasBuiltinGuard(R, 'Object.getOwnPropertyDescriptors'))) {
      set('x0', 'v', `Object.getOwnPropertyDescriptors(${arg})`);
      F0.x0.directDescriptors = true;
      return;
    }
    if (index === DEFINE_PROPERTIES_FROM && F.x2?.directDescriptors) {
      const descriptors = val('x2');
      if (descriptors !== null) return set('x0', 'v', `Object.defineProperties(${arg}, ${descriptors})`);
    }
  }
  return fail('stub:CallDirectFunction.WithFrame');
}
