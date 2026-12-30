// Stub-operation rules for raise.mjs that work from the stub's code as well as its name.
//
// A v5 image has no map; stubmatch.mjs names its stub entries by matching code against canary
// builds, and where several variants share one body it can only give the family
// (`CallValueWithoutThis`, `AllocateCell`, `CallMethodAtSite`) or a body name
// (`ReadAtSite.OfAnyValue`). raise.mjs keys its rules on variants (`CallValue.Ordinary.n2`), so
// those calls fell back. This module:
//
//   refineStub(R, name, target)  family / body name -> the variant raise.mjs has a rule for, read from
//                                the stub's own code (argument count, by-name site load), or the name
//   stubRule(R, name, c)         rules for operations raise.mjs has none for; true = handled
//   siteTable(R)                 the by-name access-site table: x9 = base + 2 * site (base found from
//                                the image's own call sites; it moves with the image's statics layout)
//
// Generic: nothing here is specific to one program. Every rule is exercised by our corpus
// (tools/bun-aot/corpus) built with the public canary; RAISE_FAMILY_NAMES=1 makes raise.mjs see only
// the family of every stub refineStub handles, which is how the v5 naming looks, so the corpus also
// checks the refinement.
import { decode, format } from './arm64-decode.mjs';
import { slotName } from './bunops.mjs';
import { guardedMethodArity } from './rules-throws.mjs';
const FAMILY_NAMES = process.env.RAISE_FAMILY_NAMES;   // read once

const reg = (o) => (o && o.t === 'reg' ? (o.k === 'sp' || o.k === 'wsp' ? 'sp' : 'x' + o.i) : null);
const immOf = (o) => Number(o.v) * 2 ** (typeof o.shift === 'number' ? o.shift : o.shift === 'lsl' ? o.amt : 0);

/** families refineStub resolves from code (RAISE_FAMILY_NAMES degrades these to the family) */
const REFINED = /^(BuiltinCell|CallMethodById|ArrayLiteral|StoreStringConstant|Concatenate|BinaryOperation|ValueEqualsCharacters|StringEqualsCharacters|ValueEqualsLiteralOfLength|StringEqualsLiteralOfLength|UnaryOperation|AllocateCell|CallValue|CallValueWithoutThis|CallValueCell|CallValueCellWithoutThis|CallMethodAtSite|CallMethodAtSiteLending|ReadAtSite|ReadAtSiteAskingStructureFirst|WriteBarrier|RegExpMatchLiteral)$/;

/** the family part of a stub name (`CallValue.Ordinary.n2` -> CallValue) */
const familyOf = (name) => name.replace(/->.*$/, '').replace(/#\d+$/, '').split('.')[0];

/** the argument count a call stub passes: `mov w9, #n` right before the stack check
 *  (`ldur x17, [x26, #0x28]`) on the path that calls a cell; depth-first, fall-through first */
export function callArgc(R, t) {
  const seen = new Set(), stack = [t];
  let budget = 160;
  while (stack.length && budget > 0) {
    let a = stack.pop();
    for (let n = 0; n < 48 && budget-- > 0 && a >= 0 && a + 8 <= R.img.codeSize && !seen.has(a); n++, a += 4) {
      seen.add(a);
      const i = decode(R.img.word(a), a), m = i.mnemonic;
      if ((m === 'mov' || m === 'movz') && reg(i.ops[0]) === 'x9' && i.ops[1].t === 'imm' && i.ops[0].k === 'w') {
        const j = decode(R.img.word(a + 4), a + 4);
        if (j.mnemonic === 'ldur' && j.ops[1].t === 'mem' && reg(j.ops[1].base) === 'x26' && j.ops[1].disp === 0x28) return immOf(i.ops[1]);
        // a method call's dispatch into the shared call trampoline: mov w9, #n; ldr x13, [x26, #T]; add; br
        const k = decode(R.img.word(a + 12), a + 12);
        if ((j.mnemonic === 'ldr' || j.mnemonic === 'ldur') && j.ops[1].t === 'mem' && reg(j.ops[1].base) === 'x26' && k.mnemonic === 'br') return immOf(i.ops[1]);
        // v5: a stack-limit check sits between them (mov w9, #n; ldr x17, [x26, #L]; cmp sp, x17; b.lo; ldr; add; br)
        if (j.mnemonic === 'ldr' && j.ops[1].t === 'mem' && reg(j.ops[1].base) === 'x26' && reg(j.ops[0]) === 'x17') {
          const c = decode(R.img.word(a + 8), a + 8), l = decode(R.img.word(a + 16), a + 16), br = decode(R.img.word(a + 24), a + 24);
          if (c.mnemonic === 'cmp' && reg(c.ops[0]) === 'sp' && l.mnemonic === 'ldr' && l.ops[1].t === 'mem' && reg(l.ops[1].base) === 'x26' && br.mnemonic === 'br') return immOf(i.ops[1]);
        }
      }
      if (m === 'ret' || m === 'br' || m === 'blr' || m === 'udf' || m === 'brk') break;
      if (m === 'b') { a = i.sem.br.target - 4; continue; }
      if (i.sem && i.sem.br && i.sem.br.kind !== 'call' && i.sem.br.target !== undefined && m !== 'bl') stack.push(i.sem.br.target);
    }
  }
  return null;
}

/** true when the stub body loads its site record from the x9 site table first (`ldrh wN, [x26, x9]`) */
function readsSiteTable(R, t) {
  for (let a = t, n = 0, jumps = 0; n < 8 && a >= 0 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a);
    if (i.mnemonic === 'ldrh' && i.ops[1].t === 'mem' && reg(i.ops[1].base) === 'x26' && i.ops[1].index && reg(i.ops[1].index) === 'x9') return true;
    if (i.mnemonic === 'b' && jumps++ < 2) { a = i.sem.br.target - 4; continue; }   // a thunk into the shared body
    if (i.mnemonic === 'b' || i.mnemonic === 'ret') return false;
  }
  return false;
}

// the operand registers of stubs these rules raise (a caller may pass its own argument straight through)
const OPERANDS = [[/^(StringEquals(Value|Nullable)|CompareStrings)$/, ['x11', 'x12']], [/^UnaryOperation(\.|$)/, ['x0']], [/^BinaryOperation(\.|$)/, ['x0', 'x1']], [/^GetByValAtKnownIndex\./, ['x0']], [/^ValueIsTruthy\(x\d+\)$/, null], [/^ToBoolean\(x\d+\)$/, null], [/^ToBoolean$/, ['x0']], [/^ValueIsTruthy$/, ['x0']], [/^Equal\./, ['x0', 'x1']], [/^(Distinct)?StringsAreEqual(\.|$)/, ['x11', 'x12']],
  [/^GetByVal(Cached)?(Cells)?KeepingRegisters(\.|$)/, ['x0', 'x1']], [/^GetByVal(Cached)?(Cells)?$/, ['x0', 'x1']], [/^ReadLengthAtSite(\.|$)/, ['x2']], [/^ArrayPush(\.|$)/, ['x1', 'x2']], [/^BoxNumber\.DoubleToX10$/, ['d0']], [/^DoubleToString(\.|$)/, ['d0']], [/^PutById(AtSite)?(\.(Strict|Sloppy|Define))?(\.n\d+)?$/, ['x0', 'x1', 'x9']]];
