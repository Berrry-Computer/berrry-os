// Lift literals and allocation templates whose operands refer to the AOT image.
import { decode } from './arm64-decode.mjs';

function constant(fact) {
  if (fact?.k !== 'c') return null;
  const value = Number(fact.v);
  return Number.isSafeInteger(value) ? value : null;
}

function isReg(operand, bank, index) {
  return operand?.t === 'reg' && operand.k === bank && operand.i === index;
}

// Older maps omit the literal match form. The object-taking boolean body
// starts by loading the subject's StringImpl from x2 and returns boxed
// booleans on its hit and miss paths (AOTStubsRegExpLiterals.cpp).
function objectLiteralTest(R, target) {
  const { img } = R;
  if (target === undefined || target < 0 || target + 4 > img.codeSize) return false;
  const ins = (pc) => decode(img.word(pc), pc);
  let first = ins(target);
  // The caller has already applied the thunk's subject-register move.
  if (first.mnemonic === 'mov' && isReg(first.ops[0], 'x', 2) && first.ops[1]?.k === 'x'
      && target + 8 <= img.codeSize) {
    const jump = ins(target + 4);
    if (jump.mnemonic !== 'b') return false;
    target = jump.sem.br.target;
    if (target < 0 || target + 4 > img.codeSize) return false;
    first = ins(target);
  }
  if (!/^ldu?r$/.test(first.mnemonic) || first.ops[1]?.disp !== 8
      || !isReg(first.ops[1].base, 'x', 2)) return false;

  const returns = (pc, value) => {
    const i = ins(pc);
    return /^movz?$/.test(i.mnemonic) && isReg(i.ops[0], 'x', 0)
      && i.ops[1]?.t === 'imm' && Number(i.ops[1].v) === value
      && ins(pc + 4).mnemonic === 'ret';
  };
  const end = Math.min(img.codeSize, target + 1024);
  for (let pc = target + 4; pc + 16 <= end; pc += 4) {
    if (ins(pc).mnemonic === 'udf' || img.map?.target(pc)) break;
    if (returns(pc, 7) && returns(pc + 8, 6)) return true;
  }
  return false;
}

// The COW stub's slow path consumes NewFromDataRequest in x9. Confirm that
// it names the same array node as the in-image butterfly in x11 before
// interpreting its element words. In contiguous storage zero means a hole.
function imageArray(R, F, programTable) {
  const request = constant(F.x9), offset = constant(F.x11);
  const { img } = R;
  const pt = img.desc.programTables;
  const requests = programTable(img, pt?.requestsIndex);
  const data = programTable(img, pt?.dataIndex);
  if (!requests || !data || request === null || request < 0 || request % 4
      || request / 4 + 2 > requests.n || offset === null) return null;

  const node = img.u32(requests.at + request);
  if (node < 1 || node + 2 > data.n || offset !== 8 * (node + 2)) return null;
  const header = data.at + 8 * node;
  const count = img.u32(header);
  if ((img.u32(header + 4) & 7) !== 0 || count !== img.u32(header + 8)
      || count > 65536 || node + 2 + count > data.n) return null;
  const elements = [];
  for (let k = 0; k < count; k++) {
    const word = img.dv.getBigUint64(data.at + offset + 8 * k, true);
    const element = word === 0n ? '' : R.dataWord(word);
    if (typeof element !== 'string') return null;
    elements.push(element);
  }
  return `[${elements.join(', ')}${elements.at(-1) === '' ? ',' : ''}]`;
}