const ENTRY_READS = /^((Value|String)Equals(LiteralOfLength|Characters)(\.|$)|ReadTruthAtSite)/;   // v5: the bare family name (2.1.339 f1669)

/** registers a stub entry reads before it writes them: its thunk moves (`mov x11, x0`) and the first
 *  straight-line stretch of its body, through unconditional jumps (up to the first branch or call).
 *  raise.mjs's summaries count them as uses of the caller, so an argument only a stub reads is passed in. */
export function stubEntryReads(R, t) {
  // a named entry that starts with argument moves (`mov x2, x0` four bytes ahead of v5's ReadAtSite.OfAnyValue,
  // 2.1.339 f1642): the moved-from registers are read, whatever the body reads
  const lead = R.thunkMoves && t >= 0 && t + 4 <= R.img.codeSize ? R.thunkMoves(t).map(([, from]) => from).filter((r) => typeof r === 'string' && /^x([0-9]|1[0-5])$/.test(r)) : [];
  const rest = stubEntryReads0(R, t);
  return lead.length ? [...new Set([...rest, ...lead])] : rest;
}
function stubEntryReads0(R, t) {
  // only the stubs these rules raise whose entry moves an argument (`mov x11, x0`): other stub bodies read
  // scratch registers in their prologue, which would make every caller pass them all
  const nm = R.stubName(t) || '';
  if (/^CallBoxedBuiltin(?:\.|$)/.test(nm)) {
    R._boxedEntryReads ||= new Map();
    if (!R._boxedEntryReads.has(t)) {
      const variant = /^CallBoxedBuiltin\.\w+\.n(\d+)$/.exec(refineStub(R, nm, t));
      const reads = variant ? Array.from({ length: Math.min(+variant[1], 8) }, (_, i) => 'x' + i) : [];
      if (variant) reads.push('x8');
      R._boxedEntryReads.set(t, reads);
    }
    return R._boxedEntryReads.get(t);
  }
  for (const [re, regs] of OPERANDS) if (re.test(nm)) return regs || [/\((x\d+)\)/.exec(nm)[1]];
  if (!ENTRY_READS.test(nm)) return [];
  R._entryReads ||= new Map();
  if (R._entryReads.has(t)) return R._entryReads.get(t);
  const reads = new Set(), written = new Set();
  for (let a = t, n = 0, jumps = 0; n < 16 && a >= 0 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a), m = i.mnemonic;
    if (m === 'b' && jumps++ < 2) { a = i.sem.br.target - 4; continue; }
    if (i.sem.br || m === 'ret' || m === 'udf' || m === '.unknown') break;
    // a store (register spill on the stack) is no use of the value
    if (!/^st/.test(m)) for (const r of i.sem.reads) if (/^x([0-9]|1[0-5])$/.test(r) && !written.has(r)) reads.add(r);
    for (const r of i.sem.writes) written.add(r);
  }
  const out = [...reads];
  R._entryReads.set(t, out);
  return out;
}