// A scope template is the cell body after its eight-byte JSCell header.
// AllocateCellFromTemplate copies it verbatim. Read its slots by layout
// representation so the raised block gets a fresh scope on every entry.
function scopeTemplate(R, allocation, body, { programTable, jsConst, numText }) {
  const { img } = R;
  const pt = img.desc.programTables;
  const scope = pt?.scopeLayout;
  const layouts = programTable(img, pt?.layoutsIndex);
  if (!scope || !layouts || allocation === null || allocation < 0 || body?.k !== 'pc') return null;
  const shape = R.allocationShape(allocation);
  if (shape === null || shape >= layouts.n) return null;

  const section = img.section('ProgramTables');
  const layout = section.at + img.u32(layouts.at + 4 * shape);
  if (layout + 4 * (scope.countWord + 1) > section.at + section.size || (img.u32(layout) & 15) !== scope.kind) return null;
  const size = img.u32(layout + 4);
  const first = img.codeFile + body.v;
  if (size < 8 || first < img.off || first + size - 8 > Math.min(img.off + img.size, img.data.length)) return null;

  const count = img.u32(layout + 4 * scope.countWord);
  if (count > 256 || layout + 4 * (scope.firstPair + 2 * count) > section.at + section.size) return null;
  const fields = R.layoutFields(shape);
  if (!fields || fields.size !== count) return null;
  const doubleEmpty = pt.layoutReps?.doubleEmpty;
  const properties = [];
  for (const [offset, field] of fields) {
    const at = first + offset - 8;
    if (offset < 8 || offset + (field.rep === 4 ? 4 : 8) > size) return null;
    let value;
    switch (field.rep) {
      case 0: case 1: {
        const word = img.dv.getBigUint64(at, true);
        if (word === 0n) continue; // Empty JSValue.
        value = jsConst(word, img.desc);
        break;
      }
      case 4:
        value = String(img.dv.getInt32(at, true));
        break;
      case 8: {
        const word = img.dv.getBigInt64(at, true);
        const number = Number(word);
        if (word === 0x4000000000000000n) value = 'undefined';
        else if (word === 0x4001000000000000n) value = 'null';
        else value = BigInt(number) === word ? String(number) : null;
        break;
      }
      case 9: case 10:
        if (field.rep === 10 && doubleEmpty && img.dv.getBigUint64(at, true) === BigInt(doubleEmpty)) continue;
        value = numText(img.dv.getFloat64(at, true));
        break;
      default:
        return null;
    }
    if (value === null) return null;
    properties.push(`${field.name}: ${value}`);
  }
  const object = `$alloc(${shape})`;
  return { shape, expression: properties.length ? `Object.assign(${object}, { ${properties.join(', ')} })` : object };
}

export function imageRule(R, name, target, context) {
  const { F, F0, val, set, fail, programTable } = context;
  if (name === 'RegExpMatchLiteral.TestRecorded' || (name === 'RegExpMatchLiteral' && objectLiteralTest(R, target))) {
    const record = constant(F.x9);
    const literal = record !== null && record >= 0 ? R.text?.regExp(record) : null;
    const subject = val('x2');
    if (!literal || subject === null) { fail('stub:RegExpMatchLiteral-args'); return true; }
    const parts = R.readsMatchVector(R.curCallAt);
    const stateful = /[gy]/.test(literal.flags);
    if (stateful && (parts || F.x1?.k !== 'rt')) { fail('stub:RegExpMatchLiteral-state'); return true; }
    const flags = parts && !literal.flags.includes('d') ? literal.flags + 'd' : literal.flags;
    const regexp = stateful ? val('x1') : `new RegExp(${JSON.stringify(literal.source)}, ${JSON.stringify(flags)})`;
    if (parts) set('$matchIndices', 'matchVector', `${regexp}.exec($str(${subject}))?.indices`);
    set('x0', 'v', parts ? '$matchIndices !== undefined' : `${regexp}.test(${subject})`);
    return true;
  }
  if (/^NewCopyOnWriteArray\.ContiguousInImage(?:\.|$)/.test(name)) {
    const expression = imageArray(R, F, programTable);
    if (expression === null) return false;
    set('x0', 'v', expression);
    return true;
  }
  if (/^AllocateCellFromTemplate(?:\.|$)/.test(name)) {
    const template = scopeTemplate(R, constant(F.x9), F.x10, context);
    if (!template) return false;
    set('x0', 'v', template.expression);
    F0.x0.shape = template.shape;
    return true;
  }
  return false;
}