/** family / body name -> the variant name raise.mjs's rules key on (or the name unchanged) */
export function refineStub(R, name, target) {
  if (!name || target === undefined) return name;
  if (FAMILY_NAMES && REFINED.test(familyOf(name)) && !name.includes('->')) name = familyOf(name);
  const fam = familyOf(name);
  // a builtin cell whose number the map does not carry (v5): `ldur x0, [x26, #-24]; ldr x0, [x0, #8n]; cbz x0,
  // slow; ret` + slow `mov w9, #n`: the entry reads cell n of the instance's cell table
  if (name === 'BuiltinCell#N' || name === 'BuiltinCell') {
    const a = decode(R.img.word(target), target), b = decode(R.img.word(target + 4), target + 4), w = decode(R.img.word(target + 16), target + 16);
    if (a.mnemonic === 'ldur' && reg(a.ops[1].base) === 'x26' && (b.mnemonic === 'ldr' || b.mnemonic === 'ldur') && b.ops[1].t === 'mem' && reg(b.ops[1].base) === reg(a.ops[0]) && (w.mnemonic === 'mov' || w.mnemonic === 'movz') && reg(w.ops[0]) === 'x9' && w.ops[1].t === 'imm' && Number(w.ops[1].v) * 8 === b.ops[1].disp) return `BuiltinCell#${Number(w.ops[1].v)}`;
    return name;
  }
  // a Map / Set method of a receiver proven a table (v5 `CallMethodOfProvenTable`, receiver x8, arguments x0..):
  // checks of the receiver, `b FORM` on the fast path (a recognized body: MapHas.AnyValue), `mov w9, #identifier;
  // b GENERIC` on the slow one -> CallMethodOfBuiltinClass.FORM.nN#identifier (2.1.339 f2559: `m.has(k)`)
  if (name === 'CallMethodOfProvenTable' || name === 'CallMethodOfTable') {
    let form = null, id = null;
    for (let a = target, k = 0; k < 24 && (form === null || id === null); k++, a += 4) {
      const i = decode(R.img.word(a), a), m = i.mnemonic;
      if (m === 'mov' && reg(i.ops[0]) === 'x9' && i.ops[1].t === 'imm' && decode(R.img.word(a + 4), a + 4).mnemonic === 'b') { id = Number(i.ops[1].v); break; }
      if (m === 'b' && i.sem && i.sem.br && form === null) { const g = i.sem.br.target, mt = R.map && R.map.target(g); form = (mt && mt.name) || (R.inlineSig && R.inlineSig(g)) || null; if (!form) return name; continue; }
      if (m === 'ret' || m === 'bl' || m === 'br' || m === 'blr') return name;
    }
    const fam = form && form.replace(/\..*$/, ''), meth = fam && R.builtinMethodName(fam), n = { get: 1, has: 1, delete: 1, add: 1, set: 2 }[meth];
    if (!meth || n === undefined || id === null || (R.ident(id) !== null && R.ident(id) !== meth && !R.idCheck)) return name;
    return `CallMethodOfBuiltinClass.${fam}.n${n}#${id}`;
  }
  // v5 names the per-register site-constant entries plain `CreateConstantAtSite` (the operand is the word after
  // the call, `udf #n`; the entry returns past it): `stp x29, x30; ...; ldur x9, [x29, #8]; ldur w9, [x9]; bl W;
  // mov xR, x0; ...`. W = `ldur x11, [x26, #-24]; mov w12, w9; ldr x0, [x11, x12, lsl #3]` (the instance's cell
  // table, made on first use) -> CreateConstantAtSite.BuiltinCell(xR); W = the CreateConstant.String body -> .String
  // (2.1.339 f4: `x === <cell>` tests against a cached site word)
  if (name === 'CreateConstantAtSite') {
    const t = (k, a = target) => format(decode(R.img.word(a + 4 * k), a + 4 * k)).replace(/, /g, ',');
    if (t(5) !== 'ldur x9,[x29,#8]' || t(6) !== 'ldur w9,[x9]') return name;
    const bl = decode(R.img.word(target + 28), target + 28), mv = /^mov (x\d+),x0$/.exec(t(8));
    if (bl.mnemonic !== 'bl' || !bl.sem || !bl.sem.br || !mv) return name;
    const W = bl.sem.br.target;
    if (t(0, W) === 'ldur x11,[x26,#-0x18]' && t(1, W) === 'mov w12,w9' && t(2, W).startsWith('ldr x0,[x11,x12,lsl')) return `CreateConstantAtSite.BuiltinCell(${mv[1]})`;
    if (R.inlineSig && R.inlineSig(W) === 'CreateConstant.String') return `CreateConstantAtSite.String(${mv[1]})`;
    // W = the key-cell table's entry (`ldr x11, [x26, #keyCells]; mov w12, w9; ldr w0, [x11, x12, lsl #2]`, the map's
    // CreateConstant.Key): a property key (2.1.339 f2231, a switch over identifiers) -> .Key
    if (R.map && R.map.target(W) && R.map.target(W).name === 'CreateConstant.Key') return `CreateConstantAtSite.Key(${mv[1]})`;
    return name;
  }
  // v5 names the int64 -> JS number entries plain `BoxNumber`: `sxtw x9, w10; cmp x9, x10; b.ne; add x10, x27,
  // w10, uxtw; ret` then `scvtf d0, x10; fmov x10, d0; sub x10, x10, x27; ret` is the canary's BoxNumber.Integer
  // (2.1.339 f18: an array index + 1 boxed for GetByVal)
  if (name === 'BoxNumber') {
    const want = ['sxtw x9,w10', 'cmp x9,x10', 'b.ne ', 'add x10,x27,w10', 'ret', 'scvtf d0,x10', 'fmov x10,d0', 'sub x10,x10,x27', 'ret'];
    const ok = want.every((p, k) => { const i = decode(R.img.word(target + 4 * k), target + 4 * k); return format(i).replace(/, /g, ',').startsWith(p); });
    return ok ? 'BoxNumber.Integer' : name;
  }
  // a literal compare's length is the one its body tests (`ldur w17, [xS, #4]; cmp w17, #n`: the string's length
  // word): a matched map can carry a look-alike's length (2.1.339: "true" matched as .n1)
  if (fam === 'ValueEqualsLiteralOfLength' || fam === 'StringEqualsLiteralOfLength') {
    for (let a = target, k = 0; k < 24; k++, a += 4) {
      const i = decode(R.img.word(a), a), j = decode(R.img.word(a + 4), a + 4);
      if ((i.mnemonic === 'ldur' || i.mnemonic === 'ldr') && reg(i.ops[0]) === 'x17' && i.ops[0].k === 'w' && i.ops[1].t === 'mem' && Number(i.ops[1].disp) === 4 && !i.ops[1].index
        && j.mnemonic === 'cmp' && reg(j.ops[0]) === 'x17' && j.ops[1].t === 'imm') return name.replace(/\.n\d+/, '.n' + Number(j.ops[1].v));
      if (i.mnemonic === 'ret') break;
    }
    return name;
  }
  // v5 leaves CallBoxedBuiltin and CallMethodOfBuiltinClassByValue (the method value in x10, 2.1.339 f2) bare: the receiver checks, then `mov x1, x8; b FORM` on the fast path (2.1.339 f4:
  // ArraySlice, the arguments the int32 tests before it read: x0, x1) -> CallBoxedBuiltin.FORM.nN
  if (name === 'CallBoxedBuiltin' || name === 'CallMethodOfBuiltinClassByValue') {
    let n = 0;
    for (let a = target, k = 0; k < 40 && a + 8 <= R.img.codeSize; k++, a += 4) {
      const i = decode(R.img.word(a), a), o = i.ops;
      if (i.mnemonic === 'cmp' && o[0].t === 'reg' && /^x[0-5]$/.test(reg(o[0])) && o[1].t === 'reg' && reg(o[1]) === 'x27') n = Math.max(n, +reg(o[0]).slice(1) + 1);
      if (i.mnemonic === 'mov' && reg(o[0]) === 'x1' && o[1].t === 'reg' && reg(o[1]) === 'x8') {
        const b = decode(R.img.word(a + 4), a + 4);
        if (b.mnemonic !== 'b' || !b.sem.br || !R.map || !R.map.target(b.sem.br.target)) return name;
        const fam = R.stubName(b.sem.br.target);
        return /^[A-Z]\w+$/.test(fam || '') ? `${name}.${fam}.n${n}` : name;
      }
      if (i.mnemonic === 'ret' || i.mnemonic === 'bl') break;
    }
    // no single form (2.1.339 f1736: an inlined concat behind several receiver checks): the receiver test's slow
    // path is the plain call of the method value, `b.ne CallValue`, whose argument count is the call's ->
    // CallMethodOfBuiltinClassByValue.Any.nN (x10.call(x8, x0..))
    if (name === 'CallMethodOfBuiltinClassByValue') {
      const i0 = decode(R.img.word(target), target), i1 = decode(R.img.word(target + 4), target + 4);
      if (format(i0).replace(/, /g, ',') === 'tst x8,x28' && i1.mnemonic === 'b.ne' && i1.sem.br && R.map && R.map.target(i1.sem.br.target) && /^CallValue(\.|$)/.test(R.stubName(i1.sem.br.target) || '')) {
        const c = callArgc(R, i1.sem.br.target);
        if (c !== null) return `${name}.Any.n${c}`;
      }
    }
    return name;
  }
  // a string method with no arguments the map leaves `CallOperation` (v5, 2.1.339 f4): `tst x8, x28; b.ne G; ldurb
  // w17, [x8, #5]; cmp w17, #2; b.ne G; mov x1, x8; b CallOperation...->String*; G: mov w9, #identifier; b generic`
  // -> CallMethodOfBuiltinClass.Inline.n0#identifier (x8.name())
  // the same shape for a promise method (2.1.339 f4: `.catch(fn)`, a fast path for a promise and a function
  // argument, an unnamed entry): `tst x8, x28; b.ne G; ...; G: mov w9, #identifier; b generic`, the generic the
  // by-name call (its stack check, then the receiver's TypeInfo byte); the arguments are the registers the fast path
  // tests for a cell -> CallMethodOfBuiltinClass.Inline.nN#identifier
  if (/^inline@/.test(name)) {
    const i0 = decode(R.img.word(target), target), i1 = decode(R.img.word(target + 4), target + 4);
    if (format(i0).replace(/, /g, ',') !== 'tst x8,x28' || i1.mnemonic !== 'b.ne') return name;
    const g = i1.sem.br.target;
    if (R.map?.target(g) && /^CallValue(\.|$)/.test(R.stubName(g) || '')) {
      const n = callArgc(R, g);
      if (n !== null) return `CallMethodOfBuiltinClassByValue.Any.n${n}`;
    }
    const m = decode(R.img.word(g), g), j = decode(R.img.word(g + 4), g + 4);
    // the identifier from the call site (`mov x9, #identifier; bl BODY`; the body keeps it in x10 and the failed
    // tests reach the by-name call's own frame, `stp x29, x30`): ...nN#x9, the rule reads the caller's x9 (2.1.339
    // f2839, `s.replace(re, "")` with a fast path for a string and a RegExp)
    if (g > target && g - target <= 0x400 && format(m).replace(/, /g, ',') === 'stp x29,x30,[sp,#-0x10]!') {
      let n = 0, keeps = false;
      for (let a = target + 8; a < g; a += 4) { const t = format(decode(R.img.word(a), a)).replace(/, /g, ','), q = /^tst x([0-5]),x28$/.exec(t); if (q) n = Math.max(n, +q[1] + 1); if (t === 'mov x10,x9') keeps = true; }
      return keeps ? `CallMethodOfBuiltinClass.Inline.n${n}#x9` : name;
    }
    if (g <= target || g - target > 0x200 || m.mnemonic !== 'mov' || reg(m.ops[0]) !== 'x9' || m.ops[1].t !== 'imm' || j.mnemonic !== 'b' || !j.sem.br) return name;
    const gt = j.sem.br.target, gw = [0, 1, 3, 5].map((k) => format(decode(R.img.word(gt + 4 * k), gt + 4 * k)).replace(/, /g, ','));
    if (gw[0] !== 'ldur x17,[x26,#0x28]' || gw[1] !== 'cmp sp,x17' || gw[2] !== 'tst x8,x28' || gw[3] !== 'ldurb w17,[x8,#0xf]') return name;
    let n = 0;
    for (let a = target + 8; a < g; a += 4) { const t = format(decode(R.img.word(a), a)).replace(/, /g, ','), q = /^tst x([0-5]),x28$/.exec(t); if (q) n = Math.max(n, +q[1] + 1); }
    return `CallMethodOfBuiltinClass.Inline.n${guardedMethodArity(R, gt, n, callArgc)}#${immOf(m.ops[1])}`;
  }
  if (name === 'CallOperation') {
    const t = (k) => format(decode(R.img.word(target + 4 * k), target + 4 * k)).replace(/, /g, ',');
    const i1 = decode(R.img.word(target + 4), target + 4), b6 = decode(R.img.word(target + 24), target + 24);
    if (t(0) === 'tst x8,x28' && i1.mnemonic === 'b.ne' && t(2) === 'ldurb w17,[x8,#5]' && t(3) === 'cmp w17,#2' && t(5) === 'mov x1,x8' && b6.mnemonic === 'b') {
      const g = i1.sem.br.target, m = decode(R.img.word(g), g), j = decode(R.img.word(g + 4), g + 4);
      if (m.mnemonic === 'mov' && reg(m.ops[0]) === 'x9' && m.ops[1].t === 'imm' && j.mnemonic === 'b') return `CallMethodOfBuiltinClass.Inline.n0#${immOf(m.ops[1])}`;
    }
    return name;
  }
  // a by-name read for a test (v5 names it like the plain read): its fast path leaves the truth in the flags
  // (`cmp x0, #10; b.hi slow; tst w0, #1; ret`: a boolean's low bit), and the call is followed by a b.cond
  if (/^ReadAtSite(AskingStructureFirst)?\.Of(AnyValue|Cell)UnderName\w*$/.test(name) && truthRead(R, target)) return 'ReadTruth' + name.slice(4);
  // a by-name property read whose variant was not told apart (v5: the shared body `ReadAtSite.OfAnyValue`)
  if ((fam === 'ReadAtSite' || fam === 'ReadAtSiteAskingStructureFirst') && !/UnderName/.test(name)) {
    const of = /\.OfCell/.test(name) ? 'OfCell' : 'OfAnyValue';
    if (readsSiteTable(R, target) || readsSiteTable(R, target + 4)) return `${fam}.${of}UnderNameWithColumn`;
    return name;
  }
  // CallValueLending: the same call (callee x10, this x8, arguments x0..), the callee's frame lent
  if (/^(CallValue|CallValueWithoutThis|CallValueCell|CallValueCellWithoutThis|CallValueLending)$/.test(name)) {
    const n = callArgc(R, target);
    return n === null ? name : `${name}.Ordinary.n${n}`;
  }
  // a method call whose receiver is the previous call's result ("lending"): the same registers as the plain one
  let m;
  if ((m = /^CallMethodByIdLending\.\w+\.n(\d+)$/.exec(name))) return `CallMethodById.n${m[1]}`;
  // v5: the map leaves the compiled Array method bare; x9 = the method's identifier (its slow path is the call
  // by id), the argument count as a call trampoline's
  if (name === 'CallCompiledMethodOfArray' || name === 'CallCompiledMethodOfArrayLending') {
    const n = callArgc(R, target);
    return n === null ? name : `CallCompiledMethodOfArray.ById.n${n}`;
  }
  if (name === 'CallMethodAtSite' || name === 'CallMethodAtSiteLending') {
    if (!readsSiteTable(R, target) && !readsSiteTable(R, target + 8)) return name;
    const n = callArgc(R, target);
    return n === null ? name : `${name}.UnderNameWithColumn.n${n}`;
  }
  if (name === 'CallMethodOfAnyReceiverThatMayBeUnread') {
    const entry = decode(R.img.word(target), target);
    if (entry.mnemonic !== 'cbnz' || reg(entry.ops[0]) !== 'x10') return name;
    const call = entry.sem.br.target;
    if (!/^CallValue(?:\.|$)/.test(R.stubName(call) || '')) return name;
    const n = callArgc(R, call);
    return n === null ? name : `${name}.ByValue.n${n}`;
  }
  // a constant concatenation the map leaves bare (v5): the variant by the body. Each constant part is loaded
  // first (`add x17, x26, #k; ldr w16, [x17, xR, lsl #2]; cbz w16; add xR, x25, x16, lsl #3`), part order
  // x11, x12, x3; a body with one constant jumps into the two- or three-part joiner, which a named sibling tells
  // ConvertAndConcatenate: the same, after a string test of the part it converts (`tst xR, x28; b.ne; ldurb w17,
  // [xR, #5]; cmp w17, #2; b.ne`); the name lists the constant parts as well (a part neither constant nor a
  // string is converted, as the ConcatenateWithConstants rule does)
  if (name === 'ConcatenateWithConstants' || name === 'ConvertAndConcatenate') {
    const ins = (a) => decode(R.img.word(a), a), regs = [];
    let a = target;
    if (name === 'ConvertAndConcatenate') {
      const t0 = ins(a), t2 = ins(a + 8);
      if (!(t0.mnemonic === 'tst' && reg(t0.ops[1]) === 'x28' && t2.mnemonic === 'ldurb')) return name;
      a += 20;
    }
    for (; regs.length < 3; a += 16) {
      const l = ins(a + 4);
      if (!(ins(a).mnemonic === 'add' && reg(ins(a).ops[0]) === 'x17' && l.mnemonic === 'ldr' && l.ops[1].t === 'mem' && l.ops[1].index && ins(a + 8).mnemonic === 'cbz')) break;
      regs.push(reg(l.ops[1].index));
    }
    const pos = { x11: 'First', x12: 'Second', x3: 'Third' };
    if (regs.length === 2 && regs[0] === 'x11' && regs[1] === 'x3') return 'ConcatenateWithConstants.FirstAndThirdOfThree';
    if (regs.length === 0 && name === 'ConvertAndConcatenate') return name;
    if (regs.length !== 1 || !pos[regs[0]] || !R.map) return name;
    const j = ins(a);
    if (j.mnemonic !== 'b') return name;
    if (!R._concatJoiners) {
      R._concatJoiners = new Map();
      for (const [off, tg] of R.map.targets) {
        const mm = /^(?:ConcatenateWithConstants|ConvertAndConcatenate)\.(First|Second|Third|None)Of(Two|Three)/.exec(tg.name || '');
        if (!mm || off < 0 || R.img.codeFile + off + 48 > R.img.data.length) continue;
        for (let k = 0; k < 12; k++) { const b = ins(off + 4 * k); if (b.mnemonic === 'b') { if (b.sem && b.sem.br) R._concatJoiners.set(b.sem.br.target, mm[2]); break; } if (b.mnemonic === 'ret' || b.mnemonic === 'bl') break; }
      }
    }
    const n = R._concatJoiners.get(j.sem.br.target);
    return n ? `ConcatenateWithConstants.${pos[regs[0]]}Of${n}` : name;
  }
  // a builtin closure the map leaves bare (v5): its captures are the x2.. it stores into the new cell
  // (`stp x2, x3, [x0, #0x28]; stur x4, [x0, #0x38]` = 3)
  // a collection constructor (v5: the map names NewSet's entry NewMap too): its slow path's runtime slot
  // (`ldur x11, [x26]; ldr x11, [x11, #slot*8]; br x11`) names it
  if (/^New(Map|Set|WeakMap|WeakSet)$/.test(name)) {
    for (let a = target, k = 0; k < 40; k++, a += 4) {
      const i = decode(R.img.word(a), a);
      if (i.mnemonic === 'br') break;
      if (i.mnemonic === 'ldr' && reg(i.ops[0]) === 'x11' && i.ops[1].t === 'mem' && reg(i.ops[1].base) === 'x11' && !i.ops[1].index) {
        const nm = slotName(R.desc, (i.ops[1].disp || 0) / 8);
        return nm && /^New(Map|Set|WeakMap|WeakSet)$/.test(nm) ? nm : name;
      }
    }
    return name;
  }
  if (name === 'NewClosure') {
    let n = 0;
    for (let a = target, k = 0; k < 48; k++, a += 4) {
      const i = decode(R.img.word(a), a), mm = i.mnemonic;
      if (mm === 'ret') break;
      if ((mm === 'stp' || mm === 'stur' || mm === 'str') && i.ops[i.ops.length - 1].t === 'mem' && reg(i.ops[i.ops.length - 1].base) === 'x0' && (i.ops[i.ops.length - 1].disp || 0) >= 0x28)
        for (const o of i.ops.slice(0, -1)) { const r = reg(o); const q = r ? +r.slice(1) : -1; if (q >= 2 && q <= 8) n = Math.max(n, q - 1); }
    }
    return n ? `NewClosure.n${n}` : name;
  }
  if (name === 'AllocateCell') return 'AllocateCell.Any';
  if (name === 'RegExpMatchLiteral') return regExpTestOfX0(R, target) ? 'RegExpMatchLiteral.TestOfX0' : name;
  if (name === 'UnaryOperation') return unaryKind(R, target) || name;
  if (name === 'StoreStringConstant') return storeStringSlot(R, target) || name;
  if (name === 'Concatenate') return concatArity(R, target) || name;
  if (name === 'ArrayLiteral') return arrayLiteralLength(R, target) || name;
  if (name === 'CallMethodById') { const n = callArgc(R, target); return n === null ? name : `CallMethodById.n${n}`; }
  if (name === 'BinaryOperation') { const k = binaryKind(R, target); if (!k) return name; const c = thunkX1(R, target); return c === null ? `BinaryOperation.${k}` : `BinaryOperation.${k}.C${c.v.toString(16)}`; }
  // a string compare whose length was not told apart: the body's length check `ldur w17, [xS, 4]; cmp w17, #n`
  if (/^(Value|String)Equals(Characters|LiteralOfLength)$/.test(name)) { const n = lengthChecked(R, target); return n === null ? name : `${name}.n${n}`; }
  return name;
}

function lengthChecked(R, t) {
  let lenReg = null;
  for (let a = t, n = 0, jumps = 0; n < 16 && a >= 0 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a), m = i.mnemonic, o = i.ops;
    if (m === 'b' && jumps++ < 2) { a = i.sem.br.target - 4; continue; }
    if (m === 'ret') return null;
    if (m === 'ldur' && o[1] && o[1].t === 'mem' && o[1].disp === 4 && o[0].t === 'reg' && o[0].k === 'w') { lenReg = reg(o[0]); continue; }
    if (m === 'cmp' && lenReg && o[0].t === 'reg' && reg(o[0]) === lenReg && o[1].t === 'imm') return immOf(o[1]);
  }
  return null;
}

/** a stub entry past its thunk: leading register moves, then up to two unconditional jumps */
/** a thunk that sets the right operand before the shared body (`x > 3` against a constant: `mov x1, #imm; movk
 *  x1, ..; b body`) -> {v: the x1 word (BigInt), body}, else null */
function thunkX1(R, t) {
  let v = null;
  for (let a = t, n = 0; n < 6 && a >= 0 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a), o = i.ops;
    if (i.mnemonic === 'b') return v === null ? null : { v, body: i.sem.br.target };
    if (!o[0] || o[0].t !== 'reg' || reg(o[0]) !== 'x1' || !o[1] || o[1].t !== 'imm') return null;
    if (i.mnemonic === 'mov') v = BigInt.asUintN(64, BigInt(o[1].v));
    else if (i.mnemonic === 'movk' && v !== null) { const sh = BigInt(o[1].shift ? o[1].shift.amount || o[1].shift : 0); v = (v & ~(0xffffn << sh)) | (BigInt(o[1].v) << sh); }
    else return null;
  }
  return null;
}

/** a read entry whose fast path ends `tst w0, #1; ret` (the value's truth in Z) */
function truthRead(R, t) {
  for (let a = t, n = 0; n < 24 && a + 8 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a);
    if (i.mnemonic === 'ret') return false;
    if (i.mnemonic === 'tst' && reg(i.ops[0]) === 'x0' && i.ops[1].t === 'imm' && immOf(i.ops[1]) === 1 && decode(R.img.word(a + 4), a + 4).mnemonic === 'ret') return true;
  }
  return false;
}

function bodyOf(R, t) {
  for (let a = t, n = 0, jumps = 0; n < 8 && a >= 0 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a);
    if (i.mnemonic === 'b' && jumps++ < 2) { a = i.sem.br.target - 4; continue; }
    if (i.mnemonic === 'mov' && i.ops[1] && i.ops[1].t === 'reg') continue;
    // a far frame slot the v5 argument thunk loads (`mov x17, #-0x110; ldr x1, [x29, x17]`)
    if ((i.mnemonic === 'mov' || i.mnemonic === 'movn' || i.mnemonic === 'movz') && reg(i.ops[0]) === 'x17' && i.ops[1] && i.ops[1].t === 'imm') continue;
    if ((i.mnemonic === 'ldr' || i.mnemonic === 'ldur') && i.ops[1] && i.ops[1].t === 'mem' && reg(i.ops[1].base) === 'x29') continue;
    return a;
  }
  return t;
}

/** StoreStringConstant: the slot store `stur x16, [xR, #8n]` -> StoreStringConstant.n<n>(xR) */
function storeStringSlot(R, t) {
  t = bodyOf(R, t);
  for (let a = t, n = 0; n < 10 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a), o = i.ops;
    if (i.mnemonic === 'ret' || (i.sem.br && i.sem.br.kind === 'call')) return null;
    if ((i.mnemonic === 'stur' || i.mnemonic === 'str') && reg(o[0]) === 'x16' && o[1].t === 'mem' && !o[1].index && o[1].disp > 0 && o[1].disp % 8 === 0)
      return `StoreStringConstant.n${o[1].disp / 8}(${reg(o[1].base)})`;
  }
  return null;
}

/** v5 RegExpMatchLiteral (w9 = the literal's record, x1 = its cached RegExp, x0 = the string): a test when the
 *  body starts `mov x2, x0` and its fast path answers the JS booleans `mov x0, #7; ret` / `mov x0, #6; ret` */
function regExpTestOfX0(R, t) {
  const first = decode(R.img.word(t), t);
  if (first.mnemonic !== 'mov' || reg(first.ops[0]) !== 'x2' || reg(first.ops[1]) !== 'x0') return false;
  const seen = new Set();
  for (let a = t + 4, n = 0; n < 120 && a + 8 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a), j = decode(R.img.word(a + 4), a + 4);
    if (i.mnemonic === 'mov' && reg(i.ops[0]) === 'x0' && i.ops[1].t === 'imm' && j.mnemonic === 'ret') seen.add(immOf(i.ops[1]));
  }
  return seen.has(7) && seen.has(6);
}

/** ArrayLiteral: the butterfly header it writes, `mov x16, #(capacity << 32 | length)` -> ArrayLiteral.n<length> */
function arrayLiteralLength(R, t) {
  t = bodyOf(R, t);
  for (let a = t, n = 0; n < 12 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a), o = i.ops;
    if (i.mnemonic === 'ret' || (i.sem.br && i.sem.br.kind === 'call')) return null;
    if ((i.mnemonic === 'mov' || i.mnemonic === 'movz') && reg(o[0]) === 'x16' && o[1].t === 'imm') {
      let v = BigInt(immOf(o[1]));
      const k = decode(R.img.word(a + 4), a + 4);   // movk x16, #capacity, lsl #32
      if (k.mnemonic === 'movk' && reg(k.ops[0]) === 'x16') v |= BigInt(immOf(k.ops[1]));
      return v >> 32n ? `ArrayLiteral.n${Number(v & 0xffffffffn)}` : null;
    }
  }
  return null;
}

/** Concatenate: the parts are x11, x12 (n2), then x3 (n3): n3 alone loads through x3 */
function concatArity(R, t) {
  t = bodyOf(R, t);
  let seen = false;
  for (let a = t, n = 0; n < 48 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a), o = i.ops;
    if (i.mnemonic === 'ret') break;
    if (/^ld/.test(i.mnemonic)) { seen = true; if (o[1] && o[1].t === 'mem' && reg(o[1].base) === 'x3') return 'Concatenate.n3'; }
  }
  return seen ? 'Concatenate.n2' : null;
}

/** which BinaryOperation a body is: the first arithmetic, compare-result or float op of its straight-line
 *  code (the int32 fast path, or the double path of an AfterInt32Check body); null when nothing tells */
const BIN_INT = { adds: 'Add', subs: 'Sub', smull: 'Mul', sdiv: 'Mod', and: 'BitAnd', orr: 'BitOr', eor: 'BitXor', lsl: 'LShift', asr: 'RShift', lsr: 'URShift' };
const BIN_FP = { fadd: 'Add', fsub: 'Sub', fmul: 'Mul', fdiv: 'Div' };
const BIN_CC = { gt: 'Greater', ge: 'GreaterEq', lt: 'Less', mi: 'Less', lo: 'Less', le: 'LessEq', ls: 'LessEq' };
export function binaryKind(R, t) {
  const th = thunkX1(R, t);
  t = bodyOf(R, th ? th.body : t);
  // Add alone first checks both operands for strings (concatenation): tst x0, x28; b.ne; tst x1, x28
  const w = (k) => decode(R.img.word(t + 4 * k), t + 4 * k);
  const tst = (i, r) => i.mnemonic === 'tst' && reg(i.ops[0]) === r && i.ops[1].t === 'reg' && reg(i.ops[1]) === 'x28';
  if (t + 12 <= R.img.codeSize && tst(w(0), 'x0') && tst(w(2), 'x1')) return 'Add';
  for (let a = t, n = 0; n < 96 && a >= 0 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a), m = i.mnemonic, o = i.ops;
    if (m === 'cset' && reg(o[0]) === 'x0' && BIN_CC[i.cc]) return BIN_CC[i.cc];
    if (BIN_FP[m] && o.length === 3) return BIN_FP[m];
    // int ops of two registers (not the tag arithmetic on x27/x28, not immediates)
    if (BIN_INT[m] && o.length >= 3 && o[1].t === 'reg' && o[2].t === 'reg' && reg(o[0]) === 'x11'
        && ![reg(o[1]), reg(o[2])].some((r) => r === 'x27' || r === 'x28')) return BIN_INT[m];
  }
  return null;
}

/** which UnaryOperation a body is, from its int32 fast path (Bun 1.4.6 canary bodies):
 *  cmp x0,x27 / negs | adds #1 | subs #1 | mvn;  tst x0,x27 = ToNumeric;  tst x0,x28 = string check
 *  (AddToEmptyString and ToString share the fast path: taken as ToString) */
function unaryKind(R, t) {
  const ins = [];
  for (let a = t, n = 0, jumps = 0; n < 8 && a >= 0 && a + 4 <= R.img.codeSize; n++, a += 4) {
    const i = decode(R.img.word(a), a);
    if (i.mnemonic === 'b' && jumps++ < 2 && ins.length === 0) { a = i.sem.br.target - 4; continue; }
    if (/^mov/.test(i.mnemonic) && ins.length === 0) continue;   // thunk moves
    ins.push(i);
    if (i.mnemonic === 'ret') break;
  }
  if (!ins.length) return null;
  const op0 = (i, k) => i.ops[k] && i.ops[k].t === 'reg' ? reg(i.ops[k]) : null;
  const i0 = ins[0];
  if (i0.mnemonic === 'tst' && op0(i0, 0) === 'x0' && op0(i0, 1) === 'x27') return 'UnaryOperation.ToNumeric';
  if (i0.mnemonic === 'tst' && op0(i0, 0) === 'x0' && op0(i0, 1) === 'x28') return 'UnaryOperation.ToString';
  if (!(i0.mnemonic === 'cmp' && op0(i0, 0) === 'x0' && op0(i0, 1) === 'x27')) return null;
  for (const i of ins.slice(1, 6)) {
    const imm1 = i.ops[2] && i.ops[2].t === 'imm' && immOf(i.ops[2]) === 1;
    if (i.mnemonic === 'negs') return 'UnaryOperation.Negate';
    if (i.mnemonic === 'adds' && imm1) return 'UnaryOperation.Increment';
    if (i.mnemonic === 'subs' && imm1) return 'UnaryOperation.Decrement';
    if (i.mnemonic === 'mvn') return 'UnaryOperation.BitNot';
  }
  return null;
}

/** x9 of a by-name access site = base + 2 * site; the base is the lowest x9 any by-name stub call in
 *  the image sets, rounded down to 4 KiB, and must hold every site (NamesOfSites entries) */
export function siteTable(R) {
  if (R._siteTable !== undefined) return R._siteTable;
  R._siteTable = R.desc.sites || null;
  const sec = R.img.section('NamesOfSites');
  if (!sec || !sec.size) return R._siteTable;
  const nSites = sec.size / 2, names = new Map();
  let lo = Infinity, hi = -1;
  const img = R.img, starts = R.starts, end = img.codeSize;
  const from = starts && starts.length ? starts[0] : 0;
  for (let a = from; a < end; a += 4) {
    const w = img.word(a);
    if (((w & 0xfc000000) >>> 0) !== 0x94000000) continue;
    const t = a + (((w & 0x3ffffff) << 6) >> 4);
    if (t < 0 || t + 4 > end || R.startSet.has(t)) continue;
    let nm = names.get(t);
    if (nm === undefined) { nm = R.stubName(t) || ''; names.set(t, nm); }
    if (!/UnderName|^ReadAtSite|^CallMethodAtSite$/.test(nm)) continue;
    let v = null;
    for (let k = a - 4; k >= a - 32 && k >= 0; k -= 4) {
      const i = decode(img.word(k), k);
      if (!(i.ops[0] && reg(i.ops[0]) === 'x9' && i.ops[0].t === 'reg')) continue;
      if (i.mnemonic === 'movk') { v = (v || 0) + immOf(i.ops[1]); continue; }
      if ((i.mnemonic === 'mov' || i.mnemonic === 'movz') && i.ops[1].t === 'imm') v = (v || 0) + immOf(i.ops[1]); else v = null;
      break;
    }
    if (v === null) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (hi < 0) return R._siteTable;
  const base = lo - (lo % 0x1000);
  if (hi < base + 2 * nSites) R._siteTable = { base, stride: 2 };
  return R._siteTable;
}

/** rules for operations raise.mjs has none for. c = {F, F0, val, set, fail, st, emitting, usedLocal, target};
 *  returns true when the call is handled (raised or failed with a reason) */
export function stubRule(R, name, c) {
  const { val, set, fail, F } = c;
  const flags = (e) => { R.stubFlags = { kind: 'bool', eqTrue: e }; return true; };
  let m;
  // GC store barrier: raised code has no collector to tell
  if (/^WriteBarrier(\.|$)/.test(name)) return true;
  // ---- equality. Equal.<Kind>: x0, x1 -> w0 = 0/1; Equal.<Kind>InFlags: Z set when equal
  if ((m = /^Equal\.(Strict|Loose)(InFlags)?(?:\.\w+)?$/.exec(name))) {
    const a = val('x0'), b = val('x1');
    if (a === null || b === null) { fail('stub:Equal-args'); return true; }
    const e = `${a} ${m[1] === 'Strict' ? '===' : '=='} ${b}`;
    if (m[2]) return flags(e);
    set('x0', 'w', `(${e} ? 1 : 0)`); return true;
  }
  // two string cells (x11, x12) that are not the same cell -> w0 = 0/1; StringsAreEqual: the same, the cells
  // compared first (2.1.339 f1738); NullableStringsAreEqual: either may also be a non-cell word (null,
  // undefined), equal only to the same word (2.1.339 f1994, a search of a list of strings)
  if (/^(Distinct|Nullable)?StringsAreEqual(\.|$)/.test(name)) {
    const a = val('x11'), b = val('x12');
    if (a === null || b === null) { fail('stub:DistinctStringsAreEqual-args'); return true; }
    set('x0', 'w', `(${a} === ${b} ? 1 : 0)`); return true;
  }
  // Lexicographic UTF-16 order of the string cells in x11 and x12.
  if (name === 'CompareStrings') {
    const a = val('x11'), b = val('x12');
    if (a === null || b === null) { fail('stub:CompareStrings-args'); return true; }
    set('x0', 'w', `(${a} < ${b} ? -1 : ${a} > ${b} ? 1 : 0)`);
    return true;
  }
  // a value (Value*: any value, String*: a string cell) in x11 against a short literal whose 8-bit characters
  // are packed little-endian into x9 (7: two overlapping 4-byte halves, checked on p9) -> Z set when equal
  if ((m = /^(?:Value|String)EqualsLiteralOfLength\.n(\d+)(?:\.\w+)?$/.exec(name))) {
    const v = val('x11'), n = +m[1], w = F.x9 && F.x9.k === 'c' ? F.x9.v : null;
    if (v === null || w === null || n > 8) { fail('stub:EqualsLiteralOfLength-args'); return true; }
    // 7 characters are two overlapping 4-byte loads (no 3-byte load): characters 0..3 in the low half,
    // 3..6 in the high one; 5 and 6 are 4 + 1 / 4 + 2 bytes, packed straight
    let s = '';
    const at = (k) => String.fromCharCode(Number((w >> BigInt(8 * k)) & 0xffn));
    if (n === 7) { for (let k = 0; k < 4; k++) s += at(k); for (let k = 1; k < 4; k++) s += at(4 + k); }
    else for (let k = 0; k < n; k++) s += at(k);
    return flags(`${v} === ${JSON.stringify(s)}`);
  }
  // a value in x11 against n 8-bit characters at byte w9 of the image's Text -> Z set when equal
  if ((m = /^(?:Value|String)EqualsCharacters\.n(\d+)(?:\.\w+)?$/.exec(name))) {
    const v = val('x11'), n = +m[1], off = F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null;
    if (v === null || off === null) { fail('stub:EqualsCharacters-args'); return true; }
    if (!R.text) return flags(`${v} === $text(${off}, ${n})`);     // --sample: no string reads
    if (off + n > R.text.text.size) { fail('stub:EqualsCharacters-range'); return true; }
    return flags(`${v} === ${JSON.stringify(R.text._chars(off, n, false))}`);
  }
  // ---- o.size-like read (a Map/Set size or a property of that name): x2 = o, x9 = the access site -> x0
  if (/^ReadSizeOfTableAtSite(\.|$)/.test(name)) {
    const nm = R.siteName(F.x9 && F.x9.k === 'c' ? F.x9.v : null), o = val('x2');
    if (nm === null || o === null) { fail('stub:ReadSizeOfTableAtSite-args'); return true; }
    set('x0', 'v', R.prop(o, nm)); return true;
  }
  // ---- string x11 + String(x12) + string x3 (a converted addend between two strings)
  if (/^ConvertAndConcatenate\.AddendBetweenStrings(\.|$)/.test(name)) {
    const a = val('x11'), v = val('x12'), b = val('x3');
    if (a === null || v === null || b === null) { fail('stub:ConvertAndConcatenate-args'); return true; }
    set('x0', 'v', `$str(${a}) + String(${v}) + $str(${b})`); return true;
  }
  // ---- o.name tested for truth: x2 = o, x9 = the access site (its name) -> x0 = the value, Z set when falsy
  if (/^ReadTruthAtSite\w*\.Of(AnyValue|Cell)UnderName\w*$/.test(name)) {
    const nm = R.siteName(F.x9 && F.x9.k === 'c' ? F.x9.v : null), o = val('x2');
    if (nm === null || o === null) { fail('stub:ReadTruthAtSite-args'); return true; }
    set('x0', 'v', R.prop(o, nm));
    return flags(`!${c.val('x0')}`);
  }
  // ---- a string (x11) against any value (x12): w0 = 1 when the value is an equal string (v5, a string switch's
  // fallback compare: same cell, or a string cell with the same characters)
  if (name === 'StringEqualsValue' || name === 'StringEqualsNullable') {
    const a = val('x11'), b = val('x12');
    if (a === null || b === null) { fail('stub:' + name + '-args'); return true; }
    set('x0', 'w', `(${a} === ${b} ? 1 : 0)`); return true;
  }
  // ---- the value in register r as a boolean -> w0 = 0/1
  if ((m = /^ToBoolean(?:\((x\d+)\))?$/.exec(name))) {
    const v = val(m[1] || 'x0');
    if (v === null) { fail('stub:ToBoolean-args'); return true; }
    set('x0', 'w', `(${v} ? 1 : 0)`); return true;
  }
  // ---- truthiness of the value in register r: Z set when falsy
  if ((m = /^ValueIsTruthy\((x\d+)\)$/.exec(name))) {
    const v = val(m[1]);
    if (v === null) { fail('stub:ValueIsTruthy-args'); return true; }
    return flags(`!${v}`);
  }
  // ---- unary operators: x0 -> x0
  if ((m = /^UnaryOperation\.(Negate|Increment|Decrement|BitNot|ToNumeric|AddToEmptyString)(?:\.\w+)?$/.exec(name))) {
    const v = val('x0');
    if (v === null) { fail('stub:UnaryOperation-args'); return true; }
    const num = `(typeof (${v}) === "bigint" ? (${v}) : +(${v}))`;
    const e = { Negate: `-(${v})`, BitNot: `~(${v})`, ToNumeric: num, Increment: `${num} + (typeof (${v}) === "bigint" ? 1n : 1)`,
      Decrement: `${num} - (typeof (${v}) === "bigint" ? 1n : 1)`, AddToEmptyString: `"" + (${v})` }[m[1]];
    set('x0', 'v', `(${e})`); return true;
  }
  // ---- array.push(v): x1 = the array, x2 = v -> x0 = the new length
  if (/^ArrayPush(\.|$)/.test(name)) {
    const a = val('x1'), v = val('x2');
    if (a === null || v === null) { fail('stub:ArrayPush-args'); return true; }
    set('x0', 'v', `${a}.push(${v})`); return true;
  }
  // The host array grows on demand, so the compiler's capacity hint has no visible effect.
  if (name === 'ReserveArrayCapacity') return true;
  // ---- a double in d0 as a JS number in x10 (an unnamed v5 blob entry, raise.mjs INLINE_SIGS)
  if (name === 'BoxNumber.DoubleToX10') {
    const d = F.d0 && F.d0.k === 'rt' ? val('d0') : null;
    if (d === null) { fail('stub:BoxNumber.DoubleToX10-args'); return true; }
    set('x10', 'v', d); return true;
  }
  // ---- o.length: x2 = o (x9 = the access site) -> x0
  if (/^ReadLengthAtSite(\.|$)/.test(name)) {
    const o = val('x2');
    if (o === null) { fail('stub:ReadLengthAtSite-args'); return true; }
    set('x0', 'v', `${o}.length`); return true;
  }
  // ---- o[K] for a constant index K: x0 = o -> x0
  if ((m = /^GetByValAtKnownIndex\.n(\d+)$/.exec(name))) {
    const o = val('x0');
    if (o === null) { fail('stub:GetByValAtKnownIndex-args'); return true; }
    set('x0', 'v', `${o}[${m[1]}]`); return true;
  }
  // ---- o[k]: x0 = o, x1 = k -> x0, every other register kept
  if (/^GetByVal(Cached)?(Cells)?KeepingRegisters(\.|$)/.test(name)) {
    const o = val('x0'), k = val('x1');
    if (o === null || k === null) { fail('stub:GetByVal-args'); return true; }
    set('x0', 'v', `${o}[${k}]`); return true;
  }
  return false;
}
