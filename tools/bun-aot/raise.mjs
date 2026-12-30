// Bun-aware raise: Bun AOT arm64 functions -> JS over real JS values.
//
//   node raise.mjs BIN [--builtins builtins.json] [--out prog.js] [--stats] [--count] [--lib] [--sample K] [--map FILE]
//
// --lib emits `function () { ...; return main; }` (a factory, for benchmarks);
// --sample K raises every K-th function for --stats only (no output);
// --start-module N  start the program with module N (v5 module programs) instead of the one header.entry names
// --reach [N,...] raises only what the entry (and functions N) reach through direct calls and closures,
//   breadth-first, up to --reach-max K functions or --budget SEC seconds; every other function referenced is a
//   body that throws "raise fallback: unraised fN" (add N with --reach N). --progress prints one line per function.
// --no-records ignores the map's function records (stub names only), as for a v5 image: closures from ClosureWords.
// --fnames FILE (fnmatch.mjs match) names the image's Bun JS builtins by their code: they run as the host's builtins.
// --count adds `$C.n += k` per block (k = arm64 instructions in it).
// Control flow is structured (structure.mjs: loops, if/else, labeled blocks; irreducible parts stay a
// switch); --no-structure keeps the `for(;;) switch(pc)` form. Structured bodies declare locals with
// `var` (--let: `let`) and hoist `Math.f` into locals in functions with loops (--no-alias: off);
// --ssa gives each value web of a register its own variable.
//
// Not a per-instruction lifter: registers become JS locals holding real JS
// values (or plain numbers for unboxed int32 / double), compile-time facts
// (constants, the stack pointer, the statics base x26, the instance) are
// tracked symbolically and never reach the output, frames / spills /
// safepoint polls vanish, NaN-box tag tests become typeof tests, and stub
// calls become direct JS operations (call, property get, box a number, make
// a string constant, read a builtin) run by the host engine. Anything a rule
// does not cover becomes `$fb("reason")` (throws if reached) and is counted
// per reason.
//
// Inputs the raise needs besides the image: the build's map file (stub names,
// BUN_JSC_aotMapFilePath at build time), the image's string constants
// (imagetext.mjs) and builtin cells (ProgramTables), and Bun's builtin table
// (builtintable.mjs, from the profile build of the same Bun version).
import fs from 'fs';
import { createRequire, builtinModules } from 'module';
import { Image } from './aotimage.mjs';
import { ImageText } from './imagetext.mjs';
import { decode, format } from './arm64-decode.mjs';
import { stubKind, slotName } from './bunops.mjs';
import { structureFunction, splitWebs, aliasBuiltins } from './structure.mjs';
import { refineStub, stubRule, siteTable, stubEntryReads } from './rules-stubs.mjs';
import { framedDirectCall } from './rules-calls.mjs';
import { HeapRules } from './rules-heap.mjs';
import { guardedEntryLayouts, instanceTablePair, mergeCompressed, privateLayoutSlots, shapeWordPair } from './rules-layout.mjs';
import { moduleRule, moduleStubReads } from './rules-modules.mjs';
import { rtlibRule, rtlibPrelude } from './rules-rtlib.mjs';
import { stropsRule, stropsPrelude } from './rules-strops.mjs';
import { imageRule } from './rules-image.mjs';
import { inlineIdioms, inlineStubReads, inlineStubRule } from './rules-inline.mjs';
import { compressedEmptyLoad, selectEmptyCompressed, typedArrayRange, typedArrayPrelude } from './rules-untyped.mjs';
import { directFunctionCell, preservedSuperBase } from './rules-throws.mjs';
import { moduleTable as bunfsTable } from './bunfs.mjs';
// the environment read once: a process.env read is a call into the host (a property lookup on a
// native object), and the fixpoint's debug switches were read per edge per register
const ENV = { ...process.env };

const M64 = (1n << 64n) - 1n;
const CBR = new Set(['b.eq', 'b.ne', 'b.hs', 'b.lo', 'b.mi', 'b.pl', 'b.vs', 'b.vc', 'b.hi', 'b.ls', 'b.ge', 'b.lt', 'b.gt', 'b.le', 'b.cs', 'b.cc', 'cbz', 'cbnz', 'tbz', 'tbnz']);
const CALLEE_SAVED = new Set(['x19', 'x20', 'x21', 'x22', 'x23', 'x24', 'x25', 'x26', 'x27', 'x28', 'x29', 'x30', 'd8', 'd9', 'd10', 'd11', 'd12', 'd13', 'd14', 'd15']);

/** ProgramTables.builtinCells(): encoded BuiltinCellKey per cell number (kind << 24 | BuiltinID) */
export function builtinCells(img) {
  const pt = img.desc.programTables;
  if (!pt) return [];
  const [a] = img.sections.ProgramTables, base = img.off + a;
  if (img.u32(base) !== pt.magic) return [];
  const r = base + pt.ranges + 8 * pt.builtinCellsIndex;
  const off = img.u32(r), n = img.u32(r + 4);
  return Array.from({ length: n }, (_, k) => img.u32(base + off + 4 * k));
}

/** one ProgramTables range: byte offset (from the image) and element count, or null */
export function programTable(img, index) {
  const pt = img.desc.programTables;
  if (!pt || index === undefined) return null;
  const [a] = img.sections.ProgramTables, base = img.off + a;
  if (img.u32(base) !== pt.magic) return null;
  const r = base + pt.ranges + 8 * index;
  return { at: base + img.u32(r), n: img.u32(r + 4) };
}

/** Named imports from Node builtin modules (`import { isAbsolute } from "node:path"`): the loader fills one static
 *  word per binding before any code runs. Descriptor programTables.builtinImports: range `bindings` = 8-byte
 *  elements (flags << 24 | identifier, static offset), range `statics` = 12-byte rows (owner, static offset, size)
 *  that split them into one run per imported module; the runs come in Bun's builtin-module order (its
 *  src/js/node file names, `/` -> `.`: fs.promises before fs, path.posix before path). The image does not name
 *  the module of a run, so each run gets the module, in that order, whose host exports hold its names
 *  (best total fit, ties to the earliest: a lone `readFile` run before an fs run is fs/promises). Static offsets
 *  count from x26 - base; base is fitted from the code (fitStaticBase). Returns Map(x26 offset -> {module, name}) or null. */
export function builtinImportStatics(img, text, hostExports) {
  const bi = img.desc.programTables && img.desc.programTables.builtinImports;
  const B = bi && programTable(img, bi.bindings), R = bi && programTable(img, bi.statics);
  if (!B || !R || !B.n || !text) return null;
  const binds = [];
  for (let k = 0; k < B.n; k++) { const w = img.u32(B.at + 8 * k), nm = text.identifier(w & 0xffffff); if (nm === null) return null; binds.push({ name: nm, s: img.u32(B.at + 8 * k + 4) }); }
  const lo = Math.min(...binds.map((x) => x.s)), hi = Math.max(...binds.map((x) => x.s)) + 8;
  const runs = [];
  for (let k = 0; k < R.n; k++) {
    const s = img.u32(R.at + 12 * k + 4), z = img.u32(R.at + 12 * k + 8);
    if (s >= lo && s < hi) runs.push(binds.filter((x) => x.s >= s && x.s < s + z));
  }
  if (!runs.length) return null;
  // module per run: increasing key, best fit
  const mods = Object.keys(hostExports).map((m) => ({ m, key: m.replace(/\//g, '.') + '.ts', ex: hostExports[m] })).sort((x, y) => (x.key < y.key ? -1 : 1));
  // a subpath module (path/posix, fs/promises) only where the order needs it: a lone path run is node:path
  const score = (r, md) => r.filter((x) => md.ex.has(x.name)).length / r.length - (md.m.includes('/') ? 1e-3 : 0);
  const G = runs.length, M = mods.length, NEG = -1e9;
  const best = Array.from({ length: G + 1 }, () => new Float64Array(M + 1).fill(NEG));   // best[g][m]: runs g.. with modules m..
  for (let m = 0; m <= M; m++) best[G][m] = 0;
  for (let g = G - 1; g >= 0; g--) for (let m = M - 1; m >= 0; m--) {
    const sc = score(runs[g], mods[m]), take = sc >= 0.5 && best[g + 1][m + 1] > NEG ? sc + best[g + 1][m + 1] : NEG;
    best[g][m] = Math.max(take, best[g][m + 1]);
  }
  if (best[0][0] <= NEG) return null;
  const out = new Map(), base = fitStaticBase(img, binds.map((x) => x.s));
  if (base === null) return null;
  img.fittedStaticBase = base;
  for (let g = 0, m = 0; g < G; g++) {
    while (!(score(runs[g], mods[m]) >= 0.5 && best[g + 1][m + 1] > NEG && Math.abs(score(runs[g], mods[m]) + best[g + 1][m + 1] - best[g][m]) < 1e-12)) m++;
    for (const x of runs[g]) out.set(x.s - base, { module: mods[m].m, name: x.name });
    m++;
  }
  // bindings no static row covers (2.1.339: buffer, string_decoder, util/types, process): one at a time, staying
  // in the current module while it exports the name in sorted order, else the next module in order that exports
  // it, else the first one (process is no file module: it sorts last)
  let cur = -1, prev = null;
  for (const x of binds) {
    if (out.has(x.s - base)) continue;
    let m = cur >= 0 && mods[cur].ex.has(x.name) && prev !== null && x.name > prev ? cur : -1;
    for (let k = cur + 1; m < 0 && k < M; k++) if (mods[k].ex.has(x.name)) m = k;
    for (let k = 0; m < 0 && k < M; k++) if (mods[k].ex.has(x.name)) m = k;
    if (m < 0) continue;
    out.set(x.s - base, { module: mods[m].m, name: x.name }); cur = m; prev = x.name;
  }
  return out;
}

/** x26-relative static words the code loads / stores (`sub xN, x26, #P, lsl #12` then `ldr|str xM, [xN, #d]`),
 *  and the page-aligned base that, with `offs` counted from x26 - base, puts no binding on a stored word and the
 *  most on words loaded into x10 (the callee register of the call stubs: imports are mostly functions), then the
 *  most on loaded words (statics are dense: plain loads alone fit many bases; 2.1.339: 181 vs at most 4) */
function fitStaticBase(img, offs) {
  const ld = new Set(), ld10 = new Set(), stw = new Set();
  for (let a = 0; a + 12 <= img.codeSize; a += 4) {
    const w = img.word(a);
    if ((w & 0xffc003e0) >>> 0 !== (0xd1400000 | (26 << 5)) >>> 0) continue;
    const rd = w & 31, P = ((w >>> 10) & 0xfff) * 4096;
    for (let j = 1; j <= 2; j++) {
      const u = img.word(a + 4 * j), rn = (u >>> 5) & 31, o = ((u >>> 10) & 0xfff) * 8 - P, op = (u & 0xffc00000) >>> 0;
      if (rn !== rd) continue;
      if (op === 0xf9400000) { ld.add(o); if ((u & 31) === 10) ld10.add(o); }
      else if (op === 0xf9000000) stw.add(o);
      break;
    }
  }
  let best = null, bc = -1, bl = -1;
  const span = Math.max(...offs) + 8;
  for (let base = Math.ceil(span / 4096) * 4096; base <= 0x1000000; base += 4096) {
    let c = 0, l = 0, bad = false;
    for (const o of offs) { if (stw.has(o - base)) { bad = true; break; } if (ld10.has(o - base)) c++; if (ld.has(o - base)) l++; }
    if (!bad && (c > bc || (c === bc && l > bl))) { bc = c; bl = l; best = base; }
  }
  return bc > 0 ? best : null;
}

/** unsigned 32-bit remainder by a constant, as the compiler emits it (magic-number quotient, then
 *  x - q * c): `q = Math.floor((x >>> 0) / c); r = (x - Math.imul((q | 0), c)) | 0;` becomes
 *  `r = ((x >>> 0) % c) | 0;` (one op instead of five on QuickJS), and the quotient line goes when
 *  q is written again before it is read in the same block */
export function fuseDivRem(lines) {
  const out = lines.slice();
  for (let k = 0; k + 1 < out.length; k++) {
    const a = /^(\s*)(\w+) = Math\.floor\(\((\w+) >>> 0\) \/ (\d+)\);$/.exec(out[k]);
    if (!a) continue;
    const [, ind, q, x, c] = a;
    const b = new RegExp(`^(\\s*)(\\w+) = \\(${x} - Math\\.imul\\(\\(${q} \\| 0\\), ${c}\\)\\) \\| 0;$`).exec(out[k + 1]);
    if (!b || +c >= 2 ** 31) continue;
    out[k + 1] = `${b[1]}${b[2]} = ((${x} >>> 0) % ${c}) | 0;`;
    const re = new RegExp(`\\b${q}\\b`);
    let dead = false;
    for (let j = k + 2; j < out.length; j++) {
      const t = out[j].trim();
      if (t.startsWith('}') || t.endsWith('{') || /^\w+:/.test(t)) break;          // block edge: keep it
      if (!re.test(t)) continue;
      const w = new RegExp(`^${q} = (.*);$`).exec(t);
      dead = !!w && !re.test(w[1]);
      break;
    }
    if (dead) { out.splice(k, 1); k--; }
  }
  return out;
}

/** JSValue constant (raw 64-bit NaN-box) -> JS source text, or null */
function jsConst(v, desc) {
  const t = { undefined: 0xa, null: 2, false: 6, true: 7, numberTag: desc.jsvalue.numberTag };
  if (v === BigInt(t.undefined)) return 'undefined';
  if (v === BigInt(t.null)) return 'null';
  if (v === BigInt(t.false)) return 'false';
  if (v === BigInt(t.true)) return 'true';
  const NT = BigInt(t.numberTag);
  if ((v & NT) === NT) { const i = Number(BigInt.asIntN(32, v & 0xffffffffn)); return String(i); }
  if (v & NT) { const b = new DataView(new ArrayBuffer(8)); b.setBigUint64(0, (v - (1n << 49n)) & M64); return numText(b.getFloat64(0)); }
  return null;
}
// a builtin-method form (v5 blob) -> the method it does, where the form's name does not say it; and arities
const BUILTIN_FORM_METHOD = { MapGet: 'get', MapSet: 'set', MapHas: 'has', MapDelete: 'delete', SetAdd: 'add', SetHas: 'has', SetDelete: 'delete',
  WeakMapGet: 'get', WeakMapSet: 'set', WeakMapHas: 'has', StringReplaceRegExpMayNotMatch: 'replace', StringReplaceRegExp: 'replace' };
const BUILTIN_METHOD_ARITY = { get: 1, set: 2, has: 1, delete: 1, add: 1, replace: 2 };
// unnamed v5 blob entries recognized by their first instructions (labels left out): name -> code
const INLINE_SIGS = [
  // (a pattern ending in '#' matches any immediate)
  // the register-free string constant (x9 = its number, the string in x0: the cached cell, else the slow path);
  // v5's CreateConstant.String(xN) entries call it with x9 = xN. The canary map names the same body
  // CreateConstant.String; its cache offset is a single mov there, mov + movk in v5
  ['CreateConstant.String', ['mov w12,w9', 'add x11,x26,x12', 'mov x17,#', 'movk x17,#', 'ldr w0,', 'cbz w0', 'add x0,x25,x0', 'ret ']],
  // d0 -> x10 as a JS number: an int32 when d0 is integral (and not -0), else the boxed double
  // d0 -> the string of the number in x0: integral (not -0) to IntegerToString(x11), else the runtime call
  // (a template literal's number part; 2.1.339 f1950)
  ['DoubleToString', ['fcvtns w11,d0', 'scvtf d31,w11', 'fcmp d0,d31', 'b.ne ', 'cbnz w11', 'fmov x17,d0', 'tbnz x17,#63', 'sxtw x11,w11', 'b ']],
  // a store into a global binding by number (x1 = binding number, x2 = the value; every register kept): its cached
  // record (3 words a binding, [x26 + 0x2540]) when the global object's structure matches, else the runtime
  // (2.1.339 f2161: `globalThis.x ?? (globalThis.x = {...})`; the canary names this PutByIdOnce on the global object)
  ['PutGlobalBinding.ByNumber', ['add x10,x1,x1', 'ldr x11,', 'add x10,x11,x10', 'ldur x14,', 'ldur w11,', 'ldur w17,', 'cmp w11,w17', 'b.ne ']],
  ['BoxNumber.DoubleToX10', ['fcvtns w10,d0', 'scvtf d31,w10', 'fcmp d0,d31', 'b.ne ', 'cbnz w10', 'fmov x17,d0', 'tbnz x17,#63', 'add x10,x27,w10', 'ret ']],
  // v5 only: the PutById fast path entered mid-blob (x0 = object, x1 = value, w9 = identifier): a cell
  // test, the field-table row of the structure, column = the name, then the slot store
  // v5 only: `collection.has(key)` (x8 = Map / Set, x0 = key; x0 = true / false), entered at its string-key test:
  // the canary's MapHas.String after a JSType == String check, the same hash-table probe (index byte, 0x8080
  // flags); the found path must return true (checked below) so a get / add with the same probe is not taken
  ['MapHas.AnyValue', ['tst x0,x28', 'b.ne ', 'ldurb w17,', 'cmp w17,#2', 'b.ne ', 'ldur x9,', 'tbnz w9,#0', 'ldur w13,', 'lsr w13,w13,#8', 'cbz w13', 'ldur x11,', 'cbz x11', 'ldur w17,', 'mov w16,#32896', 'tst w17,w16', 'b.ne '], 'foundReturnsTrue'],
  // v5 only: `map.get(key)` (x8 = Map, x0 = key; x0 = the value): the canary's MapGet.AnyValue, which first
  // compares key, map and the table against the entry a MapHas hit cached in statics
  // v5 only: `set.add(key)` / `map.set(key, value)` with a string key (x8 = the collection, x0 = key, x1 = value):
  // the canary's SetAdd.String / MapSet.String (the same probe as MapHas, past the JSType test). Told apart by the
  // probe's hit: `mov x0, x8; ret` (add: the set back) or a store of x1 (set: the value into the entry)
  ['SetAdd.String', ['tst x0,x28', 'b.ne ', 'ldur x9,', 'tbnz w9,#0', 'ldur w13,', 'lsr w13,w13,#8', 'cbz w13', 'ldur x11,', 'cbz x11'], 'foundReturnsCollection'],
  ['MapSet.String', ['tst x0,x28', 'b.ne ', 'ldur x9,', 'tbnz w9,#0', 'ldur w13,', 'lsr w13,w13,#8', 'cbz w13', 'ldur x11,', 'cbz x11'], 'foundStoresValue'],
  ['SetAdd.AnyValue', ['tst x0,x28', 'b.ne ', 'ldurb w17,', 'cmp w17,#2', 'b.ne ', 'ldur x9,', 'tbnz w9,#0', 'ldur w13,', 'lsr w13,w13,#8', 'cbz w13'], 'foundReturnsCollection'],
  ['MapSet.AnyValue', ['tst x0,x28', 'b.ne ', 'ldurb w17,', 'cmp w17,#2', 'b.ne ', 'ldur x9,', 'tbnz w9,#0', 'ldur w13,', 'lsr w13,w13,#8', 'cbz w13'], 'foundStoresValue'],
  // the same with a cell key (an object / symbol: the pointer hashed by a multiply)
  ['SetAdd.Cell', ['ldr x13,', 'mul x9,x0,x13', 'umulh x13,x0,x13', 'eor x13,x13,x9', 'and w13,w13,#16777215', 'ldur x11,', 'cbz x11'], 'foundReturnsCollection'],
  ['MapSet.Cell', ['ldr x13,', 'mul x9,x0,x13', 'umulh x13,x0,x13', 'eor x13,x13,x9', 'and w13,w13,#16777215', 'ldur x11,', 'cbz x11'], 'foundStoresValue'],
  // v5 only: a bitwise operator's int32 fast path (x0 op x1; x0 = the int32 result): each operand to an int32
  // (an int32 as is, an integral double through fcvtzs, a boolean 0 / 1), the operator on w9 / w10, the result
  // boxed (`add x0, x27, w11, uxtw`); the operator names it (int32Op)
  // v5 only: an untyped arithmetic body that tests both operands for numbers, then does the op on doubles
  // (`fsub d0, d0, d1` at +0x30; 2.1.339 f2014, a subtraction): BinaryOperation.<op of that instruction>
  ['BinaryOperation.Double', ['tst x0,x27', 'b.eq ', 'tst x1,x27', 'b.eq ', 'cmp x0,x27', 'b.hs ', 'cmp x1,x27', 'b.hs ', 'add x0,x27,x0', 'fmov d0,x0', 'add x1,x27,x1', 'fmov d1,x1'], 'fpOp'],
  ['BinaryOperation.Int32', ['mov x9,x0', 'cmp x0,x27', 'b.hs ', 'tst x0,x27', 'b.eq ', 'add x11,x27,x0', 'fmov d0,x11', 'fcvtzs x9,d0'], 'int32Op'],
  // v5 only: `re.test(s)` (x1 = RegExp, x2 = string; w0 = 0 / 1): the canary's RegExpMatch.Boolean. Its Array and
  // BoxedBoolean siblings start the same (the string's impl, the regexp's lastIndex); this one returns 0 / 1
  ['RegExpMatch.Boolean', ['ldur x10,', 'tbnz w10,#0', 'ldur x0,', 'ldur w13,', 'ldur x9,', 'tst x9,x27', 'b.eq ', 'ldur x11,', 'and x11,x11,#18446744073709551608', 'ldurh w12,', 'mov w16,#130', 'tst w12,w16'], 'returnsZeroOne'],
  // the Array sibling (`re.exec(s)`: the match array, or null = `mov x0, #2; ret`; 2.1.339 f1981)
  ['RegExpMatch.Array', ['ldur x10,', 'tbnz w10,#0', 'ldur x0,', 'ldur w13,', 'ldur x9,', 'tst x9,x27', 'b.eq ', 'ldur x11,', 'and x11,x11,#18446744073709551608', 'ldurh w12,', 'mov w16,#130', 'tst w12,w16'], 'returnsNull'],
  // v5 only: `v instanceof C` with C a global binding (x0 = v, w1 = its binding number; w0 = 0 / 1): the binding's
  // cached value (3 words a binding, [x26+0x2540]), else the GetGlobalBinding slow path, then the InstanceOf body
  ['InstanceOf.GlobalBinding', ['mov w11,w1', 'add x12,x11,x11', 'ldr x1,', 'ldr x1,', 'cbz x1', 'b ']],
  ['MapGet.AnyValue', ['ldr x17,', 'cmp x0,x17', 'b.ne ', 'ldr x17,', 'cmp x8,x17', 'b.ne ', 'ldur x13,']],
  // v5 only: `delete o.name` in strict code (x0 = object, x1 = identifier; w0 = 1, a failure throws): the canary's
  // DeleteByIdCached.Strict. The identifier's row in the id table, else a probe of the hashed id table, then a
  // structure-transition cache; the hit clears the slot (checked below) so a get with the same probe is not taken
  ['DeleteByIdCached.Strict', ['tst x0,x28', 'b.ne ', 'add x10,x1,x1', 'ldr x16,', 'add x10,x16,x10', 'ldur w17,', 'cbnz w17', 'ldr x10,', 'ldur w16,', 'ldur x10,', 'and w16,w16,w1', 'lsl w16,w16,#1'], 'clearsSlotReturnsOne'],
  // v5 only: `s.includes(t)` (x8 = receiver, x0 = argument; x0 = JS boolean): both strings (JSType 2), 8-bit,
  // the argument at least 2 long and at most 32 shorter: a scan for its first two bytes, `mov w0, #6` (false) when
  // none matches, else the full search; the other cases go to the generic call (2.1.339 f146)
  ['StringIncludes', ['tst x8,x28', 'b.ne ', 'ldurb w17,', 'cmp w17,#2', 'b.ne ', 'tst x0,x28', 'b.ne ', 'ldurb w17,', 'cmp w17,#2', 'b.ne ', 'ldur x1,', 'ldur x2,', 'tbnz w1,#0', 'tbnz w2,#0', 'ldur w3,', 'ldur w9,', 'cmp w3,#2', 'b.lo ', 'cmp w3,w9', 'b.hi ']],
  ['PutById', ['tst x0,x28', 'b.ne ', 'ldursw x11,', 'tst w11,w11', 'b.pl ', 'orr x11,x11,#8388608', 'ldr x12,', 'ldr w11,', 'add w11,w11,w9', 'ldr x13,', 'mov x17,#1', 'add x17,x17,x11', 'ldrb w17,', 'tbz w17,#7']],
];
const numText = (x) => (Object.is(x, -0) ? '-0' : Number.isNaN(x) ? 'NaN' : x === Infinity ? 'Infinity' : x === -Infinity ? '-Infinity' : String(x));
const f64bits = (v) => { const b = new DataView(new ArrayBuffer(8)); b.setBigUint64(0, v & M64); return b.getFloat64(0); };

const rk = (o) => {
  if (!o || o.t !== 'reg') return null;
  if (o.k === 'sp' || o.k === 'wsp') return 'sp';
  if (o.k === 'xzr' || o.k === 'wzr') return 'zr';
  if ('bhsdqv'.includes(o.k)) return 'd' + o.i;
  return 'x' + o.i;
};
/** shift of an immediate operand: the decoder gives a number (lsl amount) */
const immShift = (op) => (typeof op.shift === 'number' ? op.shift : op.shift === 'lsl' ? op.amt : 0);
const isW = (o) => o && o.t === 'reg' && (o.k === 'w' || o.k === 'wzr' || o.k === 'wsp');
const isS = (o) => o && o.t === 'reg' && o.k === 's';

// facts: {k:'c', v:BigInt} raw constant | {k:'sp', off} | {k:'st', off} statics (x26+off) | {k:'inst'} |
//        {k:'stop'} status register after a host call (always "no stop") | {k:'jt', of} cell type byte of a value |
//        {k:'jm', of, c} JSValue bits minus c | {k:'rt', t} runtime value in the local (t: 'i' int, 'f' double, 'v' JS value)
const RT = (t) => ({ k: 'rt', t });
// a register's fact kept in a frame slot it is spilled to: the value kind and what is known of the object
// (its shape, a collection, a string), not the facts that name another register or a local's expression
const meetStatic = (a, b) => a && b ? { t: 'v', shape: a.shape === b.shape ? a.shape : undefined, coll: a.coll && b.coll } : null;
const meetReturn = (a, b) => {
  if (!a || !b || a.t !== b.t) return null;
  if (!a.immediate && !b.immediate && a.guardedShape === undefined && b.guardedShape === undefined) {
    return { t: a.t, shape: a.shape === b.shape ? a.shape : undefined };
  }
  if (a.immediate && b.immediate) return a;
  const shapes = [a, b].filter((f) => !f.immediate).map((f) => f.guardedShape ?? f.shape);
  return typeof shapes[0] === 'number' && shapes.every((s) => s === shapes[0])
    ? { t: 'v', guardedShape: shapes[0] } : null;
};
const spillFact = (f) => { if (!f) return RT('?'); const r = RT(f.t); for (const k of ['shape', 'coll', 'isStr', 'str', 'callee', 'cptr', 'deferredMethod', 'ta', 'gs', 'big', 'optionalDouble', 'directDescriptors']) if (f[k] !== undefined) r[k] = f[k]; return r; };
const spSlot = (off) => `s${off < 0 ? 'm' + -off : off}`;

/** argument registers a stub rule reads that the caller may never write itself (it passes them through) */
function stubReads(name) {
  if (/^AwaitBySavingFrame\.(Value|Resolution|ValueInModuleBody)$/.test(name)) return ['x1'];
  if (name === 'NewArrayFromBuffer') return ['x9', 'x14'];   // a generic entry's rest parameter: the argument count
  return moduleStubReads(name);
}

/** BoxedCallForm (AOT_FORMS_OF_BOXED_CALLS) -> the builtin it calls: {path} for $B(path).call(this, ...), or {getter} */
const BOXED_STATIC = { ArrayIsArray: 'Array.isArray', IsNaN: 'isNaN', JSONStringify: 'JSON.stringify', MathMax: 'Math.max', MathMin: 'Math.min',
  ObjectFreeze: 'Object.freeze', ObjectGetPrototypeOf: 'Object.getPrototypeOf', ObjectIs: 'Object.is', ObjectIsExtensible: 'Object.isExtensible',
  ObjectIsFrozen: 'Object.isFrozen', ObjectIsSealed: 'Object.isSealed', ObjectSetPrototypeOf: 'Object.setPrototypeOf', PromiseResolve: 'Promise.resolve',
  ObjectHasOwnProperty: 'Object.prototype.hasOwnProperty', FunctionBind: 'Function.prototype.bind' };
const BOXED_GETTER = { MapSize: 'size', SetSize: 'size', TypedArrayLength: 'length' };
function boxedBuiltin(form) {
  if (BOXED_STATIC[form]) return { path: BOXED_STATIC[form] };
  if (BOXED_GETTER[form]) return { getter: BOXED_GETTER[form] };
  const m = /^(WeakMap|WeakSet|Map|Set|Array|String|DataView|Date|RegExp|Promise)(\w+)$/.exec(form);
  return m ? { path: `${m[1]}.prototype.${m[2][0].toLowerCase()}${m[2].slice(1)}` } : null;
}
// same(a, b): the two facts' JSON texts (BigInts as strings) are equal. Compared structurally, without
// building the texts (the fixpoint's meet called the stringify version on every register of every edge:
// half the raise time). Mirrors JSON.stringify: key order counts, undefined / function members are left out
// of objects and are null in arrays, NaN and the infinities are null, a BigInt is its decimal string
const jsonAtom = (v) => (typeof v === 'bigint' ? v.toString() : typeof v === 'number' && !Number.isFinite(v) ? null : v);
const jsonSkip = (v) => v === undefined || typeof v === 'function' || typeof v === 'symbol';
function same(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    if (jsonSkip(a) || jsonSkip(b)) return jsonSkip(a) && jsonSkip(b);
    if ((a !== null && typeof a === 'object') || (b !== null && typeof b === 'object')) return false;
    return jsonAtom(a) === jsonAtom(b);
  }
  if (typeof a.toJSON === 'function' || typeof b.toJSON === 'function') return JSON.stringify(a, (k, v) => (typeof v === 'bigint' ? v.toString() : v)) === JSON.stringify(b, (k, v) => (typeof v === 'bigint' ? v.toString() : v));
  const aa = Array.isArray(a);
  if (aa !== Array.isArray(b)) return false;
  if (aa) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) { const x = jsonSkip(a[i]) ? null : a[i], y = jsonSkip(b[i]) ? null : b[i]; if (!same(x, y)) return false; }
    return true;
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  let i = 0, j = 0;
  for (;;) {
    while (i < ka.length && jsonSkip(a[ka[i]])) i++;
    while (j < kb.length && jsonSkip(b[kb[j]])) j++;
    if (i === ka.length || j === kb.length) return i === ka.length && j === kb.length;
    if (ka[i] !== kb[j] || !same(a[ka[i]], b[kb[j]])) return false;
    i++; j++;
  }
}

export class Raiser {
  constructor(img, builtins, opts = {}) {
    this.opts = opts;
    this.img = img; this.desc = img.desc;
    this.capShapes = new Map(); this.capAsked = new Set();   // closure unit:id:capture -> scope-cell shape; closures that asked first
    this.heap = new HeapRules(this);   // rules-heap.mjs: heap / tag / NaN-box / tail-call rules
    // --sample (statistics only) never reads string text: constants stay opaque K[i] slots
    this.text = opts.sample ? null : new ImageText(img);
    // --sample: identifiers are checked by number and kind only (a placeholder name, no text read)
    this.idCheck = opts.sample && img.desc.header.numbers ? new ImageText(img) : null;
    this.cells = builtinCells(img);
    this.builtins = builtins;
    this.map = img.map;
    this.starts = Array.from(img.starts());
    this.startSet = new Map(this.starts.map((s, i) => [s, i]));
    this.stats = { insIn: 0, opsOut: 0, functions: 0, raised: 0, fallbacks: {}, perFn: [] };
    this.functionStats = new Map();
    this.consts = new Map();   // string constant number -> index in K
    this.K = [];
    this.summ = new Map();     // fn index -> {use:Set, def:Set}
    // per-function map records (name, FunctionID, CodeRole, source file); Bun's own JS builtins are
    // not raised: a call to one becomes a call of the host engine's builtin
    this.rec = (f) => (this.map && this.map.functions[f]) || (this.fnRecs && this.fnRecs.get(f)) || null;
    this.hostFns = new Map();  // fn index -> host path (or null: Bun-internal, no host equivalent)
    const jb = this.desc.jsBuiltins;
    if (jb) this.starts.forEach((_, f) => { const r = this.rec(f); if (r && r.source && r.source.startsWith(jb.sourcePrefix)) this.hostFns.set(f, this.hostPath(r, jb)); });
    // Bun's Node-compat modules (internal:*, node:*): the host's Node layer (require(module).name)
    const hm = this.desc.hostModules;
    this.hostModuleFns = new Set();
    this.hostBodyFns = new Set();
    this.hostRestFns = new Set();
    // a static Object function's Body (Object.fromEntries after a map(), canary m20-fromentries, 2.1.339 f2177):
    // no this, its arguments from x0 (the host-module Body convention)
    const staticBody = (r) => r && r.kind === 'Body' && /\/ObjectConstructor\.ts$/.test(r.source || '');
    if (jb) this.hostFns.forEach((_, f) => { if (staticBody(this.rec(f))) this.hostBodyFns.add(f); });
    if (hm) this.starts.forEach((_, f) => {
      const r = this.rec(f);
      if (!r || !r.source || !hm.prefixes.some((p) => r.source.startsWith(p))) return;
      const key = `${r.source}:${r.name}`, mod = hm.modules[r.source];
      // a module function's Body called directly (no generic entry: its arguments from x0, no this)
      // with a generic entry the Body takes this in x0 and the arguments from x1 (callHost's convention); a rest
      // parameter arrives as one array (the generic entry builds it: NewArrayFromBuffer) and is spread back
      const bodyKind = ['Body', 'ParameterGuard', 'SlowBody'].includes(r.kind);
      let gi = bodyKind ? this.map.functions.findIndex((q) => q && q.id === r.id && q.kind === 'GenericCallEntry') : -1;
      // a generic entry that only throws (child_process.spawn: a frame, then ThrowAtSite) never reaches the
      // Body, so it says nothing about the Body's convention: the Body takes its arguments from x0
      if (gi >= 0 && this.map.functions[gi].size <= 16 && this.callsStub(gi, /^ThrowAtSite/)) gi = -1;
      const body = r.kind === 'Body' && gi < 0;
      if (body) this.hostBodyFns.add(f);
      if (gi >= 0 && this.callsStub(gi, /^NewArrayFromBuffer/)) this.hostRestFns.add(f);
      this.hostFns.set(f, key in hm.names ? hm.names[key] : mod && r.name && (r.kind === 'GenericCallEntry' || bodyKind) ? `@${mod}.${r.name}` : null);
      this.hostModuleFns.add(f);
    });
    // closure number (FunctionID) -> index of its GenericCallEntry
    this.closureEntry = new Map();
    if (this.map) this.map.functions.forEach((r, f) => { if (r.kind === 'GenericCallEntry' && !this.hostFns.has(f)) this.closureEntry.set(r.id, f); });
    // an image with no function records (a v5 image: stubmatch names its stubs only): closure number k is
    // ClosureWords entry k, whose low word is its entry's code offset / 4 (checked against the map on the
    // corpus: 818 of 823 program closures enter at that offset; the other 5 at a ParameterGuard, whose Body
    // follows it). An entry inside a function (a ParameterGuard's inner entry) enters the next function.
    this.noRecords = !this.map || !this.map.functions.length || !!opts.noRecords;
    this.cwEntries = new Set();
    if (this.noRecords) {
      if (this.map && opts.noRecords) { this.map.functions = []; this.hostFns.clear(); this.hostModuleFns.clear(); this.closureEntry.clear(); }
      const cw = img.sections.ClosureWords;
      for (let k = 1; cw && 8 * k + 8 <= cw[1]; k++) {
        const o = img.u32(img.off + cw[0] + 8 * k) * 4;
        let g = this.startSet.get(o);
        if (g === undefined) { const h = img.functionAt(o); if (h < 0 || h + 1 >= this.starts.length) continue; g = h + 1; this.stats.closureMidEntries = (this.stats.closureMidEntries || 0) + 1; }
        this.closureEntry.set(k, g); this.cwEntries.add(g);
      }
    }
    // --fnames (fnmatch.mjs match): Bun JS builtins of an image with no records, named by their code; they run
    // as the host's builtin like a mapped image's (a direct call of filter's Body: x0 = this, x1 = callback)
    this.fnRecs = new Map();
    if (opts.fnames && jb) {
      for (const [f, m] of Object.entries(JSON.parse(fs.readFileSync(opts.fnames, 'utf8')).functions || {})) {
        const r = { index: +f, name: m.name, kind: m.kind, source: m.source, matched: m.how }, hp = this.hostPath(r, jb);
        // only builtins the host has (Array.prototype.filter); internal helpers (openIterator, mapFrom) are raised
        if (!hp || (hp[0] !== '%' && hp[0] !== '=' && hp[0] !== '@' && hp.split('.').reduce((o, k) => (o == null ? o : o[k]), globalThis) === undefined)) continue;
        this.fnRecs.set(+f, r);
        this.hostFns.set(+f, hp);
        if (staticBody(r)) this.hostBodyFns.add(+f);
      }
      this.closureEntry.forEach((g, k) => { if (this.fnRecs.has(g)) this.closureEntry.delete(k); });
      this.stats.namedBuiltins = this.fnRecs.size;
    }
  }

  /** does function f call a stub whose name matches re */
  callsStub(f, re) {
    for (let a = this.starts[f], e = this.img.functionEnd(f); a < e; a += 4) {
      const i = decode(this.img.word(a), a);
      if (i.mnemonic === 'bl' && i.sem && i.sem.br && re.test(this.stubName(i.sem.br.target))) return true;
    }
    return false;
  }

  hostPath(r, jb) {
    const file = r.source.slice(jb.sourcePrefix.length), key = `${file}:${r.name}`;
    if (key in (jb.names || {})) return jb.names[key];
    if (!r.name) return null;
    if (jb.files && jb.files[file]) return `${jb.files[file]}.${r.name}`;
    let m;
    if ((m = /^engine\/(\w+)Prototype\.ts$/.exec(file))) return `${m[1]}.prototype.${r.name}`;
    if ((m = /^engine\/(\w+)Constructor\.ts$/.exec(file))) return `${m[1]}.${r.name}`;
    return null;
  }

  isGenericEntry(f) { const r = this.rec(f); return !!r && r.kind === 'GenericCallEntry'; }
  /** the code a closure-table entry with no generic entry is entered at (its body, called like a generic entry) */
  isClosureEntry(f) { if (this.noRecords) return this.cwEntries.has(f); const r = this.rec(f); return !!r && !!this.map && r.kind !== 'GenericCallEntry' && this.closureTable(r.unit).includes(r.id) && this.closureEntry.get(r.id) === f; }

  /** function index of a Bun JS builtin that code offset t enters (at its start or an inner entry), else -1 */
  hostFnAt(t) {
    if (!this.hostFns.size) return -1;
    const g = this.img.functionAt(t);
    return g >= 0 && this.hostFns.has(g) && t < this.img.functionEnd(g) ? g : -1;
  }

  /** shared body address -> family, from the map's named jump-only thunks (moves, then `b BODY`) */
  bodyFamilies() {
    if (this._bodyFam) return this._bodyFam;
    const M = (this._bodyFam = new Map());
    for (const [a, e] of this.map.targets) {
      for (let x = a, n = 0; n < 4; n++, x += 4) {
        if (this.img.codeFile + x + 4 > this.img.data.length) break;
        const i = decode(this.img.word(x), x);
        if (i.mnemonic === 'b' && i.sem && i.sem.br && typeof i.sem.br.target === 'number') { const T = i.sem.br.target; if (!this.map.target(T)) { const f = e.name.replace(/(\.n\d+|#\w*)$/, ''), c = M.get(T) || new Map(); c.set(f, (c.get(f) || 0) + 1); M.set(T, c); } break; }
        if (!(i.mnemonic === 'mov' || i.mnemonic === 'movz' || i.mnemonic === 'movk' || (i.mnemonic === 'ldr' && i.ops[1] && i.ops[1].t === 'mem') || i.mnemonic === 'ldur')) break;
      }
    }
    // the family most of a body's thunks carry (v5 maps also name some by a neighbour: 388 PutById.Strict and
    // 29 PutByIdAtSite.Strict.n1 into one PutById body), when it is at least 3 in 4
    for (const [T, c] of M) { const tot = [...c.values()].reduce((x, y) => x + y, 0), [f, n] = [...c].sort((x, y) => y[1] - x[1])[0]; M.set(T, n * 4 >= tot * 3 ? f : null); }
    return M;
  }
  boundedBodyFamily(t) {
    let T = null;
    for (let x = t, n = 0; n < 6; n++, x += 4) {
      if (this.img.codeFile + x + 4 > this.img.data.length) return null;
      const i = decode(this.img.word(x), x);
      if (i.mnemonic === 'b' && i.sem && i.sem.br && typeof i.sem.br.target === 'number') { T = i.sem.br.target; break; }
      if (!(i.mnemonic === 'mov' || i.mnemonic === 'movz' || i.mnemonic === 'movk')) return null;
    }
    if (T === null || this.map.target(T)) return null;
    const i0 = decode(this.img.word(T), T), i1 = decode(this.img.word(T + 4), T + 4), i2 = decode(this.img.word(T + 8), T + 8);
    if (!(i0.mnemonic === 'mov' && rk(i0.ops[0]) === 'x16' && i1.mnemonic === 'cmp' && rk(i1.ops[0]) === 'x9' && rk(i1.ops[1]) === 'x16' && /^b\.(ls|lo)$/.test(i2.mnemonic) && i2.sem && i2.sem.br)) return null;
    const f = this.bodyFamilies().get(i2.sem.br.target);
    return f || null;
  }
  stubName(t) {
    if (t < 0 || t + 4 > this.img.codeSize) return 'inline@' + t.toString(16);   // a branch out of the code (data / another image)
    // a lead-in of register moves that falls into a named shared entry (ArrayLiteral.n3 entered 4 bytes
    // early with `mov x3, x0`): the moves are an argument thunk (thunkFacts), the name is the entry's
    if (this.map && !this.map.target(t)) {
      for (let a = t, n = 0; n < 6; n++, a += 4) {
        if (this.img.codeFile + a + 4 > this.img.data.length) break;   // a target past the image (a v5 blob jump)
        const i = decode(this.img.word(a), a);
        // ... or that branches to one (`mov x1, x10; b PutKnownField.Define.n0`, `mov x17, #-0x900;
        // ldr x1, [x29, x17]; b ..`: v5 shares one argument thunk per register / frame slot)
        if (n > 0 && i.mnemonic === 'b' && i.sem && i.sem.br && typeof i.sem.br.target === 'number' && this.map.target(i.sem.br.target)) { const k2 = stubKind(this.img, i.sem.br.target); if (k2.family) return k2.family; }
        if (!(i.mnemonic === 'mov' || i.mnemonic === 'movz' || i.mnemonic === 'movk' || (i.mnemonic === 'ldr' && i.ops[1] && i.ops[1].t === 'mem' && rk(i.ops[1].base) === 'x29'))) break;
        const mt = this.map.target(a + 4);
        if (mt) return stubKind(this.img, a + 4).family;
      }
    }
    // a jump-only thunk into an unnamed body that hands identifiers up to a bound to a named family's shared
    // body (`mov w16, #0xfffe; cmp w9, w16; b.ls BODY`): that family (2.1.339 f1872, PutById through a second
    // body for large identifier numbers)
    if (this.map && !this.map.target(t)) { const fam = this.boundedBodyFamily(t); if (fam) return fam; }
    const wide = this.wideSiteThunk(t);
    if (wide) return wide;
    const k = stubKind(this.img, t);
    // an unnamed argument thunk (`mov x1, x19; mov x2, x22; b E`) into a runtime-table entry: v5 maps name the
    // entry but not the thunk (2.1.339 f98: MapNext)
    if (k.kind !== 'keyed' && this.map && !this.map.target(t)) { const op = this.tailSlotOp(t); if (op) return 'TailCallOperation.Instance->' + op; }
    if (k.kind === 'keyed' && k.family === 'TailCallOperation') { const op = this.tailSlotOp(t); if (op) return 'TailCallOperation.Instance->' + op; }
    if (k.kind === 'keyed') return k.family;
    // a runtime-table slot thunk: the operation from the descriptor's Entry order (x0 = Instance, arguments from x1)
    if (k.kind === 'slot') { const nm = slotName(this.desc, k.slot), pre = k.preserving ? 'CallOperationPreservingRegisters.Slot->' : 'CallOperation.Slot->'; return nm ? pre + nm : 'slot#' + k.slot; }
    return this.inlineSig(t) || this.inlineThunk(t) || this.builtinMethodEntry(t) || 'inline@' + t.toString(16);
  }

  /** a string switch's case table (ValueSwitchCase, x9; canary-free, read from the v5 stub's code): u8 default
   *  index (not a string, or no case), u8 hash mask, u16[mask + 1] bucket offsets from the table (0 = empty); a
   *  bucket is a run of entries `u8 length, u8 case index, length bytes (Latin-1)` ended by length 0 -> {cases, def} */
  switchTable(pc) {
    const d = this.img.data, T = this.img.codeFile + pc;
    if (T < 0 || T + 2 > d.length) return null;
    const def = d[T], mask = d[T + 1], cases = Object.create(null);
    if (((mask + 1) & mask) !== 0) return null;
    for (let b = 0; b <= mask; b++) {
      const off = d[T + 2 + 2 * b] | (d[T + 3 + 2 * b] << 8);
      if (!off) continue;
      for (let e = T + off, n = 0; n < 256 && e < d.length && d[e]; n++) {
        const len = d[e], idx = d[e + 1];
        let str = ''; for (let q = 0; q < len; q++) str += String.fromCharCode(d[e + 2 + q]);
        if (!(str in cases)) cases[str] = idx;
        e += len + 2;
      }
    }
    return { cases: { ...cases }, def };
  }

  /** a number-argument entry just before a function that takes that argument unboxed (2.1.339 f34 -> f36):
   *  `cmp xR, x27; b.hs I; tst xR, #-2^49; b.eq H; add xR, xR, x27; fmov dN, xR; b G; I: scvtf dN, wR; G:`.
   *  A number goes to G with dN = the number; any other value to H (a function start: the generic version)
   *  -> {g, h, r, d} or null */
  numberEntry(t) {
    this._numEntry ||= new Map();
    if (this._numEntry.has(t)) return this._numEntry.get(t);
    let r = null;
    if (t >= 0 && t + 32 <= this.img.codeSize && !this.startSet.has(t)) {
      const i = Array.from({ length: 8 }, (_, k) => decode(this.img.word(t + 4 * k), t + 4 * k)), x = (q) => q.mnemonic + ' ' + q.ops.map((o) => o.t === 'reg' ? rk(o) : o.t === 'imm' ? String(o.v) : '?').join(',');
      const R = i[0].ops[0] && i[0].ops[0].t === 'reg' ? rk(i[0].ops[0]) : null, D = i[5].ops[0] && i[5].ops[0].t === 'reg' ? rk(i[5].ops[0]) : null;
      const g = this.startSet.get(t + 32), h = i[3].sem && i[3].sem.br ? this.startSet.get(i[3].sem.br.target) : undefined;
      if (R && D && /^d\d+$/.test(D) && g !== undefined && h !== undefined && x(i[0]) === `cmp ${R},x27` && i[1].mnemonic === 'b.hs' && i[1].sem.br.target === t + 28
        && i[2].mnemonic === 'tst' && rk(i[2].ops[0]) === R && i[3].mnemonic === 'b.eq' && x(i[4]) === `add ${R},${R},x27` && i[5].mnemonic === 'fmov' && rk(i[5].ops[1]) === R
        && i[6].mnemonic === 'b' && i[6].sem.br.target === t + 32 && i[7].mnemonic === 'scvtf' && rk(i[7].ops[0]) === D && rk(i[7].ops[1]) === R) r = { g, h, r: R, d: D };
    }
    this._numEntry.set(t, r);
    return r;
  }

  /** the x0..x5 the straight-line code before a call at `at` writes (back to the previous call, branch or label,
   *  at most 12 instructions): their count when they are x0..x(n-1) with no gap, else null */
  argsSetBefore(at) {
    if (at === undefined) return null;
    const w = new Set();
    for (let a = at - 4, k = 0; k < 12 && a >= 0; k++, a -= 4) {
      const i = decode(this.img.word(a), a);
      if (i.sem && i.sem.br) break;
      for (const r of (i.sem && i.sem.writes) || []) { const q = /^[xw]([0-5])$/.exec(r); if (q) w.add(+q[1]); }
    }
    for (let n = 0; n <= 6; n++) if (!w.has(n)) return [...w].every((q) => q < n) ? n : null;
    return null;
  }

  /** a v5 blob entry for one builtin method call (receiver x8, arguments x0..): `tst x8, x28` and checks of the
   *  receiver's class, then a jump to the named form (ArraySlice, MapGet.AnyValue) on the fast path. The slow path
   *  names the call: `mov w9, #identifier; b GENERIC` (by name -> CallMethodOfBuiltinClass.FORM.nN#identifier),
   *  or it ends in CallValue with the method value the code read in x10 (by value -> ...ByValue.FORM.nN), maybe
   *  through the next receiver class's entry. 2.1.339 f4: `argv.slice(n)` (x0 = n, tested int32; end 2^32) =
   *  ArraySlice.n1#identifier. Argument count: the x0..x7 the entry reads, at least the method's own arity */
  builtinMethodEntry(t) {
    if (this.map && this.map.target(t)) return null;
    const ins = (a) => decode(this.img.word(a), a), txt = (i) => format(i).replace(/, /g, ',');
    // a target's name from the map or a recognized v5 body (MapGet.AnyValue), never this recognizer again
    const named = (g) => { if (this.map && this.map.target(g)) return stubKind(this.img, g).family; return this.inlineSig(g); };
    if (this.img.codeFile + t + 4 > this.img.data.length) return null;
    // the by-value entry in front of a by-name one (`cbz x10, NAMED`, NAMED = CallMethodOfBuiltinClass.FORM.nN#N):
    // x10 = the method value the code read (a function: called; else the form's fast path), x8 = this, x0.. the
    // arguments -> ...ByValue.FORM.nN (2.1.339 f1737: a string's replaceAll read off the value, then called)
    // (the cbz lands past NAMED's own `cbnz x10, CallValue`)
    { const i0 = ins(t); const g = i0.mnemonic === 'cbz' && rk(i0.ops[0]) === 'x10' && i0.sem && i0.sem.br ? i0.sem.br.target : null;
      const h = g === null || !this.map ? null : this.map.target(g) ? g : this.map.target(g - 4) && ins(g - 4).mnemonic === 'cbnz' ? g - 4 : null;
      if (h !== null) {
      const q = /^CallMethodOfBuiltinClass\.(\w+)\.n(\d+)(#N|#\d+)?$/.exec(this.stubName(h) || '');
      return q ? `CallMethodOfBuiltinClassByValue.${q[1]}.n${q[2]}` : null; } }
    if (txt(ins(t)) !== 'tst x8,x28') return null;
    // a fast path that answers 0 when it cannot (`tst x8, x28; b.ne Z`, Z = `mov x0, #0; ret`): the caller tests
    // `cbz x0` and makes the call itself (2.1.339 f54931, an array's `includes`) -> InlineOrZero, x0 = 0
    { const b1 = ins(t + 4); if (b1.mnemonic === 'b.ne' && b1.sem && b1.sem.br) { const z = b1.sem.br.target;
      if (this.img.codeFile + z + 8 <= this.img.data.length && txt(ins(z)) === 'mov x0,#0' && ins(z + 4).mnemonic === 'ret') return 'InlineOrZero'; } }
    // an entry that does the whole method inline (`argv.includes(s)`: no form, a `ret` before the slow path at
    // the body's end): CallMethodOfBuiltinClass.Inline.nN#identifier, N from the straight-line reads before it
    let form = null, slow = null, n = 0, inline = false, counting = true;
    const written = new Set();
    for (let a = t, k = 0; k < 600 && form === null && (slow === null || a < slow); k++, a += 4) {
      const i = ins(a), m = i.mnemonic;
      if (m === 'b' && i.sem && i.sem.br) { const g = i.sem.br.target; if (slow !== null && g > t && g <= slow) { counting = false; continue; }
        if (!counting) continue;   // inside an inline body: a helper's tail
        form = named(g); if (!form) return null; break; }
      if (/^(b\.|cbn?z|tbn?z)/.test(m) && i.sem && i.sem.br && slow === null) slow = i.sem.br.target;
      if (m === 'ret') { inline = true; counting = false; continue; }
      if (!counting) continue;
      if (m === 'br' || m === 'bl' || m === 'blr') return null;
      for (const r of (i.sem && i.sem.reads) || []) { const q = /^[xw]([0-7])$/.exec(r); if (q && !written.has(+q[1])) n = Math.max(n, +q[1] + 1); }
      for (const r of (i.sem && i.sem.writes) || []) { const q = /^[xw]([0-7])$/.exec(r); if (q) written.add(+q[1]); }
    }
    if (form === null && !inline) return null;
    const fam = form ? form.replace(/\..*$/, '') : 'Inline', meth = form ? BUILTIN_FORM_METHOD[fam] || this.builtinMethodName(fam) : null;
    if ((form && !meth) || slow === null) return null;
    n = Math.max(n, BUILTIN_METHOD_ARITY[meth] || 0);
    // the slow path: a by-name call, or CallValue (the method value in x10), maybe past the next class's checks
    const how = (g, depth) => {
      for (let a = g, k = 0; k < 48; k++, a += 4) {
        if (this.img.codeFile + a + 8 > this.img.data.length) return null;
        const i = ins(a), m = i.mnemonic;
        if (m === 'mov' && rk(i.ops[0]) === 'x9' && i.ops[1].t === 'imm' && ins(a + 4).mnemonic === 'b') return { id: Number(i.ops[1].v) };
        if (m === 'b' || (k === 1 && m === 'b.ne' && txt(ins(g)) === 'tst x8,x28')) {
          const h = i.sem.br.target, nm = named(h);
          if (nm === 'CallValue' || nm === 'CallMethodOfBuiltinClassByValue') return { byValue: true };
          if (m === 'b') return depth < 4 && !nm ? how(h, depth + 1) : null;
          const r = depth < 4 && !nm ? how(h, depth + 1) : null; if (r) return r; continue;
        }
        if (m === 'ret' || m === 'br' || m === 'bl' || m === 'blr') return null;
      }
      return null;
    };
    const w = how(slow, 0);
    if (!w) return null;
    if (!form && (w.id === undefined || this.ident(w.id) === null)) return null;
    if (w.id !== undefined) return !form || this.ident(w.id) === meth || this.idCheck ? `CallMethodOfBuiltinClass.${fam}.n${n}#${w.id}` : null;
    return `CallMethodOfBuiltinClassByValue.${fam}.n${n}`;
  }


  /** a v5 per-site thunk into an unnamed blob body: register / frame-slot loads (`mov x1, x19`, or `mov x17,
   *  #-k; ldr x1, [x29, x17]`, or `mov x1, #imm`), then `b BODY` where INLINE_SIGS names BODY (PutById):
   *  the body's name; thunkFacts reads the loads */
  inlineThunk(t) {
    if (this.map && this.map.target(t)) return null;
    for (let a = t, n = 0; n < 4; n++, a += 4) {
      if (a < 0 || this.img.codeFile + a + 4 > this.img.data.length) return null;
      const i = decode(this.img.word(a), a), m = i.mnemonic;
      // the body a recognized v5 signature, or a stub the map names (GetByValCached: `mov x0, x20; ldr x1, [x29, #-k];
      // b GetByValCached`, 2.1.339 f34)
      if (m === 'b' && i.sem && i.sem.br) { if (n === 0) return null; const g = i.sem.br.target; return this.inlineSig(g) || (this.map && this.map.target(g) && /^GetByVal(Cached)?(Cells)?$/.test(stubKind(this.img, g).family) ? stubKind(this.img, g).family : null); }
      if (m === 'mov' || m === 'movz' || m === 'movk') continue;
      if ((m === 'ldr' || m === 'ldur') && i.ops[1].t === 'mem' && rk(i.ops[1].base) === 'x29') continue;
      return null;
    }
    return null;
  }

  /** a tail-call thunk the map names bare (v5 `TailCallOperation`): argument moves, `b E`, E = `mov x0, x26;
   *  ldur x11, [x26]; ldr x11, [x11, #slot * 8]; br x11` (the instance's runtime table) -> the slot's operation */
  tailSlotOp(t) {
    const ins = (a) => decode(this.img.word(a), a);
    for (let a = t, n = 0; n < 6; n++, a += 4) {
      const i = ins(a);
      // the entry itself, called with the arguments already in place (2.1.339 f23: `mov x1, #24; bl E`)
      const atEntry = n === 0 && i.mnemonic === 'mov' && rk(i.ops[0]) === 'x0' && i.ops[1].t === 'reg' && rk(i.ops[1]) === 'x26';
      if (i.mnemonic === 'b' || atEntry) {
        const e = atEntry ? a : i.sem.br.target, i0 = ins(e), i1 = ins(e + 4), i2 = ins(e + 8), i3 = ins(e + 12);
        if (i0.mnemonic === 'mov' && rk(i0.ops[0]) === 'x0' && rk(i0.ops[1]) === 'x26' && i1.mnemonic === 'ldur' && rk(i1.ops[1].base) === 'x26' && !i1.ops[1].disp
          && i2.mnemonic === 'ldr' && i2.ops[1].t === 'mem' && rk(i2.ops[1].base) === rk(i1.ops[0]) && i3.mnemonic === 'br') return slotName(this.desc, (i2.ops[1].disp || 0) >> 3);
        return null;
      }
      if (!(i.mnemonic === 'mov' || i.mnemonic === 'movz' || i.mnemonic === 'movk')) return null;
    }
    return null;
  }

  /** a per-site thunk the map does not name, `mov w9, #lo; movk w9, #hi, lsl 16; b E`: an identifier past 0xFFFE
   *  (2.1.339: `x.require`, identifier 72432). E is the family's wide entry, `mov w16, #0xfffe; cmp w9, w16;
   *  b.ls BODY` (else a table walk), and BODY is where the family's named narrow thunks (`mov w9, #id; b BODY`)
   *  jump: the thunk takes that family's name (GetById), its identifier read by thunkImm */
  wideSiteThunk(t) {
    if (!this.map || this.map.target(t)) return null;
    const ins = (a) => decode(this.img.word(a), a);
    // the thunk: register moves (the identifier into w9, or only the arguments when the call site set w9 itself:
    // 2.1.339 f86 `mov w9, #0x1a8b; movk w9, #1, lsl 16; bl T`, T = `mov x1, x0; mov x0, x19; b E`), then `b E`
    let a2 = null;
    for (let a = t, n = 0; n < 6; n++, a += 4) {
      const i = ins(a);
      if (i.mnemonic === 'b' && i.sem && i.sem.br && n > 0) { a2 = i; break; }
      if (!/^mov[zkn]?$/.test(i.mnemonic)) return null;
    }
    if (!a2) return null;
    const e = a2.sem.br.target, w0 = ins(e), w1 = ins(e + 4), w2 = ins(e + 8);
    if (!(w0.mnemonic === 'mov' && rk(w0.ops[0]) === 'x16' && Number(w0.ops[1].v) === 0xfffe && w1.mnemonic === 'cmp' && rk(w1.ops[0]) === 'x9' && rk(w1.ops[1]) === 'x16' && w2.mnemonic === 'b.ls')) return null;
    if (!this._siteBodies) {
      this._siteBodies = new Map();
      for (const [off, tg] of this.map.targets) {
        if (off < 0 || this.img.codeFile + off + 8 > this.img.data.length) continue;
        // a named thunk: register moves (w9's identifier, or the arguments when the site sets w9), then `b BODY`
        let b = null;
        for (let a = off, n = 0; n < 6; n++, a += 4) {
          if (this.img.codeFile + a + 4 > this.img.data.length) break;
          const i = ins(a);
          if (i.mnemonic === 'b' && i.sem && i.sem.br && n > 0) { b = i.sem.br.target; break; }
          if (!/^mov[zkn]?$/.test(i.mnemonic)) break;
        }
        if (b !== null) { const prev = this._siteBodies.get(b); this._siteBodies.set(b, prev === undefined || prev === tg.family ? tg.family : null); }
      }
    }
    return this._siteBodies.get(w2.sem.br.target) || null;
  }

  /** a mid-body entry of a v5 stub blob (no name) recognized by its code: INLINE_SIGS name, else null */
  inlineSig(t) {
    if (this._sig && this._sig.has(t)) return this._sig.get(t);
    let name = null;
    for (const [nm, sig, check] of INLINE_SIGS) {
      let ok = true;
      for (let k = 0; k < sig.length && ok; k++) {
        const a = t + 4 * k;
        if (a < 0 || this.img.codeFile + a + 4 > this.img.data.length) { ok = false; break; }
        const i = decode(this.img.word(a), a);
        const txt = i.mnemonic + ' ' + (i.ops || []).filter((o) => o.t !== 'label').map((o) => o.r || (o.t === 'imm' ? '#' + o.v : '')).join(',');
        if (sig[k].endsWith('#') ? !txt.startsWith(sig[k]) : txt !== sig[k]) ok = false;
      }
      if (ok && check === 'foundReturnsTrue' && !this.foundReturnsTrue(t)) ok = false;
      if (ok && check === 'clearsSlotReturnsOne' && !this.clearsSlotReturnsOne(t)) ok = false;
      if (ok && check === 'returnsNull') { const seen = this.returnsSeen(t, 160); ok = seen.has('mov x0,#2') && !seen.has('mov x0,#1') && !seen.has('mov x0,#0') && !seen.has('mov x0,#7'); }
      if (ok && check === 'returnsZeroOne') { const seen = this.returnsSeen(t, 160); ok = seen.has('mov x0,#1') && seen.has('mov x0,#0') && !seen.has('mov x0,#7') && !seen.has('mov x0,#6'); }
      if (ok && (check === 'foundReturnsCollection' || check === 'foundStoresValue')) { const h = this.probeHit(t); ok = !!h && (check === 'foundReturnsCollection' ? h[0] === 'mov x0,x8' && h[1] === 'ret ' : h.slice(0, 8).includes('mov x9,x1')); }
      if (ok && check === 'fpOp') { const i = decode(this.img.word(t + 48), t + 48), op = { fadd: 'Add', fsub: 'Sub', fmul: 'Mul', fdiv: 'Div' }[i.mnemonic]; if (op && i.ops.map((q) => q.r).join(',') === 'd0,d0,d1') { name = 'BinaryOperation.' + op; break; } ok = false; }
      if (ok && check === 'int32Op') { const op = this.int32OpOf(t); if (op) { name = 'BinaryOperation.' + op; break; } ok = false; }
      if (ok) { name = nm; break; }
    }
    (this._sig = this._sig || new Map()).set(t, name);
    return name;
  }

  /** a property delete's hit: `str xzr, [xN, x1, lsl 3]; mov w0, #1; ret` (the slot cleared, true returned) within 160 words */
  clearsSlotReturnsOne(t) {
    const txt = (a) => { const i = decode(this.img.word(a), a); return i.mnemonic + ' ' + (i.ops || []).filter((o) => o.t !== 'label').map((o) => o.r || (o.t === 'imm' ? '#' + o.v : '')).join(','); };
    for (let a = t, n = 0; n < 160 && this.img.codeFile + a + 12 <= this.img.data.length; n++, a += 4)
      if (txt(a) === 'str xzr,' && txt(a + 4) === 'mov w0,#1' && txt(a + 8) === 'ret ') return true;
    return false;
  }

  /** the operator of a bitwise int32 fast path: `OP w11, w9, w10; add x0, x27, w11, uxtw; ret` within 64 words */
  int32OpOf(t) {
    const ops = { orr: 'BitOr', and: 'BitAnd', eor: 'BitXor', lslv: 'LShift', lsl: 'LShift', asrv: 'RShift', asr: 'RShift' };
    for (let a = t, k = 0; k < 64; k++, a += 4) {
      const i = decode(this.img.word(a), a);
      if (i.mnemonic === 'ret') return null;
      if (ops[i.mnemonic] && i.ops.length === 3 && i.ops.map((o) => o.r).join(',') === 'w11,w9,w10') {
        const n = decode(this.img.word(a + 4), a + 4), r = decode(this.img.word(a + 8), a + 8);
        return n.mnemonic === 'add' && n.ops[0].r === 'x0' && n.ops[1].r === 'x27' && r.mnemonic === 'ret' ? ops[i.mnemonic] : null;
      }
    }
    return null;
  }

  /** the instructions right before each `ret` in the first n words from t, as text */
  returnsSeen(t, n) {
    const txt = (a) => { const i = decode(this.img.word(a), a); return i.mnemonic + ' ' + (i.ops || []).filter((o) => o.t !== 'label').map((o) => o.r || (o.t === 'imm' ? '#' + o.v : '')).join(','); };
    const out = new Set();
    for (let a = t + 4, k = 1; k < n; k++, a += 4) if (txt(a) === 'ret ') out.add(txt(a - 4));
    return out;
  }

  /** a hash-table probe's hit (`cmp x9, x0; b.eq FOUND`, the stored key against the asked one) returns true:
   *  FOUND reaches `mov x0, #7; ret` (7 = the true JSValue) without another write to x0 */
  foundReturnsTrue(t) {
    const txt = (a) => { const i = decode(this.img.word(a), a); return { i, s: i.mnemonic + ' ' + (i.ops || []).filter((o) => o.t !== 'label').map((o) => o.r || (o.t === 'imm' ? '#' + o.v : '')).join(',') }; };
    for (let a = t, n = 0; n < 80; n++, a += 4) {
      if (txt(a).s !== 'cmp x9,x0') continue;
      const b = txt(a + 4).i;
      if (b.mnemonic !== 'b.eq' || !b.sem || !b.sem.br) return false;
      for (let c = b.sem.br.target, k = 0; k < 16; k++, c += 4) {
        const { i, s } = txt(c);
        if (s === 'mov x0,#7') return txt(c + 4).i.mnemonic === 'ret';
        if (i.mnemonic === 'ret' || /^(ldr|ldur|mov|add|orr) x0,/.test(s)) return false;
      }
      return false;
    }
    return false;
  }

  /** a hash-table probe's hit (`cmp x9, x0; b.eq HIT` within 80 words): HIT's first 16 instructions as text, or null */
  probeHit(t) {
    const txt = (a) => { const i = decode(this.img.word(a), a); return { i, s: i.mnemonic + ' ' + (i.ops || []).filter((o) => o.t !== 'label').map((o) => o.r || (o.t === 'imm' ? '#' + o.v : '')).join(',') }; };
    for (let a = t, n = 0; n < 80; n++, a += 4) {
      if (txt(a).s !== 'cmp x9,x0') continue;
      const b = txt(a + 4).i;
      if (b.mnemonic !== 'b.eq' || !b.sem || !b.sem.br) return null;
      return Array.from({ length: 16 }, (_, k) => txt(b.sem.br.target + 4 * k).s);
    }
    return null;
  }

  cellName(n) {
    const key = this.cells[n];
    if (key === undefined) {
      // statistics on an image whose descriptor has no ProgramTables layout: count the cell as
      // resolvable (the table exists in the image, the descriptor does not describe it yet)
      if (this.opts.sample && !this.desc.programTables) { this.stats.assumedCells = (this.stats.assumedCells || 0) + 1; return { kind: 0, name: '#cell' + n }; }
      return null;
    }
    const kind = key >>> 24, id = key & 0xffffff;
    return { kind, name: this.builtins ? this.builtins[id] : '#' + id };
  }

  /** key cell n (CreateConstant.Key) -> a JS expression for the property key, or null */
  keyConst(n) {
    const kc = this.desc.programTables && this.desc.programTables.keyCells, r = kc && programTable(this.img, kc.index);
    if (!r || n >= r.n) return null;
    return this.keyOfIdentifier(this.img.u32(r.at + 4 * n) & 0xffffff);
  }

  /** identifier id -> a JS expression for the property key it names (a string, or a symbol), or null */
  keyOfIdentifier(id) {
    const kc = this.desc.programTables && this.desc.programTables.keyCells, k = this.text && this.text.propertyKey(id);
    if (!k) return null;
    if (k.kind === 0 && k.text !== null) return JSON.stringify(k.text);
    const wk = this.desc.wellKnownSymbols || (kc && kc.wellKnownSymbols);   // alphabetical: toStringTag = 13 (canary m18-nsdyn), iterator = 5
    if (k.kind === 3 && wk && wk[k.wks]) return 'Symbol.' + wk[k.wks];
    if (k.kind === 6 && k.text !== null) return `Symbol.for(${JSON.stringify(k.text)})`;
    // one symbol per identifier: a key cell and a by-name read of the same created symbol (`const s = Symbol("s");
    // o[s]`, folded to a constant) meet on its identifier (canary m17-clone)
    if (k.kind === 4 && k.text !== null) return `$sym(${id}, ${JSON.stringify(k.text)})`;
    return null;
  }

  /** BigInt constant n (descriptor programTables.bigInts: range = one StringID per constant, its decimal text)
   *  -> a JS BigInt literal, or null */
  bigIntConst(n) {
    const bi = this.desc.programTables && this.desc.programTables.bigInts, r = bi && programTable(this.img, bi.index);
    if (!r || n === null || n < 0 || n >= r.n || !this.text) return null;
    const t = this.text.string(this.img.u32(r.at + 4 * n));
    return t !== null && /^[0-9]+$/.test(t) ? t + 'n' : null;
  }

  strConst(n) {
    if (this.text && (!Number.isInteger(n) || n < 0 || n >= this.text.nConstants)) return '$fb("invalid string constant index")';
    if (!this.consts.has(n)) { this.consts.set(n, this.K.length); this.K.push(this.text ? this.text.stringConstant(n) : null); }
    return `K[${this.consts.get(n)}]`;
  }

  // ---------------------------------------------------------------- CFG
  cfg(f) {
    const start = this.starts[f], end = this.img.functionEnd(f);
    const ins = [], idx = new Map();
    for (let a = start; a < end; a += 4) { idx.set(a, ins.length); ins.push(decode(this.img.word(a), a)); }
    // a function that ends in a conditional branch falls into the next one (a ParameterGuard into its Body,
    // canary m17-protoof): that edge is a tail jump there, a synthetic `b <end>` after the last instruction
    // a rest parameter's generic entry ends `add sp, sp, #0x40` and falls into its Body the same way (canary
    // m21-classmethods)
    const fallsOut = (i) => CBR.has(i.mnemonic) || !(i.sem.br || ['ret', 'udf', 'brk', 'br', 'b', 'blr', '.unknown'].includes(i.mnemonic));
    if (ins.length && fallsOut(ins[ins.length - 1]) && this.startSet.has(end)) { idx.set(end, ins.length); ins.push({ ...decode(0x14000000, end), synthTail: true }); }
    this.fillIdioms(ins, idx);
    this.collectionIdioms(ins, idx);
    this.cloneIdioms(ins, idx);
    this.ownKeysIdioms(ins, idx);
    this.builderIdioms(ins, idx);
    inlineIdioms(this, ins, idx);
    const n = ins.length, lead = new Set([0]);
    const tgt = (i) => (i.sem.br && i.sem.br.target !== undefined ? i.sem.br.target : null);
    ins.forEach((i, k) => {
      const m = i.mnemonic;
      if (CBR.has(m) || ['b', 'br', 'ret', 'udf', 'brk', 'bl', 'blr'].includes(m)) {
        if (k + 1 < n) lead.add(k + 1);
        const t = tgt(i);
        if (t !== null && idx.has(t) && m !== 'bl') lead.add(idx.get(t));
      }
    });
    const L = [...lead].sort((a, b) => a - b);
    const blockOf = new Int32Array(n);
    L.forEach((s, b) => { for (let k = s; k < (L[b + 1] ?? n); k++) blockOf[k] = b; });
    const blocks = L.map((s, b) => ({ b, s, e: (L[b + 1] ?? n) - 1, succ: [], pred: [] }));
    for (const B of blocks) {
      const i = ins[B.e], m = i.mnemonic, t = tgt(i);
      const inF = t !== null && idx.has(t);
      if (CBR.has(m)) { if (inF) B.succ.push(blockOf[idx.get(t)]); if (B.b + 1 < blocks.length) B.succ.push(B.b + 1); B.cond = true; }
      else if (m === 'b') { if (inF && !i.synthTail) B.succ.push(blockOf[idx.get(t)]); else B.tail = t; }
      else if (['ret', 'udf', 'brk', 'br'].includes(m)) { /* none */ }
      else if (m === 'bl' && B.e + 1 < n && ins[B.e + 1].mnemonic === 'udf' && this.skipsWord(i.sem.br.target)) {
        // a stub that returns past the word after the call (that word is its operand, e.g. a cell number)
        B.operand = Number(ins[B.e + 1].ops[0].v);
        if (B.b + 2 < blocks.length) B.succ.push(B.b + 2);
      }
      else if (m === 'bl' && (B.e + 1 === n || ['udf', 'brk'].includes(ins[B.e + 1].mnemonic))) B.noreturn = true;
      else if (m === 'bl' && !this.startSet.has(t) && this.stubNoReturn(t)) B.noreturn = true;
      else if (B.b + 1 < blocks.length) B.succ.push(B.b + 1);
    }
    for (const B of blocks) for (const s of B.succ) blocks[s].pred.push(B.b);
    this.findSiteConstants(ins, idx, blocks, blockOf);
    return { start, end, ins, idx, blocks, blockOf };
  }

  /** an inlined fill of a fresh array (`Array(n).fill(v)`; 2.1.339 f2336): `bl NewArrayOfLength` (x0 = n holes),
   *  then a test of its indexing type byte, and per type a vector loop (`fmov dA, xV; fmov dB, xV; mov vA.d[1],
   *  vB.d[0]`, four `stur q` a round) plus a tail loop (`str xV, [xB, xI, lsl #3]; ...; b.lo`) over the butterfly,
   *  joining after the last tail loop. Raised code has no butterfly: the two words after the call become the
   *  pseudo instruction `$fill x0, xV` (x0.fill(xV)) and `b join`; the loops are then unreachable. */
  fillIdioms(ins, idx) {
    for (let k = 0; k + 2 < ins.length; k++) {
      const i = ins[k];
      if (i.mnemonic !== 'bl' || !i.sem.br || this.startSet.has(i.sem.br.target) || this.stubName(i.sem.br.target) !== 'NewArrayOfLength') continue;
      const t = ins[k + 1], mem = t.ops && t.ops[1];
      if (t.mnemonic !== 'ldurb' || !mem || mem.t !== 'mem' || rk(mem.base) !== 'x0' || mem.disp !== 4) continue;
      let V = null, q = -1;
      for (let j = k + 2; j + 2 < ins.length && j < k + 80; j++) {
        const a = ins[j], b = ins[j + 1];
        if (a.mnemonic === 'fmov' && b.mnemonic === 'fmov' && a.ops[1] && a.ops[1].k === 'x' && b.ops[1] && rk(b.ops[1]) === rk(a.ops[1]) && ins[j + 2].mnemonic === 'mov' && ins[j + 2].sem.writes.some((r) => r.startsWith('v'))) { V = rk(a.ops[1]); break; }
      }
      if (V === null) continue;
      for (let j = k + 2; j + 3 < ins.length && j < k + 160; j++) {
        const a = ins[j], am = a.ops && a.ops[1];
        if (a.mnemonic === 'str' && rk(a.ops[0]) === V && am && am.t === 'mem' && am.index && am.amt === 3) {
          for (let z = j + 1; z < j + 5 && z < ins.length; z++) if (ins[z].mnemonic === 'b.lo') { q = z; break; }
        }
      }
      if (q < 0 || !idx.has(ins[q].addr + 4)) continue;
      const a1 = ins[k + 1].addr, a2 = ins[k + 2].addr, join = ins[q].addr + 4;
      ins[k + 1] = { addr: a1, mnemonic: '$fill', ops: [{ t: 'reg', k: 'x', i: 0, r: 'x0' }, { t: 'reg', k: 'x', i: +V.slice(1), r: V }], cc: null, writeback: false, sem: { reads: ['x0', V], writes: [], flagsR: false, flagsW: false } };
      ins[k + 2] = decode(0x14000000 | (((join - a2) >> 2) & 0x3ffffff), a2);
    }
  }

  /** an inlined iteration of a Map or Set the compiler knew the class of (`for (const [k, v] of map)`, `.keys()`,
   *  `.values()`, `set.forEach(f)`; 2.1.339 f98): the code reads the collection's storage (`ldur xS, [xM, #0x10]`,
   *  null read as 2), walks its entry table (u32 count at +8, entry width byte at +0x16, compressed entries from
   *  +0x18) and, when the storage it started from is no longer the collection's (a rehash), calls
   *  `TailCallOperation.Instance->MapNext / SetNext` (x1 = the collection, x3 = the next index, x4 = an out area:
   *  [x4] = key, [x4 + 8] = value; x0 = 0 when done, x1 = the entry's index). Raised code has no storage: every
   *  storage read becomes a non-null placeholder and the head's `cmp old, new; b.ne rehash` an unconditional
   *  jump, so each step goes through the helper, which raised code runs over the collection's own iterator. */
  /** an inlined `{...src}` of an object whose structure the code checked against the new object's (2.1.339
   *  f1822): `mov xI, #0x10; b C; L: add xA, xS, xI; add xB, xD, xI; ldur/stur x2 (16 bytes); add xI, xI, #0x10;
   *  C: cmp xI, #END; b.lo L`, a raw copy of the field slots. Raised objects have no slots: the `mov xI, #0x10`
   *  becomes a jump to the checks' slow path (the last conditional branch before it), which copies through
   *  CopyAllDataProperties */
  /** an inlined own-keys listing first probes two caches of the object's structure (`ldur wS, [xO];
   *  ldur xT, [x26, #-0x10]; orr xS, xS, xT; ldur xS, [xS, #0x48]`, then a hashed table) and calls the
   *  operation only on a miss: jump straight to that call (`bl` the register-preserving OwnPropertyKeys with
   *  x10 = xO). 2.1.339 f20 (a module re-export copy loop), m21-ownkeys */
  ownKeysIdioms(ins, idx) {
    if (this.heap && this.heap.off('ownkeys-idiom')) return;
    let calls = null;
    for (let k = 0; k + 3 < ins.length; k++) {
      const i = ins[k], j = ins[k + 1], o = ins[k + 2], l = ins[k + 3];
      if (!(i.mnemonic === 'ldur' && isW(i.ops[0]) && i.ops[1].t === 'mem' && !i.ops[1].disp && !i.ops[1].index)) continue;
      if (!(j.mnemonic === 'ldur' && j.ops[1].t === 'mem' && rk(j.ops[1].base) === 'x26' && j.ops[1].disp === -0x10)) continue;
      if (!(o.mnemonic === 'orr' && l.mnemonic === 'ldur' && l.ops[1].t === 'mem' && l.ops[1].disp === 0x48 && rk(l.ops[1].base) === rk(o.ops[0]))) continue;
      const O = rk(i.ops[1].base);
      if (calls === null) calls = ins.filter((q) => q.mnemonic === 'bl' && q.sem.br && /PreservingRegisters.*->OwnPropertyKeys$/.test(this.stubName(q.sem.br.target) || ''));
      // the call this probe misses to: the first such `bl` the probe's own branches reach (several listings of
      // one object share a register, each with its own mode)
      const want = new Set(calls.filter((q) => (this.thunkMov(q.sem.br.target, 'x10') || 'x10') === O).map((q) => q.addr));
      let c = null; const seen = new Set(), todo = [i.addr + 16];
      while (todo.length && seen.size < 64 && c === null) {
        const a = todo.shift(); if (seen.has(a) || !idx.has(a)) continue; seen.add(a);
        if (want.has(a)) { c = ins[idx.get(a)]; break; }
        const q = ins[idx.get(a)];
        if (q.mnemonic === 'ret' || q.mnemonic === 'br' || q.mnemonic === 'bl' || q.mnemonic === 'blr') continue;
        if (q.sem && q.sem.br && typeof q.sem.br.target === 'number') todo.push(q.sem.br.target);
        if (q.mnemonic !== 'b') todo.push(a + 4);
      }
      if (!c) continue;
      ins[k] = decode(0x14000000 | (((c.addr - i.addr) >> 2) & 0x3ffffff), i.addr);
    }
  }

  cloneIdioms(ins, idx) {
    const copyFallback = (target, limit) => {
      const at = idx.get(target);
      return at !== undefined && ins.slice(at, at + limit).some((q) =>
        q.mnemonic === 'bl' && q.sem.br && this.stubName(q.sem.br.target) === 'CopyAllDataProperties');
    };
    for (let k = 0; k + 11 < ins.length; k++) {
      const i = ins[k], j = ins[k + 1];
      const p = ins[k + 2], guard = ins[k + 3];
      // A copy specializes on layout flags from the native cell, then clones particular field slots.
      // Its existing generic arm allocates the destination and copies own enumerable properties.
      if (/^ldu?r$/.test(i.mnemonic) && isW(i.ops[0]) && !i.writeback && !i.ops[1].index &&
          i.ops[1].disp === this.desc.cell.layoutFlagsWord && j.mnemonic === 'and' && isW(j.ops[0]) &&
          rk(j.ops[1]) === rk(i.ops[0]) && j.ops[2].t === 'imm' && BigInt(j.ops[2].v) === 0x7ffffffn &&
          p.mnemonic === 'cmp' && rk(p.ops[0]) === rk(j.ops[0]) && p.ops[1].t === 'imm' &&
          guard.mnemonic === 'b.ne' && copyFallback(guard.sem.br.target, 12)) {
        ins[k] = decode(0x14000000 | (((guard.sem.br.target - i.addr) >> 2) & 0x3ffffff), i.addr);
        continue;
      }
      if ((i.mnemonic !== 'mov' && i.mnemonic !== 'movz') || !i.ops[1] || i.ops[1].t !== 'imm' || Number(i.ops[1].v) !== 0x10 || j.mnemonic !== 'b' || !j.sem.br) continue;
      const I = rk(i.ops[0]), L = ins.slice(k + 2, k + 11).map((q) => q.mnemonic).join(' ');
      if (L !== 'add add ldur stur ldur stur add cmp b.lo') continue;
      if (rk(ins[k + 2].ops[2]) !== I || rk(ins[k + 3].ops[2]) !== I || rk(ins[k + 9].ops[0]) !== I) continue;
      let slow = null;
      for (let q = k - 1; q >= 0 && q >= k - 12; q--) if (CBR.has(ins[q].mnemonic) && ins[q].sem.br && idx.has(ins[q].sem.br.target)) { slow = ins[q].sem.br.target; break; }
      if (slow === null) continue;
      if (!copyFallback(slow, 4)) continue;
      ins[k] = decode(0x14000000 | (((slow - i.addr) >> 2) & 0x3ffffff), i.addr);
    }
  }

  collectionIdioms(ins, idx) {
    const helper = ins.some((i) => i.mnemonic === 'bl' && i.sem.br && !this.startSet.has(i.sem.br.target) && /->(Map|Set)Next$/.test(this.stubName(i.sem.br.target) || ''));
    if (!helper) return;
    const movz1 = (r, a) => decode(0xd2800020 | +r.slice(1), a);
    for (let k = 0; k + 3 < ins.length; k++) {
      const i = ins[k], mem = i.ops && i.ops[1];
      if (i.mnemonic !== 'ldur' && i.mnemonic !== 'ldr') continue;
      if (!mem || mem.t !== 'mem' || mem.index || mem.disp !== 0x10 || i.writeback || i.ops[0].k !== 'x' || ['sp', 'x26', 'x29'].includes(rk(mem.base))) continue;
      const D = rk(i.ops[0]), a = ins[k + 1], b = ins[k + 2], c = ins[k + 3];
      // the storage, null read as 2: ldur xD, [xM, #0x10]; mov xT, #2; tst xD, xD; csel xX, xD, xT, ne
      const tstAt = [a, b].findIndex((j) => j.mnemonic === 'tst' && rk(j.ops[0]) === D && j.ops[1].t === 'reg' && rk(j.ops[1]) === D);
      if (tstAt >= 0) {
        const cs = ins[k + 2 + tstAt];
        if (cs && cs.mnemonic === 'csel' && cs.cc === 'ne' && rk(cs.ops[1]) === D) { ins[k] = movz1(D, i.addr); continue; }
      }
      // the loop head: ldur xD, [xM, #0x10]; cmp xS, xD; b.ne rehash
      if (a.mnemonic === 'cmp' && a.ops[1].t === 'reg' && (rk(a.ops[0]) === D || rk(a.ops[1]) === D) && b.mnemonic === 'b.ne' && b.sem.br && idx.has(b.sem.br.target)) {
        ins[k] = movz1(D, i.addr);
        ins[k + 2] = decode(0x14000000 | (((b.sem.br.target - b.addr) >> 2) & 0x3ffffff), b.addr);
      }
      void c;
    }
  }

  /** a string built on the stack (`s += x` in a loop, a template's parts; `StackStringBuilder*` operations): the
   *  builder is a frame area {cursor, end, start} over a frame buffer, its characters written by
   *  `StackStringBuilderAppendString` (x1 = the builder, x2 = the cursor, x3 = a string; x0 = the new cursor), by
   *  inline stores of constant bytes at the cursor (`mov w2, #0x3d; sturb w2, [x0]; add x2, x0, #1`), each followed
   *  by a bounds check against the end (`ldur xE, [xB, #8]; cmp xC, xE; b.hi grow`), and made a string by
   *  `->StackStringBuilderFinish` (x2 = the cursor). Raised code keeps the cursor as the string built so far: the
   *  buffer start becomes `$sbnew xS` (""), an inline literal `$sbcat xD, xC, "text"`, and the bounds check goes
   *  (the builder never fills). */
  builderIdioms(ins, idx) {
    const uses = ins.some((i) => i.mnemonic === 'bl' && i.sem.br && !this.startSet.has(i.sem.br.target) && /StackStringBuilder/.test(this.stubName(i.sem.br.target) || ''));
    if (!uses) return;
    const nop = (a) => decode(0xd503201f, a);
    const imm = (o) => BigInt(o.v) << BigInt(immShift(o));
    const CF = new Set(['b', 'br', 'ret', 'bl', 'blr', 'udf', 'brk', 'cbz', 'cbnz', 'tbz', 'tbnz', ...CBR]);
    for (let k = 0; k + 3 < ins.length; k++) {
      const i = ins[k], o = i.ops;
      // the buffer start: add xS, sp, #A; stur xS, [sp, #B]; add xE, sp, #C; stp xE, xS, [sp, #B + 8]
      if (i.mnemonic === 'add' && o[1] && rk(o[1]) === 'sp' && o[2] && o[2].t === 'imm') {
        const S = rk(o[0]), a = ins[k + 1], b = ins[k + 2], c = ins[k + 3];
        if (/^stu?r$/.test(a.mnemonic) && rk(a.ops[0]) === S && a.ops[1].t === 'mem' && rk(a.ops[1].base) === 'sp'
          && b.mnemonic === 'add' && rk(b.ops[1]) === 'sp' && c.mnemonic === 'stp' && rk(c.ops[1]) === S && rk(c.ops[0]) === rk(b.ops[0])
          && c.ops[2].t === 'mem' && rk(c.ops[2].base) === 'sp' && c.ops[2].disp === (a.ops[1].disp || 0) + 8) {
          ins[k] = { addr: i.addr, mnemonic: '$sbnew', ops: [o[0]], cc: null, writeback: false, sem: { reads: [], writes: [S], flagsR: false, flagsW: false } };
        }
        continue;
      }
      // the bounds check after an inline write: ldur xE, [xB, #8]; cmp xC, xE; b.hi grow
      if (/^ldu?r$/.test(i.mnemonic) && o[1].t === 'mem' && o[1].disp === 8 && !o[1].index && i.ops[0].k === 'x') {
        const E = rk(o[0]), a = ins[k + 1], b = ins[k + 2];
        if (a.mnemonic === 'cmp' && a.ops[1].t === 'reg' && rk(a.ops[1]) === E && b.mnemonic === 'b.hi') { ins[k + 1] = nop(a.addr); ins[k + 2] = nop(b.addr); }
        // or the fitting case taken: cmp xC, xE; b.ls fits; b grow
        if (a.mnemonic === 'cmp' && a.ops[1].t === 'reg' && rk(a.ops[1]) === E && b.mnemonic === 'b.ls' && b.sem.br && idx.has(b.sem.br.target)) { ins[k + 1] = nop(a.addr); ins[k + 2] = decode(0x14000000 | (((b.sem.br.target - b.addr) >> 2) & 0x3ffffff), b.addr); }
        continue;
      }
      // an inline literal: constant stores at [xC + d] covering [0, N), then add xD, xC, #N
      if (i.mnemonic === 'add' && o[2] && o[2].t === 'imm' && !o[3] && o[0].k === 'x' && !['sp', 'x26', 'x29', 'x28', 'x25'].includes(rk(o[1]))) {
        const C = rk(o[1]), N = Number(imm(o[2]));
        if (!(N >= 1 && N <= 64)) continue;
        let s = k;
        while (s > 0 && k - s < 24 && !CF.has(ins[s - 1].mnemonic) && !(idx.has(ins[s - 1].addr) && false)) s--;
        const consts = new Map(), bytes = new Array(N).fill(null), stores = [];
        let bad = false;
        for (let j = s; j < k && !bad; j++) {
          const x = ins[j], xo = x.ops, xm = x.mnemonic;
          if ((xm === 'mov' || xm === 'movz') && xo[1] && xo[1].t === 'imm') { consts.set('x' + xo[0].i, imm(xo[1]) & (xo[0].k === 'w' ? 0xffffffffn : (1n << 64n) - 1n)); continue; }
          if (xm === 'movk' && consts.has('x' + xo[0].i)) { const sh = BigInt(immShift(xo[1])), v = consts.get('x' + xo[0].i); consts.set('x' + xo[0].i, (v & ~(0xffffn << sh)) | (BigInt(xo[1].v) << sh)); continue; }
          if (/^stu?r[bh]?$/.test(xm) && xo[1].t === 'mem' && rk(xo[1].base) === C && !xo[1].index && !x.writeback) {
            const w = xm.endsWith('b') ? 1 : xm.endsWith('h') ? 2 : xo[0].k === 'w' ? 4 : 8, d = xo[1].disp || 0, v = consts.get(rk(xo[0]));
            if (v === undefined || d < 0 || d + w > N) { bad = true; break; }
            for (let q = 0; q < w; q++) bytes[d + q] = Number((v >> BigInt(8 * q)) & 0xffn);
            stores.push(j); continue;
          }
          for (const r of x.sem.writes || []) consts.delete(r.replace(/^w/, 'x'));
          if ((x.sem.writes || []).some((r) => r.replace(/^w/, 'x') === C)) { bad = true; break; }
        }
        if (bad || !stores.length || bytes.includes(null)) continue;
        for (const j of stores) ins[j] = nop(ins[j].addr);
        ins[k] = { addr: i.addr, mnemonic: '$sbcat', ops: [o[0], o[1], { t: 'str', v: String.fromCharCode(...bytes) }], cc: null, writeback: false, sem: { reads: [C], writes: [rk(o[0])], flagsR: false, flagsW: false } };
      }
    }
  }

  /** a constant made once per site and cached in a statics word: `add xA, x26, #hi, lsl #12; ldr wB, [xA, #lo];
   *  add xC, x25, xB, lsl #3; cbz wB, make` where `make` calls CreateConstantAtSite.<kind>(xC) with the
   *  operand word n. The cached word, once set, is the constant n (x25 = the constant cells' base), so the
   *  statics word is recorded as "constant n" and the fast path reads it as that constant. */
  findSiteConstants(ins, idx, blocks, blockOf) {
    this.siteSlots = this.siteSlots || new Map();
    for (const B of blocks) {
      const i = ins[B.e];
      if ((i.mnemonic !== 'cbz' && i.mnemonic !== 'cbnz') || !i.sem.br || !idx.has(i.sem.br.target)) continue;
      let T = i.mnemonic === 'cbz' ? blocks[blockOf[idx.get(i.sem.br.target)]] : blocks[B.b + 1];
      if (!T) continue;
      // the make path may start with a jump to an out-of-line block
      if (T.s === T.e && ins[T.s].mnemonic === 'b' && ins[T.s].sem.br && idx.has(ins[T.s].sem.br.target)) T = blocks[blockOf[idx.get(ins[T.s].sem.br.target)]];
      if (!T) continue;
      if (T.operand === undefined || ins[T.s].mnemonic !== 'bl') continue;
      const mt = ins[T.s].sem.br.target, m = /^CreateConstantAtSite\.(String|BuiltinCell)\((x\d+)\)$/.exec(refineStub(this, this.stubName(mt), mt) || '');   // v5: the bare name, refined by the entry's code
      if (!m) continue;
      const R = rk(i.ops[0]);
      let lo = null, base = null, off = null;
      for (let k = B.e - 1; k >= B.s; k--) {
        const j = ins[k], o = j.ops;
        if (lo === null && /^ldu?r$/.test(j.mnemonic) && o[0].t === 'reg' && rk(o[0]) === R && o[1].base && !o[1].index) { lo = o[1].disp || 0; base = rk(o[1].base); continue; }
        if (lo !== null && j.mnemonic === 'add' && rk(o[0]) === base && rk(o[1]) === 'x26' && o[2].t === 'imm') { off = Number(o[2].v) * 2 ** immShift(o[2]) + lo; break; }
      }
      if (off !== null) this.siteSlots.set(off, { n: T.operand, kind: m[1] });
    }
  }

  /** the function's exception handler, from its landing pads: blocks nothing jumps to (entered by the
   *  unwinder) that reach a `->Catch` stub. A handler whose catch rejects a new promise and awaits it is
   *  an inlined async callee's implicit try: transparent (the await rethrows to the enclosing handler).
   *  SideTables handler ranges are not decoded: the try region is every block reachable from the entry
   *  without an exceptional edge, and of several pads for one catch (one per register state) the shortest
   *  is used. Several distinct catches are not supported (a fallback). -> {pad, region} | null */
  handlerOf(c, fall) {
    const { blocks, ins } = c, reach = new Set([0]), work = [0];
    while (work.length) for (const s of blocks[work.pop()].succ) if (!reach.has(s)) { reach.add(s); work.push(s); }
    const stubAt = (k) => (ins[k].mnemonic === 'bl' && !this.startSet.has(ins[k].sem.br.target) ? this.stubName(ins[k].sem.br.target) || '' : '');
    const isCatch = (B) => /->Catch$/.test(stubAt(B.e));
    const pads = new Map();   // catch block -> pads
    for (const B of blocks) {
      if (B.b === 0 || reach.has(B.b) || B.pred.length) continue;
      let at = B, steps = 0;
      const seen = new Set();
      const q = [B.b];
      let found = null;
      while (q.length && !found && steps++ < 12) { const x = blocks[q.shift()]; if (seen.has(x.b)) continue; seen.add(x.b); if (isCatch(x)) found = x; else q.push(...x.succ); }
      if (!found) continue;
      if (!pads.has(found.b)) pads.set(found.b, []);
      pads.get(found.b).push(B);
      void at;
    }
    const real = [...pads].filter(([cb]) => {
      let names = '';
      for (let b = blocks[cb].succ[0], n = 0; b !== undefined && n < 4; b = blocks[b].succ[0], n++) for (let k = blocks[b].s; k <= blocks[b].e; k++) names += stubAt(k) + ' ';
      return !(/NewPromise/.test(names) && /RejectPromise/.test(names) && /AwaitBySavingFrame/.test(names));
    });
    if (!real.length) return null;
    // several distinct catches: which call sites each one covers is in the call-site table (not decoded). The
    // body is raised without them and any exception out of it becomes the fallback (sound: a run that throws
    // nothing is exact; the CLI's main has several try/catch around optional work)
    if (real.length > 1) return { several: real.length };
    const ps = real[0][1].map((B) => {
      let n = 0; const seen = new Set();
      for (let x = B; x && !seen.has(x.b) && !isCatch(x); x = blocks[x.succ[0]]) { seen.add(x.b); n += x.e - x.s + 1; }
      return { B, n };
    }).sort((a, b) => a.n - b.n);
    return { pad: ps[0].B.b, region: reach };
  }

  /** a stub the map marks as not returning (TN), or a throw stub by name */
  stubNoReturn(t) {
    if (this.map && this.map.noreturn.has(t)) return true;
    return /^(ThrowAtSite|ThrowAtFault|ThrowStackOverflow)/.test(this.stubName(t));
  }

  /** a stub that reads the word after its call site as an operand and returns past it (add x30, x30, #4) */
  skipsWord(t) {
    this.skipCache ||= new Map();
    if (this.skipCache.has(t)) return this.skipCache.get(t);
    let r = false;
    if (!this.startSet.has(t)) for (let a = t, n = 0; n < 48; n++, a += 4) {
      const i = decode(this.img.word(a), a);
      if (i.mnemonic === 'add' && rk(i.ops[0]) === 'x30' && rk(i.ops[1]) === 'x30' && i.ops[2].t === 'imm' && Number(i.ops[2].v) === 4) { r = true; break; }
      if (i.mnemonic === 'ret' || i.mnemonic === 'udf') break;
    }
    this.skipCache.set(t, r);
    return r;
  }

  // ------------------------------------------------ interprocedural summaries
  /** registers a function reads before writing (use) and may write (def), callee calls included */
  summaries() {
    // RAISE_SUMM_CACHE=FILE: load the summaries from FILE when it exists, else compute and save them
    // Increment the version when summary rules change, including stub operand reads.
    const cache = ENV.RAISE_SUMM_CACHE;
    const version = 2;
    if (cache && fs.existsSync(cache)) {
      const saved = JSON.parse(fs.readFileSync(cache, 'utf8'));
      if (saved.version === version && saved.build === this.img.buildId) {
        for (const [f, S] of saved.functions) this.summ.set(f, { use: new Set(S.use), def: new Set(S.def), calls: [], reads: new Set(S.reads), exp: new Set(S.exp), async: S.async });
        return;
      }
    }
    this.summariesCompute();
    if (cache) {
      const functions = [...this.summ].map(([f, S]) => [f, { use: [...S.use], def: [...S.def], reads: [...S.reads], exp: [...S.exp], async: S.async }]);
      fs.writeFileSync(cache, JSON.stringify({ version, build: this.img.buildId, functions }));
    }
  }

  summariesCompute() {
    const n = this.starts.length;
    const raw = [];
    for (let f = 0; f < n; f++) {
      const c = this.cfg(f);
      const calls = [];
      const use = new Set(), def = new Set(), reads = new Set();
      for (const i of c.ins) {
        for (const r of i.sem.reads) reads.add(r.startsWith('v') ? 'd' + r.slice(1) : r);
        // a stub call may read any argument register (its rule decides which)
        if (i.mnemonic === 'bl' && !this.startSet.has(i.sem.br.target)) for (let k = 0; k < 11; k++) { reads.add('x' + k); if (k < 8) reads.add('d' + k); }
      }
      // a register is read before it is written when some path from the entry reaches the read with no write:
      // the registers written on every path into a block (forward must-def over the CFG; a block with no
      // predecessor, a landing pad, starts from the entry block's writes)
      const hostAt = (i, k, B) => { const br = i.sem.br; return br && (br.kind === 'call' || (i.mnemonic === 'b' && k === B.e && B.tail !== undefined)) && this.hostFnAt(br.target) >= 0; };
      const bdefs = c.blocks.map((B) => {
        const w = new Set();
        for (let k = B.s; k <= B.e; k++) {
          const i = c.ins[k], br = i.sem.br;
          if (hostAt(i, k, B)) { w.add('x0'); continue; }
          if (br && br.kind === 'call' && this.startSet.has(br.target)) continue;
          if (br && br.kind === 'call' && !this.startSet.has(br.target) && this.heap.tailEntry(br.target)) continue;
          if (i.mnemonic === 'b' && k === B.e && B.tail !== undefined && (this.startSet.has(B.tail) || this.heap.tailEntry(B.tail))) continue;
          for (const r of i.sem.writes) { const g = r.startsWith('v') ? 'd' + r.slice(1) : r; if (/^[xd]\d+$/.test(g)) w.add(g); }
        }
        return w;
      });
      const preds = c.blocks.map(() => []);
      c.blocks.forEach((B) => { for (const t of B.succ) if (preds[t]) preds[t].push(B.b); });
      const outs = c.blocks.map(() => null), ins = c.blocks.map(() => null);
      for (let changed = true, it = 0; changed && it < 100; it++) {
        changed = false;
        for (const B of c.blocks) {
          let inn;
          if (B.b === 0) inn = new Set();
          else if (!preds[B.b].length) inn = outs[0] ? new Set(outs[0]) : null;
          else { for (const p of preds[B.b]) { if (!outs[p]) continue; if (!inn) inn = new Set(outs[p]); else for (const r of inn) if (!outs[p].has(r)) inn.delete(r); } }
          if (!inn) continue;
          const out = new Set(inn); for (const r of bdefs[B.b]) out.add(r);
          if (!outs[B.b] || outs[B.b].size !== out.size) { outs[B.b] = out; ins[B.b] = inn; changed = true; }
          else ins[B.b] = inn;
        }
      }
      for (const B of c.blocks) {
        const local = new Set(ins[B.b] || outs[0] || []);
        for (let k = B.s; k <= B.e; k++) {
          const i = c.ins[k];
          const br = i.sem.br;
          const hostCall = br && (br.kind === 'call' || (i.mnemonic === 'b' && k === B.e && B.tail !== undefined)) && this.hostFnAt(br.target) >= 0;
          if (!hostCall && br && br.kind === 'call' && this.startSet.has(br.target)) { calls.push({ at: k, callee: this.startSet.get(br.target), defsBefore: new Set(local) }); continue; }
          const ne = !hostCall && br && br.kind === 'call' && !this.startSet.has(br.target) ? this.numberEntry(br.target) : null;
          if (ne) { if (!local.has(ne.r)) use.add(ne.r); calls.push({ at: k, callee: ne.h, defsBefore: new Set(local) }); calls.push({ at: k, callee: ne.g, defsBefore: new Set([...local, ne.d]) }); continue; }
          const ce = !hostCall && br && br.kind === 'call' && !this.startSet.has(br.target) ? this.heap.tailEntry(br.target) : null;
          if (ce) { for (const [, dst] of ce.moves) if (!local.has(dst)) use.add(dst); calls.push({ at: k, callee: ce.g, defsBefore: new Set([...local, ...ce.moves.map(([src]) => src)]) }); continue; }
          // a tail jump to another function: a call whose results are this function's results
          if (!hostCall && i.mnemonic === 'b' && k === B.e && B.tail !== undefined && this.startSet.has(B.tail)) { calls.push({ at: k, callee: this.startSet.get(B.tail), defsBefore: new Set(local), tail: true }); continue; }
          const te = !hostCall && i.mnemonic === 'b' && k === B.e && B.tail !== undefined ? this.heap.tailEntry(B.tail) : null;   // rules-heap.mjs: past the callee's argument moves
          if (te) { for (const [, dst] of te.moves) if (!local.has(dst)) use.add(dst); calls.push({ at: k, callee: te.g, defsBefore: new Set([...local, ...te.moves.map(([src]) => src)]), tail: true }); continue; }
          if (hostCall) {   // a Bun JS builtin, called as the host's builtin: reads this + arguments, writes x0
            for (let a = 0; a < 8; a++) if (!local.has('x' + a)) use.add('x' + a);
            local.add('x0'); def.add('x0'); continue;
          }
          const sn = br?.kind === 'call' && !this.startSet.has(br.target) ? this.stubName(br.target) : null;
          const stubArgs = sn ? [...stubReads(sn), ...stubEntryReads(this, br.target), ...this.heap.stubReads(sn), ...inlineStubReads(this, sn, br.target)] : [];
          for (const r of [...i.sem.reads, ...stubArgs]) { const g = r.startsWith('v') ? 'd' + r.slice(1) : r; if (/^[xd]\d+$/.test(g) && !local.has(g) && !CALLEE_SAVED.has(g) && g !== 'x16' && g !== 'x17') use.add(g); }
          for (const r of i.sem.writes) { const g = r.startsWith('v') ? 'd' + r.slice(1) : r; if (/^[xd]\d+$/.test(g)) { local.add(g); if (!CALLEE_SAVED.has(g)) def.add(g); } }
          // a stub's result (x0) may be what the function returns (a body that ends in a concatenation):
          // defined, but not killed for the use set (a void stub leaves the caller's x0)
          if (stubArgs && br && br.kind === 'call' && !this.startSet.has(br.target)) def.add('x0');
        }
      }
      // coroutine bodies (they await or settle an async result) are raised as async functions
      const async = c.ins.some((i) => i.mnemonic === 'bl' && !this.startSet.has(i.sem.br.target) && /^(AwaitBySavingFrame|ReturnAsyncResult)/.test(this.stubName(i.sem.br.target)));
      raw.push({ use, def, calls, reads, exp: new Set(), async });
    }
    for (let changed = true, it = 0; changed && it < 50; it++) {
      changed = false;
      for (let f = 0; f < n; f++) {
        const S = raw[f];
        for (const cl of S.calls) {
          const C = raw[cl.callee];
          for (const r of C.use) if (!cl.defsBefore.has(r) && !S.use.has(r)) { S.use.add(r); changed = true; }
          for (const r of C.def) if (!S.def.has(r)) { S.def.add(r); changed = true; }
        }
      }
    }
    // exported results: what a caller reads (directly, or passes up as its own result); a generic
    // entry is called by the host (closures), which reads its result in x0
    for (let f = 0; f < n; f++) if (this.isGenericEntry(f) || this.isClosureEntry(f)) raw[f].exp.add('x0');
    for (let changed = true, it = 0; changed && it < 50; it++) {
      changed = false;
      for (let f = 0; f < n; f++) for (const cl of raw[f].calls) {
        const C = raw[cl.callee];
        for (const r of C.def) if (!C.exp.has(r) && (raw[f].reads.has(r) || raw[f].exp.has(r))) { C.exp.add(r); changed = true; }
      }
    }
    raw.forEach((S, f) => this.summ.set(f, S));
  }

  // ---------------------------------------------------------------- raise one function
  /** a cross-function fact this body read (key 'r' + function: its return facts, 's' + static: the static's
   *  stored shape, 'c' + unit:closure:capture: a captured cell's shape), recorded with the value it saw: an
   *  incremental pass raises again only the bodies whose facts changed since (factsChanged) */
  /** a static slot's fact: the meet over what every raised function last stored there */
  /** a field store's value fact for (layout, offset), meet over the stores of this raise (replacing what the
   *  function's previous body stored there at the end, as for statics) */
  noteField(key, sf) {
    if (sf && sf.k === 'c') return;   // an immediate (the field's undefined before it is made): says nothing of the cells there
    const nf = sf && sf.k === 'rt' && sf.t === 'v' ? { t: 'v', shape: sf.shape, coll: !!sf.coll } : null, N = this._fieldNew || (this._fieldNew = new Map());
    N.set(key, N.has(key) ? meetStatic(N.get(key), nf) : nf);
  }
  refield(key) { let m; for (const v of this.fieldBy.get(key).values()) m = m === undefined ? v : meetStatic(m, v); const FF = this.fieldFacts || (this.fieldFacts = new Map()); if (m === undefined) FF.delete(key); else FF.set(key, m); }
  restatic(slot) { let m; for (const v of this.staticBy.get(slot).values()) m = m === undefined ? v : meetStatic(m, v); const SF = this.staticFacts || (this.staticFacts = new Map()); if (m === undefined) SF.delete(slot); else SF.set(slot, m); }
  dep(key, v) { const D = this._deps; if (D && !D.has(key)) D.set(key, v === undefined ? 'u' : JSON.stringify(v)); return v; }
  /** the layout every raised direct caller passes in x0 (a number), null when two disagree or one is unknown */
  argShapeOf(g) { const m = this.argShapes && this.argShapes.get(g); if (!m || !m.size) return undefined; let sh;
    for (const v of m.values()) { if (typeof v !== 'number' || (sh !== undefined && v !== sh)) return null; sh = v; } return sh; }
  factNow(key) { if (key[0] === 'A') return this.argShapeOf(+key.slice(1)); const k = key.slice(1), M = key[0] === 'r' ? this.retFacts : key[0] === 'R' ? this.retRegs : key[0] === 's' ? this.staticFacts : key[0] === 'F' ? this.fieldFacts : this.capShapes;
    return M ? M.get(key[0] === 'c' ? k : key[0] === 's' || key[0] === 'F' ? k : +k) : undefined; }
  factsChanged(f) { const D = this.depsOf && this.depsOf.get(f); if (!D) return false;   // not raised (too large)
    for (const [k, v] of D) { const n = this.factNow(k); if ((n === undefined ? 'u' : JSON.stringify(n)) !== v) return true; } return false; }

  // what this body stores into statics replaces what its previous body stored (the old one stays readable while
  // it is raised again: a lazily made singleton is read back by the function that stores it)
  raiseFunction(f) {
    this._staticFresh = new Set(); this._fieldNew = new Map(); this._retFresh = new Set();
    try { return this.raiseFunction0(f); } finally {
      const FB = this.fieldBy || (this.fieldBy = new Map()), FO = this.fieldOwn || (this.fieldOwn = new Map()), was = FO.get(f) || new Set(), now = new Set(this._fieldNew.keys());
      for (const [key, v] of this._fieldNew) { (FB.get(key) || (FB.set(key, new Map()), FB.get(key))).set(f, v); this.refield(key); }
      for (const key of was) if (!now.has(key)) { FB.get(key).delete(f); this.refield(key); }
      FO.set(f, now);
      const own = this.staticOwn && this.staticOwn.get(f);
      if (own) for (const slot of [...own]) if (!this._staticFresh.has(slot)) { own.delete(slot); this.staticBy.get(slot).delete(f); this.restatic(slot); }
    }
  }

  raiseFunction0(f) {
    this.curFn = f; this._argSeen = new Set();
    this._deps = new Map(); (this.depsOf || (this.depsOf = new Map())).set(f, this._deps);
    const c = this.cfg(f);
    const fb = {};
    this.inlinePromise = false;
    const out = c.blocks.map(() => []);
    const S = this.summ.get(f);
    const locals = new Set();
    const usedLocal = (r) => { locals.add(r); return r; };
    let opsOut = 0;
    const emit = (b, s) => { out[b].push(s); };
    // sites: [reason, pc] of each fallback emitted (--sites FILE: matched with a trace of the real binary's blocks)
    const sites = [];
    const fall = (reason, b, pc) => { fb[reason] = (fb[reason] || 0) + 1; sites.push([reason, pc !== undefined ? pc : c.start + 4 * c.blocks[b].s]); emit(b, `$fb(${JSON.stringify(reason)});`); };

    // forward facts to a fixpoint (facts are compile-time only; runtime values carry a coarse type)
    const entryFacts = c.blocks.map(() => null);
    const init = { sp: { k: 'sp', off: 0 }, x29: { k: 'sp', off: 0 }, x26: { k: 'st', off: 0 } };
    // generic entry (called by the host): x10 callee, x8 this, x9 argument count, x0.. arguments
    const gen = this.isGenericEntry(f) || this.isClosureEntry(f);
    for (const r of S.use) init[r] = RT(r.startsWith('d') ? 'f' : gen ? (r === 'x9' ? 'w' : 'v') : '?');
    { const me = this.rec(f); if (init.x10 && ((me && this.map && this.closureTable(me.unit).includes(me.id)) || (this.noRecords && this.cwEntries.has(f)))) init.x10 = { ...init.x10, t: 'v', callee: true }; }
    // the pinned notCellMask register is numberTag | 2, i.e. also the boxed int 2 (the compiler reuses it as that constant)
    const ncm = this.desc.registers.notCellMask;
    // a method's own body (direct calls: x0 = this) knows the layout of its receiver
    const fr = this.rec(f);
    if (!gen && fr && fr.role === 0 && init.x0 && this.methodShapes().has(`${fr.unit}:${fr.id}`)) { const msh = this.methodShapes().get(`${fr.unit}:${fr.id}`); init.x0 = { k: 'rt', t: 'v', shape: msh }; if (this.privateLayout(msh)) init.x0.priv = true; }
    // a direct callee whose every raised caller passes x0 with one known layout (2.1.339 f1957 allocates shape
    // 10381 and calls f1960, which fills its fields): x0 has that layout (argument facts 'A', meet over callers)
    if (!gen && init.x0 && !init.x0.shape && !this.heap.off('arg-shapes')) { const ash = this.dep('A' + f, this.argShapeOf(f)); if (typeof ash === 'number' && this.layoutFields(ash)) { init.x0 = { k: 'rt', t: 'v', shape: ash }; if (this.privateLayout(ash)) init.x0.priv = true; } }
    if (init.x0 && !init.x0.shape) { const esh = this.entryShape(f); if (esh !== null) { init.x0 = { k: 'rt', t: 'v', shape: esh }; if (this.privateLayout(esh)) init.x0.priv = true; } }
    if (init.x0 && !init.x0.shape) { const shapes = guardedEntryLayouts(this, f); if (shapes) init.x0 = { ...RT('v'), guardedShape: shapes }; }
    init[ncm] = { k: 'c', v: (BigInt(this.desc.jsvalue.numberTag) | 2n) & M64 };
    if (ENV.RAISE_NTC !== "0") init[this.desc.registers.numberTag] = { k: "c", v: BigInt(this.desc.jsvalue.numberTag) & M64 };
    entryFacts[0] = init;
    const meet = (A, B) => {
      if (!A) return { ...B };
      const R = {};
      let cand = null;   // keys whose merged fact is new: the only ones the heap rules' meet can add to
      const keys = Object.keys(A), nA = keys.length;
      for (const k of Object.keys(B)) if (!Object.prototype.hasOwnProperty.call(A, k)) keys.push(k);
      for (const k of keys) {
        const a = A[k], b = B[k];
        if (a && b && same(a, b)) R[k] = a;
        else if (a && b && ((a.k === 'c' && a.v === 2n && b.k === 'rt' && b.t === 'v' && typeof (b.guardedShape ?? b.shape) === 'number')
          || (b.k === 'c' && b.v === 2n && a.k === 'rt' && a.t === 'v' && typeof (a.guardedShape ?? a.shape) === 'number'))) {
          const object = a.k === 'rt' ? a : b;
          R[k] = { ...RT('v'), guardedShape: object.guardedShape ?? object.shape };
        }
        else if (a?.k === 'rt' && b?.k === 'rt' && (a.guardedShape !== undefined || b.guardedShape !== undefined)
          && (a.guardedShape ?? a.shape) === (b.guardedShape ?? b.shape)) {
          R[k] = { ...RT('v'), guardedShape: a.guardedShape ?? b.guardedShape };
        }
        // a static one path stored and the other did not: what the static holds (its load reads the statics'
        // facts), not a value of no layout (2.1.339 f1638: `x ??= makeHolder()`, then a field of x)
        else if ((!a || !b) && k.startsWith('@S')) continue;
        else if ((a && a.k !== 'rt' && a.k !== 'c') || (b && b.k !== 'rt' && b.k !== 'c')) R[k] = { k: 'conflict' };
        else { if (a && a.shapeOf) (cand || (cand = [])).push(k); R[k] = RT((a && a.k === 'rt' ? a.t : null) || (b && b.k === 'rt' ? b.t : null) || '?'); if (a && b && a.coll && b.coll) R[k].coll = true; if (a && b && a.big && b.big) R[k].big = true; if (a && b && a.str && b.str) R[k].str = true; if (a && b && a.ta && b.ta) R[k].ta = true;
          if (a?.cptr || b?.cptr) Object.assign(R[k], mergeCompressed(a, b));
          if (a?.deferredMethod && b?.deferredMethod) R[k].deferredMethod = true;
          else if ((a?.optionalDouble || b?.optionalDouble) && a?.t === b?.t) R[k].optionalDouble = true;
          // one object of either path's shape (a merge after a shape guard): the union of the shapes
          else if (a && b && a.k === 'rt' && b.k === 'rt' && a.t === b.t && a.shape != null && b.shape != null) { const u = [...new Set([a.shape, b.shape].flat())]; R[k].shape = u.length === 1 ? u[0] : u; }
          else if (ENV.RAISE_MEETDBG && k === ENV.RAISE_MEETDBG) console.error('  meet', k, JSON.stringify([a, b], (q, v) => typeof v === 'bigint' ? v.toString(16) : v)); }
      }
      if (cand) this.heap.meet(A, B, R, cand);
      // nothing changed: hand back A itself, so the caller's same(result, A) is one identity test
      if (keys.length > nA) return R;
      for (const k of keys) if (R[k] !== A[k] && !same(R[k], A[k])) return R;
      return A;
    };
    // emission is done during the final pass; earlier passes only propagate facts
    const run = (B, facts, emitting) => {
      const F = { ...facts };
      const st = (s) => { if (emitting) { emit(B.b, s); opsOut++; } };
      let curK = B.s;
      // a stub that fell back throws there: nothing after it in this block runs, and its successors are not
      // reached from it (2.1.339 f1599: an unknown slow-path call laid out just before a barrier block that a
      // store's fast path also enters; its made-up result facts spoiled the store's object shape)
      let dead = false;
      const fail = (r) => { if (/^stub:/.test(r)) dead = true; if (emitting) { fall(r, B.b, c.start + 4 * curK); if (ENV.RAISE_DEBUG) console.error(`f${f} ${r} at 0x${c.ins[curK].addr.toString(16)}`); } };
      // flags a predecessor set, read by a block that is only a conditional branch (b.vs; b.ne after fcmp)
      let flags = F.$flags && F.$flags.k === 'flags' && (B.s === B.e && CBR.has(c.ins[B.s].mnemonic) || this.heap.readsFlagsFirst(c.ins[B.s])) ? F.$flags.f : null;
      delete F.$flags;
      const val = (o, as) => this.val(o, F, as, usedLocal);
      const setRt = (r, t, expr) => { if (r === 'zr') return; F[r] = RT(t); if (emitting) { usedLocal(r); st(`${r} = ${expr};`); } };
      for (let k = B.s; k <= B.e; k++) {
        const i = c.ins[k], m = i.mnemonic, o = i.ops;
        curK = k; if (ENV.RAISE_TRACE && (emitting || ENV.RAISE_TRACE_ALL) && (c.start + 4 * k).toString(16) === ENV.RAISE_TRACE.split(":")[0]) console.error("  trace", m, ENV.RAISE_TRACE.split(":").slice(1).map((r) => r + "=" + JSON.stringify(F[r], (q, v) => typeof v === "bigint" ? v.toString(16) : v)).join(" "));
        const d = rk(o[0]);
        try {
          if ((m === 'bl' || m === 'blr') && F.$matchIndices) delete F.$matchIndices;
          // an inlined fill of a fresh array (fillIdioms)
          if (m === '$fill') { const r = rk(o[1]), fe = F[r], a = fe && fe.k === 'c' ? this.constAs(fe.v, 'v', r) : fe && fe.k === 'rt' ? usedLocal(fe.alias || r) : null; if (a === null) { fail('fill:value'); continue; } if (emitting) st(`${usedLocal('x0')}.fill(${a});`); continue; }
          // a stack string builder's buffer start and inline literals (builderIdioms): the cursor is the string so far
          if (m === '$sbnew') { setRt(d, 'v', '""'); continue; }
          if (m === '$sbcat') { const fe = F[rk(o[1])], a = fe && fe.k === 'rt' ? usedLocal(fe.alias || rk(o[1])) : null; if (a === null) { fail('builder:cursor'); F[d] = RT('?'); continue; } setRt(d, 'v', `${a} + ${JSON.stringify(o[2].v)}`); continue; }
          // ---- frames, polls, stack
          if (m === 'stp' || m === 'ldp') {
            const mem = o[2];
            if (rk(mem.base) === 'sp' || rk(mem.base) === 'x29') {
              const base = F[rk(mem.base)];
              if (!base || base.k !== 'sp') { fail('frame:untracked-sp'); continue; }
              const postImm = o[3] && o[3].t === 'imm' ? Number(o[3].v) : null;   // post-index: ldp x29, x30, [sp], #16
              const pre = i.writeback && !mem.post && postImm === null ? mem.disp : 0;
              const a0 = base.off + (mem.post ? 0 : mem.disp);
              const regs = [rk(o[0]), rk(o[1])];
              regs.forEach((r, j) => {
                const slot = spSlot(a0 + (isW(o[0]) ? 4 : 8) * j);
                if (r === 'x29' || r === 'x30') { if (m === 'stp') F['@' + slot] = F[r]; else if (F['@' + slot]) F[r] = F['@' + slot]; return; }   // frame link: deleted (facts restored)
                if (m === 'stp') { F['@' + slot] = F[r] && F[r].k !== 'rt' ? F[r] : spillFact(F[r]); if (!F[r] || F[r].k === 'rt') { usedLocal(slot); st(`${slot} = ${usedLocal(r)};`); } }
                else { const sf = F['@' + slot]; if (sf && sf.k !== 'rt') F[r] = sf; else { F[r] = sf ? { ...sf } : RT('?'); if (emitting) { usedLocal(r); st(`${r} = ${usedLocal(slot)};`); } } }
              });
              if (i.writeback) F[rk(mem.base)] = { k: 'sp', off: base.off + (mem.post ? mem.disp : pre) };
              if (mem.post && i.writeback) F[rk(mem.base)] = { k: 'sp', off: base.off + mem.disp };
              if (postImm !== null && i.writeback) F[rk(mem.base)] = { k: 'sp', off: base.off + postImm };
              continue;
            }
            { const tad = this.desc.cell.typedArray, bb = F[rk(mem.base)];
              if (m === 'ldp' && tad && bb && bb.k === 'rt' && bb.ta && (mem.disp || 0) === tad.vector && tad.length === tad.vector + 8 && !isW(o[0]) && !isW(o[1]) && !i.writeback) {
                const ob = usedLocal(rk(mem.base)); setRt(rk(o[0]), 'tav', ob); setRt(rk(o[1]), 'w', `${ob}.length`); continue;
              } }
            if (m === 'ldp' && F[rk(mem.base)] && F[rk(mem.base)].k === 'rt' && F[rk(mem.base)].t === 'en' && isW(o[0]) && this.desc.enumerator && [0, 4].every((q) => { const wd = this.desc.enumerator.words[(mem.disp || 0) + q]; return wd && wd !== 'end' && wd !== 'names'; })) { F[rk(o[0])] = { k: 'c', v: 0n }; F[rk(o[1])] = { k: 'c', v: 0n }; continue; }
            if (this.fieldAccess(m === 'ldp', [rk(o[0]), rk(o[1])], [isW(o[0]), isW(o[1])], rk(mem.base), F, mem.disp || 0, isW(o[0]) ? 4 : 8, setRt, st, usedLocal, i.writeback)) continue;
            if (shapeWordPair(this, m, o, i, mem, rk(mem.base), F, setRt, st, usedLocal)) continue;
            if (instanceTablePair(this, m, o, i, mem, F[rk(mem.base)], setRt)) continue;
            if (this.heap.memPair({ m, o, F, i, mem, setRt, st, usedLocal })) continue;
            fail('mem:pair-heap'); if (ENV.RAISE_DEBUG && emitting) console.error('  pair base', rk(mem.base), JSON.stringify(F[rk(mem.base)])); continue;
          }
          if (m === 'mov' && rk(o[1]) === 'sp' || (m === 'add' || m === 'sub') && (rk(o[1]) === 'sp' || rk(o[1]) === 'x29') && o[2].t === 'imm') {
            const base = F[rk(o[1])];
            if (base && base.k === 'sp') { const imm = o[2] ? Number(o[2].v) * (m === 'sub' ? -1 : 1) : 0; F[d] = { k: 'sp', off: base.off + imm }; continue; }
          }
          // a frame past the 12-bit immediate: `mov x16, #-size; add x16, x29, x16` (the overflow check) and
          // `mov x16, #size; sub sp, sp, x16` -- the stack pointer moved by a constant register
          if ((m === 'add' || m === 'sub') && o[2] && o[2].t === 'reg' && !o[3] && F[rk(o[1])] && F[rk(o[1])].k === 'sp' && F[rk(o[2])] && F[rk(o[2])].k === 'c') {
            const k = Number(BigInt.asIntN(64, BigInt(F[rk(o[2])].v)));
            F[d] = { k: 'sp', off: F[rk(o[1])].off + (m === 'sub' ? -k : k) }; continue;
          }
          if (m === 'mov' && d === 'sp') { F.sp = F[rk(o[1])]; continue; }
          if ((m === 'ldr' || m === 'ldur') && d === 'zr') continue;                    // safepoint poll
          if ((m === 'sub' || m === 'add') && rk(o[1]) !== 'x26' && F[rk(o[1])] && F[rk(o[1])].k === 'st' && o[2].t === 'imm') {
            F[d] = { k: 'st', off: F[rk(o[1])].off + (m === 'sub' ? -1 : 1) * Number(o[2].v) * 2 ** immShift(o[2]) }; continue;
          }
          if ((m === 'sub' || m === 'add') && rk(o[1]) === 'x26' && o[2].t === 'imm') {
            const sh = immShift(o[2]);
            F[d] = { k: 'st', off: (m === 'sub' ? -1 : 1) * Number(o[2].v) * 2 ** sh }; continue;
          }
          // Integer literal loads read the code image's inline constant pool.
          const load = i.sem.mem;
          if (load?.literal !== undefined && !load.fp && load.literal >= 0 && load.literal + load.size <= this.img.codeSize) {
            const at = this.img.codeFile + load.literal;
            const word = load.size === 4 ? BigInt(this.img.u32(at)) : this.img.dv.getBigUint64(at, true);
            if (d !== 'zr') F[d] = { k: 'c', v: m === 'ldrsw' ? BigInt.asUintN(64, BigInt.asIntN(32, word)) : word };
            continue;
          }
          if (['ldr', 'ldur', 'str', 'stur', 'ldrb', 'ldurb', 'ldrh', 'ldurh', 'strb', 'sturb', 'strh', 'sturh'].includes(m)) {
            const mem = o[1], br = rk(mem.base), base = F[br];
            if (m === 'ldur' && isW(o[0]) && !mem.index && !i.writeback && typeof base?.shape === 'number') {
              const extension = this.heap.extensionRead(c.ins, k, B.e, base.shape);
              if (extension) {
                delete F[d];
                F[extension.address] = extension;
                k += 2;
                continue;
              }
            }
            if (base?.k === 'extensionSlot' && !isW(o[0])) {
              if (m === 'ldur' && !mem.index && !mem.disp && d === base.word) {
                F[d] = { k: 'c', v: base.bitmap }; continue;
              }
              if (i.addr === base.loadAt) {
                setRt(d, 'v', `Object.getOwnPropertyDescriptor(${usedLocal(base.object)}, ${JSON.stringify(base.field)})?.value`);
                continue;
              }
            }
            if (m === 'ldur' && isW(o[0]) && !mem.index && !mem.disp && base?.k === 'rt' &&
                B.e === k + 3 && this.applyStructureGuard(c, k, br)) {
              F[d] = { k: 'applyStructureGuard' };
              continue;
            }
            // a named VM word (descriptor vm.fields): the iteration-done marker etc.
            if (base && base.k === 'ifld' && base.name === 'vm' && m.startsWith('ld') && this.desc.vm && this.desc.vm.fields) {
              const ix = mem.index ? F[rk(mem.index)] : null, at = (mem.disp || 0) + (ix && ix.k === 'c' && !mem.amt ? Number(ix.v) : 0);
              if ((!mem.index || (ix && ix.k === 'c' && !mem.amt)) && this.desc.vm.fields[at]) { setRt(d, 'v', `$VM.${this.desc.vm.fields[at]}`); continue; }
            }
            if (base && (base.k === 'icw' || (base.k === 'ifld' && base.name === 'vm')) && m.startsWith('ld')) { F[d] = { k: 'icw' }; continue; }
            // a BigInt constant from the per-instance cache (descriptor programTables.bigInts): read as made, the
            // literal itself (the cbz to BigIntConstant(n) is then never taken)
            // (or the cache with a constant byte offset, `lsl x10, x10, #3; ldr x0, [x10, x0]`)
            const bigAt = !mem.index || !m.startsWith('ld') || isW(o[0]) ? null
              : base && base.k === 'bigtab' && F[rk(mem.index)] && F[rk(mem.index)].k === 'c' ? (mem.amt === 3 ? Number(F[rk(mem.index)].v) : !mem.amt ? Number(F[rk(mem.index)].v) / 8 : null)
              : base && base.k === 'c' && !mem.amt && F[rk(mem.index)] && F[rk(mem.index)].k === 'bigtab' ? Number(base.v) / 8 : null;
            if (bigAt !== null && Number.isInteger(bigAt)) {
              const e = this.bigIntConst(bigAt);
              if (e !== null) { setRt(d, 'v', e); F[d].big = true; continue; }
            }
            // the fields of a value known to be a BigInt (a JSBigInt cell), read by inlined compares: the number of
            // 64-bit digits (+8), the sign byte (+6, bit 7 = negative) and the lowest digit's magnitude (+16)
            if (base && base.k === 'rt' && base.big && !mem.index && m.startsWith('ld') && m !== 'ldp') {
              const v = usedLocal(br), at = mem.disp || 0;
              if (at === 8 && isW(o[0]) && (m === 'ldur' || m === 'ldr')) { setRt(d, 'w', `$bigLen(${v})`); continue; }
              if (at === 6 && (m === 'ldurb' || m === 'ldrb')) { setRt(d, 'w', `(${v} < 0n ? 128 : 0)`); continue; }
              if (at === 16 && !isW(o[0]) && (m === 'ldur' || m === 'ldr')) { setRt(d, 'big64', `BigInt.asUintN(64, ${v} < 0n ? -${v} : ${v})`); continue; }
            }
            // the Structure's prototype word: Object.getPrototypeOf of the cell whose structure id it came from (while
            // that register still holds the same value)
            if (base && base.k === 'structw' && base.of && (m === 'ldur' || m === 'ldr') && !isW(o[0]) && !mem.index && this.desc.structure && (mem.disp || 0) === this.desc.structure.prototype && F[base.of] === base.ofFact) { setRt(d, 'v', `Object.getPrototypeOf(${usedLocal(base.of)})`); continue; }
            // a row of a cache table hashed by a JS value's bits (Object.create's structure-per-prototype cache): empty
            if (base && base.k === 'vhash' && m.startsWith('ld') && m !== 'ldp') { F[d] = { k: 'c', v: 0n, emptyCache: true }; continue; }
            if (base && base.k === 'structw' && m.startsWith('ld')) { F[d] = { k: 'structw' }; if (m === 'ldp') F[rk(o[1])] = { k: 'structw' }; continue; }
            // one-character strings by a computed char code
            if (mem.index && base && base.k === 'ifld' && base.name === 'singleCharacterStrings' && m.startsWith('ld') && !isW(o[0]) && mem.amt === 3) {
              const ie = this.intExpr({ ...mem.index, shift: undefined }, F, usedLocal, false);
              if (ie) { setRt(d, 'v', `String.fromCharCode(${ie.e})`); continue; }
            }
            // a map's storage plus a found entry's offset: the entry's value word is map.get(key)
            if (base && base.k === 'rt' && base.t === 'mv' && m.startsWith('ld') && (m === 'ldur' || m === 'ldr') && !isW(o[0]) && !mem.index) { setRt(d, 'v', usedLocal(br)); continue; }
            if (base && base.k === 'st' && m.startsWith('ldurh') || base && base.k === 'st' && m === 'ldrh') { F[d] = { k: 'icw' }; continue; }
            // the words of an enumerator raised code made ($forIn): 0, except the name count (descriptor enumerator)
            if (base && base.k === 'rt' && base.t === 'en' && m.startsWith('ld') && !mem.index && this.desc.enumerator) {
              const wd = this.desc.enumerator.words[mem.disp || 0];
              if (wd === 'end' && isW(o[0])) { setRt(d, 'w', `${usedLocal(br)}.n`); continue; }
              if (wd === 'names') { F[d] = { k: 'opaque', why: 'enumerator:names' }; continue; }
              if (wd) { F[d] = { k: 'c', v: 0n }; continue; }
            }
            // an object's layout flags word hashed with its structure id (the enumerator cache's row): a structure word
            if (base && base.k === 'rt' && base.t === 'v' && (m === 'ldur' || m === 'ldr') && isW(o[0]) && !mem.index && (mem.disp || 0) === this.desc.cell.layoutFlagsWord && typeof base.shape !== 'number' && c.ins[k + 1]) {
              const nx = c.ins[k + 1], sids = nx.mnemonic === 'add' && nx.ops[2] && nx.ops[2].t === 'reg' ? [nx.ops[1], nx.ops[2]].map(rk) : [];
              if (sids.includes(d) && sids.some((q) => q !== d && F[q] && F[q].k === 'sid' && F[q].of === br)) { F[d] = { k: 'sid', of: br }; continue; }
              // its indexing mode masked out (`and wN, w, #0x7ffffff`, for-in's indexed-names fast path): a structure
              // word, the compare goes toward the generic path
              if (nx.mnemonic === 'and' && rk(nx.ops[1]) === d && nx.ops[2] && nx.ops[2].t === 'imm' && BigInt(nx.ops[2].v) === 0x7ffffffn) { F[d] = { k: 'structw' }; continue; }
            }
            // a cell's structure id (u32 at 0) is only compared with an inline cache's: see compare()
            if (base && base.k === 'rt' && base.t === 'v' && (m === 'ldur' || m === 'ldr') && isW(o[0]) && !mem.index && (mem.disp || 0) === 0) { F[d] = { k: 'sid', of: br, ofFact: base }; continue; }
            // the same of a value the raiser has no type for, when the next two instructions make it a Structure
            // (`ldur xS, [x26, #-0x10]; orr wD, wD, xS`): only a cell's id is or'd with the structure heap base
            if (base && base.k === 'rt' && (m === 'ldur' || m === 'ldr') && isW(o[0]) && !mem.index && (mem.disp || 0) === 0 && this.desc.structure && c.ins[k + 2]) {
              const n1 = c.ins[k + 1], n2 = c.ins[k + 2];
              if ((n1.mnemonic === 'ldur' || n1.mnemonic === 'ldr') && n1.ops[1].t === 'mem' && rk(n1.ops[1].base) === 'x26' && (n1.ops[1].disp || 0) === this.desc.structure.heapBaseStatic
                && n2.mnemonic === 'orr' && [rk(n2.ops[1]), rk(n2.ops[2])].includes(d) && [rk(n2.ops[1]), rk(n2.ops[2])].includes(rk(n1.ops[0]))) { F[d] = { k: 'sid', of: br, ofFact: base }; continue; }
            }
            // a per-class prototype cache (a table a static word points at): empty in raised code, so the code
            // falls into its ->GetClassPrototype call
            if (mem.index && m.startsWith('ld') && !isW(o[0]) && c.ins[k + 1] && c.ins[k + 1].mnemonic === 'cbnz' && rk(c.ins[k + 1].ops[0]) === d && this.missCalls(c.start + 4 * (k + 2), /->GetClassPrototype$/)) { F[d] = { k: 'c', v: 0n }; continue; }
            // the same with the call out of line (`cbz xD, L`, L: the register-preserving thunk; 2.1.339 f1601)
            if (mem.index && m.startsWith('ld') && !isW(o[0]) && c.ins[k + 1] && c.ins[k + 1].mnemonic === 'cbz' && rk(c.ins[k + 1].ops[0]) === d && this.missCalls(c.ins[k + 1].sem.br.target, /->GetClassPrototype$/)) { F[d] = { k: 'c', v: 0n }; continue; }
            // a builtin value slot (a table a static word points at, indexed or through a precomputed address):
            // filled by ->Fill[Watched]BuiltinValue on the cbz path
            if (m.startsWith('ld') && !isW(o[0]) && c.ins[k + 1] && c.ins[k + 1].mnemonic === 'cbz' && rk(c.ins[k + 1].ops[0]) === d) {
              const bv = this.builtinValueAt(c.ins[k + 1].sem.br.target);
              if (bv) { setRt(d, 'v', `$B(${JSON.stringify(bv)})`); continue; }
            }
            if (base && base.k === 'bfp' && !mem.index && m.startsWith('ld') && (m === 'ldur' || m === 'ldr') && !isW(o[0]) && (mem.disp || 0) % 8 === 0) { setRt(d, d.startsWith('d') ? 'f' : 'v', `${base.of}[${base.e} + ${(mem.disp || 0) / 8}]`); continue; }
            // the characters of an 8-bit string (the local holds the string): code units, little-endian
            if (base && base.k === 'rt' && base.t === 'sch' && m.startsWith('ld') && /^ldu?r[bh]?$/.test(m)) {
              const n = m.endsWith('b') ? 1 : m.endsWith('h') ? 2 : isW(o[0]) ? 4 : 8, sv = usedLocal(br);
              // eight characters at once: a BigInt word (type 'q'), compared whole against a constant (a long case label)
              if (!mem.index && n === 8) { setRt(d, 'q', `$chars8(${sv}, ${mem.disp || 0})`); continue; }
              if (!mem.index) { setRt(d, 'w', `$chars(${sv}, ${mem.disp || 0}, ${n})`); continue; }
              if (n === 1 && !mem.amt) { const ie = this.intExpr({ ...mem.index, shift: undefined }, F, usedLocal, false); if (ie) { setRt(d, 'w', `$chars(${sv}, ${ie.e}, 1)`); continue; } }
            }
            if (base && base.k === 'rt' && base.t === 'scho' && !mem.index && /^ldu?r[bh]?$/.test(m)) {
              const n = m.endsWith('b') ? 1 : m.endsWith('h') ? 2 : isW(o[0]) ? 4 : 8, sv = usedLocal(br);
              setRt(d, 'w', `$chars(${sv}[0], ${sv}[1] + ${mem.disp || 0}, ${n})`); continue;
            }
            if (mem.index && m === 'ldr' && isW(o[0])) {
              const index = F[rk(mem.index)];
              // In the commuted form the byte offset is already scaled and the table is the index register.
              const tableOnBase = base?.k === 'ifld' && base.name === 'closureTable';
              const tableOnIndex = index?.k === 'ifld' && index.name === 'closureTable';
              const bytes = tableOnBase && index?.k === 'c' ? index.v << BigInt(mem.amt || 0)
                : tableOnIndex && base?.k === 'c' && !mem.amt ? base.v : null;
              if (bytes !== null && bytes >= 0n && bytes % 4n === 0n && bytes / 4n <= 0xffffffffn) {
                // The empty-slot path passes the closure number to ClosureOfTable in x1.
                const nx = c.ins[k + 1], num = this.noRecords && nx?.mnemonic === 'cbz' && rk(nx.ops[0]) === d ? this.closureOfTableAt(nx.sem.br.target) : null;
                if (num !== null || tableOnBase || !this.noRecords) {
                  F[d] = num !== null ? { k: 'ctw', n: num, num: true } : { k: 'ctw', n: Number(bytes / 4n) };
                  continue;
                }
              }
            }
            // a closure's captured values (words 2.. of the callee cell; x10 at entry)
            if (base && base.k === 'rt' && (base.callee || base.deferredMethod) && (m === 'ldur' || m === 'ldr') && !isW(o[0]) && !mem.index && (mem.disp || 0) >= 16 && (mem.disp || 0) % 8 === 0) {
              setRt(d, 'v', `${usedLocal(br)}.$c[${(mem.disp - 16) / 8}]`);
              const ck = base.callee && this.capKeyOf(f, (mem.disp - 16) / 8);
              if (ck) this.dep('c' + ck, this.capShapes.get(ck));
              if (ck && this.capShapes.has(ck)) { if (typeof this.capShapes.get(ck) === 'number') F[d].shape = this.capShapes.get(ck); } else if (ck) this.capAsked.add(f);
              continue;
            }
            if (mem.index && this.heap.memIndexed({ m, o, F, d, i, mem, br, base, setRt, st, usedLocal, fail, emitting, R: this })) continue;
            // The literal match just saved a vector of capture start/end pairs.
            const matchVector = this.desc.regexpMatch;
            if (F.$matchIndices && matchVector && /^ldu?r$/.test(m) && !isW(o[0]) && !i.writeback) {
              if (!mem.index && br === 'x26' && mem.disp === matchVector.vm) { F[d] = { k: 'matchVM' }; continue; }
              if (base?.k === 'matchVM' && (mem.index
                ? !mem.amt && F[rk(mem.index)]?.k === 'c' && Number(F[rk(mem.index)].v) === matchVector.offset
                : mem.disp === matchVector.offset)) {
                setRt(d, 'matchVector', usedLocal('$matchIndices'));
                continue;
              }
            }
            if (mem.index) {
              // a site constant cached in a table of words (`ldr xT, [x26, #tab]; mov xI, #n; ldr wB, [xT, xI, lsl #2];
              // add xC, x25, xB, lsl #3; cbz wB, make`, make = `bl CreateConstantAtSite; udf #n`; 2.1.339 f2231, a
              // switch over string constants): as the statics-word form (findSiteConstants), the word is constant n
              if (mem.index && m.startsWith('ld') && isW(o[0]) && mem.amt === 2 && F[rk(mem.index)] && F[rk(mem.index)].k === 'c' && !this.heap.off('site-table')) {
                const n = Number(F[rk(mem.index)].v), a1 = c.ins[k + 1], a2 = c.ins[k + 2];
                const cbzOf = [a1, a2].find((q) => q && q.mnemonic === 'cbz' && rk(q.ops[0]) === d && q.sem.br);
                if (cbzOf && a1 && a1.mnemonic === 'add' && rk(a1.ops[1]) === 'x25' && a1.ops[2] && a1.ops[2].t === 'reg' && rk(a1.ops[2]) === d) {
                  let mk = cbzOf.sem.br.target, bl = decode(this.img.word(mk), mk);
                  if (bl.mnemonic === 'b' && bl.sem.br) { mk = bl.sem.br.target; bl = decode(this.img.word(mk), mk); }
                  const ud = decode(this.img.word(mk + 4), mk + 4), t = bl.mnemonic === 'bl' && bl.sem.br ? bl.sem.br.target : null;
                  const mm = t !== null && ud.mnemonic === 'udf' && Number(ud.ops[0].v) === n ? /^CreateConstantAtSite\.(String|BuiltinCell|Key)\((x\d+)\)$/.exec(refineStub(this, this.stubName(t), t) || '') : null;
                  if (mm) { F[d] = { k: 'csite', n, kind: mm[1] }; continue; }
                }
              }
              // a module state byte at a ModuleID held in a register (`mov x17, #id; ldrb w0, [states, x17]`, 2.1.339 f4)
              if (base && base.k === 'rt' && base.t === 'modst' && /^ldu?rb$/.test(m) && !mem.disp && !mem.amt && F[rk(mem.index)] && F[rk(mem.index)].k === 'c') { setRt(d, 'w', `($modState.get(${Number(F[rk(mem.index)].v)}) || 0)`); continue; }
              // element i of an object's butterfly (the local holds the object itself, type 'bf'): obj[i]
              if (base && base.k === 'rt' && base.t === 'bf' && mem.ext === 'lsl' && mem.amt === 3 && !mem.disp) {
                const ie = this.intExpr({ ...mem.index, shift: undefined }, F, usedLocal, false);
                if (ie) {
                  if (m === 'ldr') { setRt(d, d.startsWith('d') ? 'f' : 'v', `${usedLocal(br)}[${ie.e}]`); continue; }
                  if (m === 'str') { const sf = F[d]; const e = sf && sf.k === 'c' ? this.constAs(sf.v, d.startsWith('d') ? 'f' : 'v', d) : sf && sf.k === 'rt' ? usedLocal(d) : null; if (e !== null) { st(`${usedLocal(br)}[${ie.e}] = ${e};`); continue; } }
                }
              }
              // the per-site constructed-prototype cache (construct.protoCacheStatic): raised code never hits it, so the
              // code asks GetConstructPrototype for new.target's prototype (the same value)
              if (m === 'ldr' && base && base.k === 'rt' && this.desc.construct && base.staticOff === this.desc.construct.protoCacheStatic) { F[d] = { k: 'c', v: 0n }; continue; }
              // an unmodelled table read: no code, an opaque fact; whatever consumes it reports the fallback
              // (the usual consumer is an engine word of a new cell, which is dropped)
              if (m.startsWith('ld') && d !== 'zr') { F[d] = { k: 'opaque', why: 'mem:indexed' }; continue; }
              fail('mem:indexed'); F[d] = RT('?'); continue;
            }
            if (base && base.k === 'pc' && m.startsWith('ld')) {
              const a = this.img.codeFile + base.v + (mem.disp || 0);
              if (d.startsWith('d')) { F[d] = RT('f'); if (emitting) { usedLocal(d); st(`${d} = ${numText(this.img.dv.getFloat64(a, true))};`); } }
              else F[d] = { k: 'c', v: this.img.dv.getBigUint64(a, true) };
              continue;
            }
            const isLoad = m.startsWith('ld');
            if (base && (base.k === 'sp' || base.k === 'st')) {
              const off = base.off + (mem.disp || 0);
              const slot = base.k === 'sp' ? `s${off < 0 ? 'm' + -off : off}` : `S${off < 0 ? 'm' + (-off).toString(16) : off.toString(16)}`;
              const inst = base.k === 'st' && off >= 0 && off < this.desc.instance.staticsAbove;
              if (inst && !isLoad) { fail('statics:store-instance-area'); continue; }
              if (base.k === 'st' && isLoad && off === this.desc.instance.offset) { F[d] = { k: 'inst' }; continue; }
              if (inst && isLoad && this.desc.instance.constants && this.desc.instance.constants[off] !== undefined) { F[d] = { k: 'c', v: BigInt(this.desc.instance.constants[off]) }; continue; }
              if (inst && isLoad && this.desc.instance.fields && this.desc.instance.fields[off]) { F[d] = { k: 'ifld', name: this.desc.instance.fields[off] }; continue; }
              if (inst && isLoad) { fail('statics:instance-field@' + off.toString(16)); F[d] = RT('?'); continue; }
              if (isLoad && base.k === 'st' && !isW(o[0]) && m !== 'ldp' && this.desc.programTables?.bigInts && off === this.desc.programTables.bigInts.tableStatic) { F[d] = { k: 'bigtab' }; continue; }
              if (isLoad && base.k === 'st' && isW(o[0]) && this.siteSlots && this.siteSlots.has(off)) { F[d] = { k: 'csite', ...this.siteSlots.get(off) }; continue; }
              // a static word the loader fills (descriptor instance.staticValues): its JS value
              const sv = this.desc.instance.staticValues;
              if (isLoad && base.k === 'st' && !isW(o[0]) && !d.startsWith('d') && sv && sv[off] !== undefined && !F['@' + slot]) { setRt(d, 'v', JSON.stringify(sv[off])); if (typeof sv[off] === 'string') F[d].isStr = true; continue; }
              // the module state bytes (descriptor programTables.modules.statesStatic): a byte load at a ModuleID is the raised
              // runtime's $modState of that module (3 = evaluated)
              const EN = this.desc.enumerator;
              if (isLoad && base.k === 'st' && EN && !isW(o[0]) && m !== 'ldp' && off === EN.cacheStatic) { F[d] = { k: 'structw' }; continue; }
              if (isLoad && base.k === 'st' && EN && !isW(o[0]) && m !== 'ldp' && off === EN.emptyStatic) { setRt(d, 'en', '$forIn(null)'); continue; }
              if (isLoad && base.k === 'st' && this.desc.programTables?.modules && off === this.desc.programTables.modules.statesStatic && !isW(o[0])) { F[d] = RT('modst'); continue; }
              // an inline allocator (`ldr xA, [x26, #S]; cbz xA, slow; ldp xF, xE, [xA, #0x18]`: the free cell and the
              // end of a size class's block): raised code has none, so the code takes the slow path (ObjectCreate & co.)
              if (isLoad && base.k === 'st' && !isW(o[0]) && m === 'ldr' && c.ins[k + 2] && c.ins[k + 1].mnemonic === 'cbz' && rk(c.ins[k + 1].ops[0]) === d
                && c.ins[k + 2].mnemonic === 'ldp' && c.ins[k + 2].ops[2].t === 'mem' && rk(c.ins[k + 2].ops[2].base) === d && c.ins[k + 2].ops[2].disp === 0x18) { F[d] = { k: 'c', v: 0n }; continue; }
              // the string-constant cache (u32 compressed cells, one per string constant, at x26 + the base the
              // CreateConstant.String(xN) entries add): a word read there is that constant (2.1.339 f67100, an inlined
              // `p !== "default"` compares the key with the cached atom first)
              if (isLoad && base.k === 'st' && isW(o[0]) && m !== 'ldp' && off > 0) {
                const cb = this.strCacheBase(), n = cb !== null && off >= cb && (off - cb) % 4 === 0 ? (off - cb) / 4 : null, sv = n !== null && this.text ? this.text.stringConstant(n) : null;
                if (sv !== null && sv !== undefined) { setRt(d, 'v', this.strConst(n)); F[d].cptr = true; F[d].isStr = true; continue; }
              }
              if (isLoad) {
                const sf = F['@' + slot];
                if (sf && sf.k !== 'rt') {
                  if (d.startsWith('d') && sf.k === 'c') { const x = f64bits(sf.v); F[d] = RT('f'); if (emitting) { usedLocal(d); st(`${d} = ${numText(x)};`); } }
                  else F[d] = sf;
                } else {
                  if (base.k === 'st') this.statics.add(slot);
                  F[d] = d.startsWith('d') ? RT('f') : base.k === 'sp' && sf ? { ...sf } : RT(sf ? sf.t : '?');
                  if (base.k === 'st' && !sf) F[d].staticOff = off;
                  if (base.k === 'st' && !d.startsWith('d')) F[d].staticSlot = slot;
                  // a static every raised store filled with one kind of object (a module's `const x = require(..)`)
                  // what this body stored there (its layout: a lazily made object's fields are read after the store)
                  if (base.k === 'st' && sf && sf.k === 'rt' && !d.startsWith('d')) { if (sf.shape !== undefined) F[d].shape = sf.shape; if (sf.coll) F[d].coll = true; }
                  const gs = base.k === 'st' && (!sf || (sf.k === 'rt' && sf.t === 'v' && sf.shape === undefined)) && !d.startsWith('d') ? this.dep('s' + slot, this.staticFacts && this.staticFacts.get(slot)) : null;
                  if (gs) { F[d].t = gs.t; if (gs.shape !== undefined) F[d].shape = gs.shape; if (gs.coll) F[d].coll = true; }   // a module's `const s = new Set(..)`
                  if (emitting) { usedLocal(d); st(`${d} = ${base.k === 'sp' ? usedLocal(slot) : '$S.' + slot};`); }
                }
              } else {
                const src = rk(o[0]);
                const sf = F[src];
                if (base.k === 'st') {
                  this.statics.add(slot);
                  const e = src === 'zr' ? '0' : sf && sf.k === 'c' ? (src.startsWith('d') ? numText(f64bits(sf.v)) : this.constAs(sf.v, 'num?', slot)) : sf && sf.k === 'rt' ? usedLocal(src) : null;
                  if (e === null) { fail('statics:store-symbolic'); continue; }
                  // undefined / null stored as a lazily-initialised static's "not yet" mark: the JS value (its
                  // readers test `=== undefined || === 10`), not the double with those bits
                  if (sf && sf.k === 'c' && !src.startsWith('d') && (sf.v === 10n || sf.v === 2n)) { F['@' + slot] = RT('v'); st(`$S.${slot} = ${sf.v === 10n ? 'undefined' : 'null'};`); }
                  // false / true (a module's `let x = false`; as double bits they would be denormals), and a narrow
                  // store (strb / strh / 32-bit str: an initialised-binding flag byte, a count): the integer
                  else if (sf && sf.k === 'c' && !src.startsWith('d') && (sf.v === 6n || sf.v === 7n) && !isW(o[0]) && (m === 'str' || m === 'stur')) { F['@' + slot] = RT('v'); st(`$S.${slot} = ${sf.v === 7n ? 'true' : 'false'};`); }
                  else if (sf && sf.k === 'c' && !src.startsWith('d') && (/^stu?r[bh]$/.test(m) || isW(o[0]))) { F['@' + slot] = RT('w'); st(`$S.${slot} = ${Number(sf.v & (m.endsWith('b') ? 0xffn : m.endsWith('h') ? 0xffffn : 0xffffffffn))};`); }
                  // a small constant in a full word (an int64 slot: a module's `export const v = 42`): as double
                  // bits it would be a denormal, which no program stores; readers take the slot as an integer
                  // a boxed int32 (number tag 0xfffe in the top 16 bits; as double bits a NaN, which no program stores so):
                  // a JSValue static (`export let count = 1`), read back through the int32 test
                  else if (sf && sf.k === 'c' && !src.startsWith('d') && !isW(o[0]) && (m === 'str' || m === 'stur') && (sf.v >> 48n) === 0xfffen) { F['@' + slot] = RT('v'); st(`$S.${slot} = ${Number(BigInt.asIntN(32, sf.v))};`); }
                  else if (sf && sf.k === 'c' && !src.startsWith('d') && sf.v > 0n && sf.v < 1n << 32n) { this.staticInit.set(slot, sf.v); F['@' + slot] = RT('i'); st(`$S.${slot} = ${Number(sf.v)};`); }
                  else if (sf && sf.k === 'c' && !src.startsWith('d')) { this.staticInit.set(slot, sf.v); F['@' + slot] = RT('f'); st(`$S.${slot} = ${numText(f64bits(sf.v))};`); }
                  else {
                    F['@' + slot] = RT(sf ? sf.t : '?'); st(`$S.${slot} = ${e};`);
                    if (sf && sf.k === 'rt' && sf.t === 'v') { if (sf.shape !== undefined) F['@' + slot].shape = sf.shape; if (sf.coll) F['@' + slot].coll = true; }
                    if (emitting) {
                      // per storing function, so raising a function again replaces what its earlier body stored (a
                      // store raised before the callee's return shape was known no longer pins the meet to no shape)
                      const nf = sf && sf.k === 'rt' && sf.t === 'v' ? { t: 'v', shape: sf.shape, coll: !!sf.coll } : null;
                      const SB = this.staticBy || (this.staticBy = new Map()), by = SB.get(slot) || (SB.set(slot, new Map()), SB.get(slot)), prev = by.get(this.curFn);
                      by.set(this.curFn, prev === undefined || !this._staticFresh.has(slot) ? nf : meetStatic(prev, nf)); this._staticFresh.add(slot);
                      (this.staticOwn || (this.staticOwn = new Map())).set(this.curFn, (this.staticOwn.get(this.curFn) || new Set()).add(slot));
                      this.restatic(slot);
                    }
                  }
                } else {
                  F['@' + slot] = sf && sf.k !== 'rt' ? sf : spillFact(sf);
                  if (!sf || sf.k === 'rt') { usedLocal(slot); st(`${slot} = ${usedLocal(src)};`); }
                }
              }
              continue;
            }
            // a typed array's mode byte (descriptor cell.typedArray): 0 for a host typed array (fast, not detached), else 7
            // (the compiled code's slow path); its base is then read as a typed array (vector / length words)
            const tad = this.desc.cell.typedArray;
            if (isLoad && (m === 'ldurb' || m === 'ldrb') && tad && mem.disp === tad.mode && !mem.index && base && base.k === 'rt' && (base.t === 'v' || base.t === '?')) {
              const ob = usedLocal(br), fb = { ...base, ta: true }; setRt(d, 'w', `$taMode(${ob})`); if (rk(o[0]) !== br) F[br] = fb; continue;
            }
            if (isLoad && (m === 'ldur' || m === 'ldr') && tad && base && base.k === 'rt' && base.ta && !mem.index && !d.startsWith('d') && (mem.disp === tad.vector || mem.disp === tad.length)) {
              const ob = usedLocal(br);
              if (mem.disp === tad.vector) setRt(d, 'tav', ob); else setRt(d, 'w', `${ob}.length`);
              continue;
            }
            if (isLoad && (m === 'ldurb' || m === 'ldrb') && mem.disp === this.desc.cell.typeByte && base && base.k === 'rt') { F[d] = { k: 'jt', of: br }; continue; }
            // the cell's inline TypeInfo flags byte (tested bit by bit: OverridesGetCallData, MasqueradesAsUndefined)
            if (isLoad && (m === 'ldurb' || m === 'ldrb') && this.desc.cell.inlineFlagsByte !== undefined && mem.disp === this.desc.cell.inlineFlagsByte && base && base.k === 'rt') { F[d] = { k: 'tif', of: br }; continue; }
            // one byte of a known shape word (a field store's transition check tests bit 23 of the word through
            // byte +2: set for every -shape word, so the in-place path is skipped)
            if (isLoad && (m === 'ldurb' || m === 'ldrb') && !mem.index && base && base.k === 'rt' && typeof base.shape === 'number'
              && (mem.disp || 0) > this.desc.jsvalue.shapeWordOffset && (mem.disp || 0) < this.desc.jsvalue.shapeWordOffset + 4) {
              F[d] = { k: 'c', v: (BigInt(-base.shape) & 0xffffffffn) >> BigInt(8 * ((mem.disp || 0) - this.desc.jsvalue.shapeWordOffset)) & 0xffn }; continue;
            }
            if (isLoad && (m === 'ldurb' || m === 'ldrb') && !mem.index && base && base.k === 'rt' && (base.t === 'v' || base.t === '?') && !base.coll && !base.ta && !base.isStr
              && (mem.disp || 0) === this.desc.jsvalue.shapeWordOffset + 2) {
              setRt(d, 'w', `(($shape(${usedLocal(br)}) >>> 16) & 255)`); continue;
            }
            // the shape word of an object the compiled code laid out (-shape; 0 for any other value)
            if (isLoad && (m === 'ldur' || m === 'ldr') && isW(o[0]) && mem.disp === this.desc.jsvalue.shapeWordOffset && base && base.k === 'rt' && (base.t === 'v' || base.t === '?')) {
              if (typeof base.shape === 'number') { F[d] = { k: 'c', v: BigInt(-base.shape) & 0xffffffffn }; continue; }
              setRt(d, 'w', `$shape(${usedLocal(br)})`); F[d].shapeOf = br; F[d].ofFact = base; continue;
            }
            // the 32-bit flags word of an object the compiled code laid out (descriptor cell.layoutFlagsWord): a
            // field store's fast path tests one bit of it before writing in place; an object raised code made is
            // never in that state, and the slow path (PutById) does the same JS store
            // A field initializer counts its progress in that word (2.1.339 f1960: `ldur w0, [o, #8]; cmp w0, #K;
            // b.ne SLOW; mov w0, #K + 0x8000; stur w0, [o, #8]`, then the field store): a store of a constant there
            // is kept as a fact of the object's register and read back; it is not a JS field
            if (isLoad && (m === 'ldur' || m === 'ldr') && isW(o[0]) && this.desc.cell.layoutFlagsWord !== undefined && mem.disp === this.desc.cell.layoutFlagsWord && !mem.index && base && base.k === 'rt' && typeof base.shape === 'number') { F[d] = { k: 'c', v: base.flagsWord !== undefined ? base.flagsWord : 0n }; continue; }
            if (!isLoad && (m === 'stur' || m === 'str') && isW(o[0]) && this.desc.cell.layoutFlagsWord !== undefined && mem.disp === this.desc.cell.layoutFlagsWord && !mem.index && base && base.k === 'rt' && typeof base.shape === 'number'
              && !(this.layoutFields(base.shape) && this.layoutFields(base.shape).has(mem.disp)) && !this.heap.off('flags-word-store')) {
              const v = rk(o[0]) === 'zr' || rk(o[0]) === 'wzr' ? { k: 'c', v: 0n } : F[rk(o[0])];
              if (v && v.k === 'c') { const nf = { ...base, flagsWord: BigInt.asUintN(32, v.v) }; for (const r of Object.keys(F)) if (F[r] === base) F[r] = nf; continue; }
            }
            if (isLoad && base && base.k === 'ifld' && (m === 'ldr' || m === 'ldur')) {
              const e = this.instanceTableLoad(base.name, mem.disp || 0);
              if (e !== null) { setRt(d, 'v', e); F[d].big = true; continue; }
            }
            // JSC object layout read as JS: the indexing-type byte is taken as "contiguous array" (every
            // element a JS value), the butterfly word becomes the object itself (type 'bf'), and the
            // butterfly's length / capacity / element words become obj.length / (large) / obj[k]
            const L = this.desc.cell;
            // a slot of a scope cell whose layout is known: a field, not a butterfly word
            if (base && base.k === 'rt' && typeof base.shape === 'number' && (mem.disp || 0) < 16 && !mem.index && this.layoutFields(base.shape)?.get(mem.disp || 0)?.scope
              && this.fieldAccess(isLoad, [d], [isW(o[0])], br, F, mem.disp || 0, isW(o[0]) ? 4 : 8, setRt, st, usedLocal, false)) continue;
            if (base && base.k === 'rt' && (base.t === 'v' || base.t === '?') && isLoad) {
              if ((m === 'ldurb' || m === 'ldrb') && mem.disp === L.indexingTypeByte) { F[d] = { k: 'c', v: BigInt(L.contiguousArrayIndexingType) }; continue; }
              // the whole header word (indexing type, JSType, inline flags): an array with the default iteration
              if ((m === 'ldur' || m === 'ldr') && isW(o[0]) && mem.disp === L.indexingTypeByte && L.arrayHeaderWord !== undefined) { F[d] = { k: 'c', v: BigInt(L.arrayHeaderWord) }; continue; }
              if ((m === 'ldur' || m === 'ldr') && mem.disp === L.butterfly && !d.startsWith('d') && !isW(o[0])) { setRt(d, 'bf', usedLocal(br)); if (base.isStr) F[d].str = true; continue; }
            }
            // a Set / Map (fact .coll): the storage word is non-null while it holds entries and the
            // storage's live count is its .size (offsets in the descriptor: cell.collection)
            if (base && base.k === 'rt' && base.t === 'modst' && isLoad && /^ldu?rb$/.test(m)) { setRt(d, 'w', `($modState.get(${mem.disp || 0}) || 0)`); continue; }
            const CL = L.collection;
            if (CL && base && base.k === 'rt' && base.t === 'v' && base.coll && isLoad && (m === 'ldur' || m === 'ldr') && !isW(o[0]) && mem.disp === CL.storage) { setRt(d, 'cs', usedLocal(br)); continue; }
            if (CL && base && base.k === 'rt' && base.t === 'cs' && isLoad && isW(o[0]) && mem.disp === CL.liveCount) { setRt(d, 'w', `${usedLocal(br)}.size`); continue; }
            // a string's impl word (the 'bf' word of a string): never a rope in raised code; its characters
            // (type 'sch': the local holds the string), length and flags (8-bit) as JS
            const SI = L.stringImpl;
            if (SI && base && base.k === 'rt' && base.t === 'bf' && isLoad && base.str) {
              const disp = mem.disp || 0, obj = usedLocal(br);
              if (disp === SI.characters && !isW(o[0])) { setRt(d, 'sch', obj); continue; }
              if (disp === SI.length && isW(o[0])) { setRt(d, 'w', `${obj}.length`); continue; }
              if (disp === SI.flags && isW(o[0])) { F[d] = { k: 'c', v: BigInt(SI.flags8Bit) }; continue; }
            }
            if (base && base.k === 'rt' && base.t === 'bf') {
              const disp = mem.disp || 0, obj = usedLocal(br);
              if (isLoad && disp === -8 && isW(o[0])) { setRt(d, 'w', `${obj}.length`); continue; }
              if (isLoad && disp === -4 && isW(o[0])) { F[d] = { k: 'c', v: 0x7fffffffn }; continue; }
              if (isLoad && disp >= 0 && disp % 8 === 0 && (m === 'ldur' || m === 'ldr') && !isW(o[0])) { setRt(d, d.startsWith('d') ? 'f' : 'v', `${obj}[${disp / 8}]`); continue; }
              if (!isLoad && disp === -8 && isW(o[0])) { const ie = this.intExpr(o[0], F, usedLocal, true); if (ie) { st(`${obj}.length = ${ie.e};`); continue; } }
              if (!isLoad && disp >= 0 && disp % 8 === 0 && (m === 'stur' || m === 'str') && !isW(o[0])) {
                const sf = F[d]; const e = d === 'zr' ? null : sf && sf.k === 'c' ? this.constAs(sf.v, d.startsWith('d') ? 'f' : 'v', d) : sf && sf.k === 'rt' ? usedLocal(d) : null;
                if (e !== null) { st(`${obj}[${disp / 8}] = ${e};`); continue; }
              }
            }
            // an inlined Promise.resolve(v): the compiled code fills the new promise's words itself
            // (JSPromise: result +0x18, then the flags word +0x10 = fulfilled): settle it with the result
            if (!isLoad && base && base.k === 'rt' && base.newPromise && (m === 'stur' || m === 'str') && !isW(o[0])) {
              const sf = F[d], disp = mem.disp || 0;
              if (disp === 0x10 && sf && sf.k === 'c') continue;
              const e = disp === 0x18 ? (d === 'zr' ? null : sf && sf.k === 'c' ? this.constAs(sf.v, 'v', d) : sf && sf.k === 'rt' ? usedLocal(d) : null) : null;
              if (e !== null) { st(`$settle(${usedLocal(br)}, ${e});`); continue; }
            }
            if (/^(ldu?rb|stu?rb)$/.test(m) && !mem.index && this.boolField(isLoad, d, br, F, mem.disp || 0, setRt, st, usedLocal)) continue;
            if (['ldr', 'ldur', 'str', 'stur'].includes(m) && this.fieldAccess(isLoad, [d], [isW(o[0])], br, F, mem.disp || 0, 8, setRt, st, usedLocal, i.writeback)) continue;
            if (this.heap.mem({ m, o, F, d, i, mem, br, base, isLoad, setRt, st, usedLocal, ins: c.ins, k })) continue;
            if (isLoad && compressedEmptyLoad(this, { i, F, d, mem, br, base, setRt, usedLocal, ins: c.ins, k, end: B.e })) continue;
            // A function identity guard compares the cell's word at +0x24 with a compiled closure word.
            // With image-wide closure numbers we can look up that word on the raised function.
            if (isLoad && isW(o[0]) && (mem.disp || 0) === 0x24 && !mem.index && base && base.k === 'rt' && base.t === 'v' && !this.heap.off('code-identity')) {
              const nx = [1, 2, 3].map((q) => c.ins[k + q]).filter(Boolean);
              if (nx.some((q) => q.mnemonic === 'cmp' && rk(q.ops[0]) === d && isW(q.ops[0])) && nx.some((q) => q.mnemonic === 'movk')) {
                setRt(d, 'w', this.noRecords ? `$codeIdentity(${usedLocal(br)})` : '-1'); continue;
              }
            }
            fail(isLoad ? 'mem:heap-load' : 'mem:heap-store'); if (ENV.RAISE_DEBUG && emitting) console.error('  base', (c.start + 4 * k).toString(16), m, br, JSON.stringify(base, (k, v) => typeof v === 'bigint' ? v.toString(16) : v)); if (isLoad) F[d] = RT('?'); continue;
          }
          // ---- constants and moves
          if (m === 'mov' || m === 'movz' || m === 'movn' || m === 'movk') {
            if (o[0].k === 'v' || o[0].k === 'd') {
              if (o[1].t === 'imm') { F[d] = { k: 'c', v: BigInt(o[1].v) & M64 }; continue; }
            }
            if (o[1].t === 'imm') {
              let v = BigInt(o[1].v);
              const sh = BigInt(immShift(o[1]));
              if (m === 'movk') {
                const prev = F[d];
                if (!prev || prev.k !== 'c') { fail('alu:movk-runtime'); F[d] = RT('?'); continue; }
                const mask = 0xffffn << sh;
                v = (prev.v & ~mask) | ((v << sh) & mask);
              } else if (m === 'movn') v = ~(v << sh);
              else v = v << sh;
              v &= isW(o[0]) ? 0xffffffffn : M64;
              F[d] = { k: 'c', v }; continue;
            }
            const s = rk(o[1]);
            if (s === 'zr') { F[d] = { k: 'c', v: 0n }; continue; }
            const sf = F[s];
            if (sf && sf.k !== 'rt') { F[d] = sf; continue; }
            setRt(d, sf ? sf.t : '?', usedLocal(s));
            if (sf && sf.coll) F[d].coll = true;
            if (sf && sf.shape !== undefined) F[d].shape = sf.shape;
            if (!isW(o[0]) && sf?.guardedShape !== undefined) F[d].guardedShape = sf.guardedShape;
            if (sf && sf.big) F[d].big = true;
            if (sf && sf.str) F[d].str = true;       // a string's impl word
            if (sf && sf.isStr) F[d].isStr = true;
            if (sf && sf.cptr) F[d].cptr = true;     // a compressed cell pointer (decoded later against x25)
            if (sf?.deferredMethod) F[d].deferredMethod = true;
            if (!isW(o[0]) && sf?.directDescriptors) F[d].directDescriptors = true;
            if (sf && sf.ctorProto) F[d].ctorProto = true;   // GetConstructPrototype's answer (AllocateInstance's prototype)
            if (sf && typeof sf.staticOff === 'number') F[d].staticOff = sf.staticOff;   // a copy-on-write literal's storage moved to x11 (2.1.339 f1603)
            continue;
          }
          if (m === 'movi') { F[d] = { k: 'c', v: BigInt(o[1].v) }; continue; }
          if (m === 'fmov' && o[0].t === 'reg' && /^[xw]$/.test(o[0].k) && rk(o[1]).startsWith('d')) {
            const source = rk(o[1]), optionalDouble = F[source]?.optionalDouble;
            setRt(d, 'fb', usedLocal(source));
            if (optionalDouble && !isW(o[0])) F[d].optionalDouble = true;
            continue;
          }
          if (m === 'fmov') {
            const load = c.ins[k + 4];
            if (k + 4 <= B.e && load?.mnemonic === 'ldr') {
              const extension = F[rk(load.ops[1].base)];
              if (extension?.k === 'extensionSlot' && extension.countAt === i.addr) {
                // The modeled bitmap has a single bit, so its truncated popcount is one.
                delete F[d];
                F[extension.word] = { k: 'c', v: 1n };
                k += 3;
                continue;
              }
            }
            if (o[1].t === 'imm' || o[1].t === 'fp') { const x = Number(o[1].v); F[d] = RT('f'); if (emitting) { usedLocal(d); st(`${d} = ${numText(x)};`); } continue; }
            const s = rk(o[1]); const sf = F[s];
            if (d.startsWith('d') && s.startsWith('d')) {
              if (sf?.k === 'c') { F[d] = sf; continue; }
              setRt(d, 'f', usedLocal(s));
              if (sf?.optionalDouble) F[d].optionalDouble = true;
              continue;
            }
            if (d.startsWith('d') && sf && sf.k === 'c') {
              const empty = this.desc.programTables?.layoutReps?.doubleEmpty;
              if (empty && sf.v === BigInt(empty)) {
                setRt(d, 'f', 'undefined');
                F[d].optionalDouble = true;
              }
              else F[d] = sf;
              continue;
            }
            // raw double bits (unboxed from a JSValue, or a double moved out) back into a d register
            if (d.startsWith('d') && sf && sf.k === 'rt' && (sf.t === 'fb' || sf.t === 'v')) { setRt(d, 'f', usedLocal(s)); continue; }
            fail('fp:bits-move'); F[d] = RT('?'); continue;
          }
          // 32-bit add/sub that checks overflow (b.vs / b.vc): the exact sum, which is the int32 result
          // whenever the no-overflow path is taken; V = it does not fit
          if ((m === 'adds' || m === 'subs') && isW(o[0]) && d !== 'zr') {
            const A = this.intExpr(o[1], F, usedLocal, true), Bo = this.intExpr(o[2], F, usedLocal, true);
            if (!A || !Bo) { fail('alu:operand-not-int'); F[d] = RT('?'); flags = null; continue; }
            setRt(d, 'w', `${A.e} ${m === 'adds' ? '+' : '-'} ${Bo.e}`);
            const v = usedLocal(d);
            F[d].exact = true;
            flags = { kind: 'ovf', v };
            continue;
          }
          if (['csel', 'csinc', 'csinv', 'csneg', 'cset', 'csetm', 'cinc', 'cinv', 'cneg'].includes(m)) {
            const w = isW(o[0]);
            const cond = this.flagCond(i.cc, flags);
            if (cond === null) { fail('select:untyped-condition'); F[d] = RT('?'); continue; }
            // csel between two JS values (a boxed boolean picking one of two strings): the value itself
            if (m === 'csel' && !w && o[1].t === 'reg' && o[2].t === 'reg') {
              const fv = (op) => { const r = rk(op), sf = F[r]; return sf && sf.k === 'rt' && sf.t === 'v' ? { e: usedLocal(r), f: sf } : sf && sf.k === 'c' ? (() => { const j = jsConst(sf.v, this.desc); return j === null ? null : { e: j, f: null }; })() : null; };
              const A = fv(o[1]), Bv = fv(o[2]);
              // the compressed or the immediate reading of one value (c3pick above): that value, compressed
              const A0 = F[rk(o[1])];
              if (A0 && A0.k === 'rt' && A0.cptr && A0.lsrOf === rk(o[2])) { const sa = { ...A0 }; setRt(d, 'v', usedLocal(rk(o[1]))); F[d].cptr = true; if (sa.shape !== undefined) F[d].shape = sa.shape; continue; }
              if (A && Bv && (A.f || Bv.f)) {
                const both = A.f && Bv.f && A.f.isStr && Bv.f.isStr;
                const e = cond === true ? A.e : cond === false ? Bv.e : `(${cond}) ? ${A.e} : ${Bv.e}`;
                setRt(d, 'v', e); if (both) F[d].isStr = true;
                // a compressed slot's two readings (`cmp w0, #0xa; csel x0, x1, x0, hi`): one shape on both sides
                if (A.f && Bv.f && A.f.shape !== undefined && A.f.shape === Bv.f.shape) F[d].shape = A.f.shape;
                continue;
              }
            }
            // a choice between two frame buffers (the scratch digits of a BigInt "InFrame" fast path: the one the
            // operand does not live in): scratch the raised operation never reads
            if (m === 'csel' && !w && o[1].t === 'reg' && o[2].t === 'reg' && F[rk(o[1])] && F[rk(o[1])].k === 'sp' && F[rk(o[2])] && F[rk(o[2])].k === 'sp') { F[d] = { k: 'opaque', why: 'frame-buffer choice' }; continue; }
            const ie = (op) => this.intExpr(op, F, usedLocal, w);
            let e;
            if ((m === 'cset' || m === 'csetm') && typeof cond === 'boolean') { F[d] = { k: 'c', v: !cond ? 0n : m === 'cset' ? 1n : w ? 0xffffffffn : M64 }; continue; }
            if (m === 'cset' || m === 'csetm') e = `(${cond}) ? ${m === 'cset' ? 1 : -1} : 0`;
            else {
              let A = ie(o[1]), Bo = ['cinc', 'cinv', 'cneg'].includes(m) ? A : ie(o[2]);
              // 64-bit csel between a proven int32 JSValue and a small raw constant (a clamp like max(len, 0)
              // before sxtw): only the low 32 bits are read, so the int payload stands for the value
              if (m === 'csel' && !w && (!A || !Bo) && (A || Bo)) {
                const k = A || Bo, other = A ? o[2] : o[1], of = other.t === 'reg' ? F[rk(other)] : null;
                if (k.c !== undefined && k.c < 0x100000000n && of && of.k === 'rt' && of.t === 'v') {
                  const ve = { e: `(${usedLocal(rk(other))} | 0)` };
                  if (A) Bo = ve; else A = ve;
                }
              }
              if (!A || !Bo) { fail('select:operand'); F[d] = RT('?'); continue; }
              const inv = (x) => (w ? `~${x}` : `(-${x} - 1)`);
              if (m === 'csel') e = `(${cond}) ? ${A.e} : ${Bo.e}`;
              else if (m === 'csinc') e = `(${cond}) ? ${A.e} : ${Bo.e} + 1`;
              else if (m === 'csinv') e = `(${cond}) ? ${A.e} : ${inv(Bo.e)}`;
              else if (m === 'csneg') e = `(${cond}) ? ${A.e} : -${Bo.e}`;
              else if (m === 'cinc') e = `(${cond}) ? ${A.e} + 1 : ${A.e}`;
              else if (m === 'cinv') e = `(${cond}) ? ${inv(A.e)} : ${A.e}`;
              else e = `(${cond}) ? -${A.e} : ${A.e}`;
              if (w) e = `(${e}) | 0`;
            }
            setRt(d, w ? 'w' : 'i', e); continue;
          }
          if (m === 'fjcvtzs') {
            const r = rk(o[1]); const fe = F[r];
            const de = fe && fe.k === 'c' ? numText(f64bits(fe.v)) : usedLocal(r);
            setRt(d, 'w', `${de} | 0`);
            flags = { kind: 'bool', eqTrue: `$isInt32(${de})` };
            continue;
          }
          if (m === 'adrp') { F[d] = { k: 'pc', v: o[1].v }; continue; }
          if (m === 'add' && rk(o[1]) === 'x26' && o[2].t === 'reg') { F[d] = { k: 'icw' }; continue; }
          if (m === 'add' && o[2].t === 'reg' && !o[2].shift) {
            const a1 = F[rk(o[1])], a2 = F[rk(o[2])], mo = a1 && a1.mapOf ? a1 : a2 && a2.mapOf ? a2 : null, so = mo === a1 ? a2 : a1;
            if (mo && so && so.k === 'rt' && so.t === 'cs') { setRt(d, 'mv', `${mo.mapOf}.get(${mo.keyOf})`); continue; }
          }
          if ((m === 'asr' || m === 'lsr' || m === 'lsl' || m === 'sxtw') && F[rk(o[1])] && F[rk(o[1])].k === 'icw') { F[d] = { k: 'icw' }; continue; }
          if (m === 'add' && !isW(o[0]) && o[2].t === 'reg' && o[2].shift === 'lsl' && Number(o[2].amt) === 3 && F[rk(o[1])] && F[rk(o[1])].k === 'rt' && F[rk(o[1])].t === 'bf') {
            const ie = this.intExpr({ ...o[2], shift: undefined, amt: undefined }, F, usedLocal, false);
            if (ie) { F[d] = { k: 'bfp', of: usedLocal(rk(o[1])), e: ie.e }; continue; }
          }
          // a pointer into an 8-bit string's characters: the local holds [string, offset]
          if (m === 'add' && !isW(o[0]) && o[2].t === 'reg' && !o[2].amt && F[rk(o[1])] && F[rk(o[1])].k === 'rt' && F[rk(o[1])].t === 'sch') {
            const ie = this.intExpr({ ...o[2], shift: undefined }, F, usedLocal, false);
            if (ie) { const sv = usedLocal(rk(o[1])); setRt(d, 'scho', `[${sv}, ${ie.e}]`); continue; }
          }
          if (m === 'add' && o[2].t === 'imm' && Number(o[2].v) === 1 && F[rk(o[1])] && F[rk(o[1])].k === 'ctw') { F[d] = F[rk(o[1])]; continue; }
          // a compressed cell pointer (a field of slot rep 2: the cell's offset >> 3) decoded against the cell base x25
          if (m === 'add' && !isW(o[0]) && rk(o[1]) === 'x25' && o[2].t === 'reg' && Number(o[2].amt) === 3 && (o[2].shift === 'lsl' || o[2].ext === 'uxtw' || o[2].shift === 'uxtw') && F[rk(o[2])] && F[rk(o[2])].k === 'rt' && F[rk(o[2])].cptr) {
            const sf = F[rk(o[2])]; setRt(d, 'v', usedLocal(rk(o[2]))); for (const k of ['shape', 'coll', 'isStr', 'deferredMethod']) if (sf[k] !== undefined) F[d][k] = sf[k]; continue;
          }
          if (m === 'add' && rk(o[1]) === 'x25' && o[2].t === 'reg' && F[rk(o[2])] && F[rk(o[2])].k === 'ctw') { setRt(d, 'v', `$closureT(${F[rk(o[2])].num ? F[rk(o[2])].n : this.closureId(F[rk(o[2])].n)})`); continue; }
          if (m === 'add' && rk(o[1]) === 'x25' && o[2].t === 'reg' && F[rk(o[2])] && F[rk(o[2])].k === 'csite') {
            const cs = F[rk(o[2])];
            if (cs.kind === 'String') { setRt(d, 'v', this.strConst(cs.n)); continue; }
            if (cs.kind === 'Key') { const e = this.keyConst(cs.n); if (e !== null) { setRt(d, 'v', e); continue; } }
            const cell = this.cellName(cs.n);
            if (cell && (cell.kind === 0 || cell.kind === 3)) { setRt(d, 'v', `$B(${JSON.stringify(cell.name)})`); continue; }
          }
          if (m === 'add' && F[rk(o[1])] && F[rk(o[1])].k === 'pc' && o[2].t === 'imm') { F[d] = { k: 'pc', v: F[rk(o[1])].v + Number(o[2].v) }; continue; }
          if ((m === 'ldr' || m === 'ldur') && false) continue;
          // a structure id or'd with the structure heap's base (a static word): the cell's Structure. Raised
          // code has none; what the code reads from it only steers between a fast path and its generic call
          if (m === 'orr' && o[2] && o[2].t === 'reg' && !o[2].amt && [rk(o[1]), rk(o[2])].some((r) => F[r] && F[r].k === 'sid') && [rk(o[1]), rk(o[2])].some((r) => F[r] && (F[r].k === 'sid' || (F[r].k === 'rt' && typeof F[r].staticOff === 'number')))) {
            const sf = [rk(o[1]), rk(o[2])].map((r) => F[r]).find((q) => q && q.k === 'sid');
            F[d] = sf.ofFact && this.desc.structure ? { k: 'structw', of: sf.of, ofFact: sf.ofFact } : { k: 'structw' }; continue; }
          // a JS value's bits hashed into a statics table row (`lsr x1, x0, #2; and x1, x1, #0x3f0; add x1, x26, x1`):
          // the row of a cache raised code never fills (vhash; its loads read 0)
          if (m === 'lsr' && o[2] && o[2].t === 'imm' && F[rk(o[1])] && F[rk(o[1])].k === 'rt' && F[rk(o[1])].t === 'v' && c.ins[k + 2] && c.ins[k + 1].mnemonic === 'and' && rk(c.ins[k + 1].ops[1]) === d
            && c.ins[k + 2].mnemonic === 'add' && rk(c.ins[k + 2].ops[1]) === 'x26' && rk(c.ins[k + 2].ops[2]) === d) { F[d] = { k: 'vhash' }; continue; }
          if ((m === 'and' || m === 'add' || m === 'ubfx' || m === 'lsr') && [o[1], o[2]].some((q) => q && q.t === 'reg' && F[rk(q)] && F[rk(q)].k === 'vhash')) { F[d] = { k: 'vhash' }; continue; }
          // a structure id mixed with a JS value (`eor w2, wSid, wProto; ubfx`): the row of Object.setPrototypeOf's
          // transition cache (2.1.339 f144), which raised code never fills
          if (m === 'eor' && [o[1], o[2]].every((q) => q && q.t === 'reg' && F[rk(q)]) && [o[1], o[2]].some((q) => F[rk(q)].k === 'sid') && [o[1], o[2]].some((q) => F[rk(q)].k === 'rt' && F[rk(q)].t === 'v')) { F[d] = { k: 'vhash' }; continue; }
          // The null-prototype form hashes the structure id with the constant JSValue for null.
          // Check the table load and row address before treating the probe as an empty-cache read.
          if (m === 'eor' && isW(o[0]) && o[2].t === 'imm' && Number(o[2].v) === 2
              && F[rk(o[1])]?.k === 'sid' && this.desc.structure?.prototypeTransitionCache !== undefined) {
            const [bits, load, row] = c.ins.slice(k + 1, k + 4);
            if (bits?.mnemonic === 'ubfx' && rk(bits.ops[1]) === d
                && /^ldu?r$/.test(load?.mnemonic) && rk(load.ops[1].base) === 'x26'
                && load.ops[1].disp === this.desc.structure.prototypeTransitionCache
                && row?.mnemonic === 'add' && rk(row.ops[1]) === rk(load.ops[0])
                && rk(row.ops[2]) === rk(bits.ops[0]) && row.ops[2].shift === 'lsl' && row.ops[2].amt === 4) {
              F[d] = { k: 'vhash' };
              continue;
            }
          }
          // ---- integer ALU
          if (m === 'sub' && o[2].t === 'imm' && !o[2].shift && F[rk(o[1])] && F[rk(o[1])].k === 'jt' && F[rk(o[1])].sub === undefined) { F[d] = { ...F[rk(o[1])], sub: Number(o[2].v) }; continue; }
          // a string's impl word & 1 (the rope bit): never a rope in raised code (same as `tbz x, #0` below). The
          // compiler tests bit 0 of word 8 only on a string (an object's butterfly is 8-aligned), also when it
          // proved the value a string without a type test (Array.from(s, fn) inlined for a string parameter), so
          // the word becomes a string's impl word
          if (m === 'and' && o[2].t === 'imm' && BigInt(o[2].v) === 1n && F[rk(o[1])] && F[rk(o[1])].k === 'rt' && F[rk(o[1])].t === 'bf') { F[rk(o[1])] = { ...F[rk(o[1])], str: true }; F[d] = { k: 'c', v: 0n }; continue; }
          if (m === 'and' && !isW(o[0]) && o[2].t === 'reg' && !o[2].shift && [rk(o[1]), rk(o[2])].every((r) => F[r] && F[r].k === 'rt' && F[r].t === 'v')) { F[d] = { k: 'both', a: rk(o[1]), b: rk(o[2]) }; continue; }
          if (m === 'and' && !isW(o[0]) && o[2].t === 'imm' && BigInt.asUintN(64, BigInt(o[2].v)) === 0xfffffffffffffff7n && F[rk(o[1])] && F[rk(o[1])].k === 'rt' && (F[rk(o[1])].t === 'v' || F[rk(o[1])].t === '?')) { F[d] = { k: 'nullish', of: rk(o[1]) }; continue; }
          // the enumerator cache's row: a hash of the structure id and flags word, added to the cache table (descriptor
          // enumerator.cacheStatic): structure words (never a hit in raised code)
          if (['add', 'and', 'eor', 'orr', 'lsr', 'lsl'].includes(m) && d !== 'zr') {
            const ks = [o[1], o[2]].filter((q) => q && q.t === 'reg').map((q) => F[rk(q)] && F[rk(q)].k);
            if (ks.includes('structw') || (m === 'add' && ks.length === 2 && ks.every((q) => q === 'sid'))) { F[d] = { k: 'structw' }; continue; }
            // flags word (0 for a laid-out object of known shape) + (structure id >> 4)
            if (m === 'add' && ks.length === 2 && ks[1] === 'sid' && o[2].amt && (ks[0] === 'sid' || ks[0] === 'c')) { F[d] = { k: 'structw' }; continue; }
            // structure id + a key cell's address (a put-by-value cache keyed by (structure, key)): a hash
            if (m === 'add' && isW(o[0]) && ks.length === 2 && ks.includes('sid') && [o[1], o[2]].some((q) => q.t === 'reg' && F[rk(q)] && F[rk(q)].k === 'rt' && F[rk(q)].t === 'v')) { F[d] = { k: 'structw' }; continue; }
          }
          if (this.heap.alu({ m, o, F, d, i, setRt, st, usedLocal, fail, emitting })) continue;
          // a 32-bit unsigned bit field of an int (the high surrogate of a code point: ubfx w1, w1, #10, #10)
          if (m === 'ubfx' && isW(o[0]) && o[2].t === 'imm' && o[3] && o[3].t === 'imm') {
            const ea = this.intExpr(o[1], F, usedLocal, true), lsb = Number(o[2].v), wd = Number(o[3].v);
            if (ea && lsb + wd <= 32 && wd < 32) {
              if (ea.c !== undefined) { F[d] = { k: 'c', v: (BigInt.asUintN(32, ea.c) >> BigInt(lsb)) & ((1n << BigInt(wd)) - 1n) }; continue; }
              setRt(d, 'w', `(${ea.e} >>> ${lsb}) & ${2 ** wd - 1}`); continue;
            }
          }
          if (['add', 'sub', 'mul', 'and', 'orr', 'eor', 'lsl', 'lsr', 'asr', 'sxtw', 'neg', 'madd', 'msub', 'sdiv', 'udiv', 'mneg', 'mvn'].includes(m) || (m === 'ror' && isW(o[0]))) {
            const w = isW(o[0]);
            const a = o[1], b = o[2];
            // tag boxing/unboxing that is the identity on JS values: orr/add with the number tag register
            const tagReg = this.desc.registers.numberTag;
            if ((m === 'orr' || m === 'add') && b && rk(a) === tagReg && rk(b) !== tagReg) {
              const sf = F[rk(b)];
              if (sf && sf.k === 'c') { F[d] = { k: 'c', v: (sf.v + BigInt(this.desc.jsvalue.numberTag)) & M64 }; continue; }
              // a boxed integer constant (`add x2, x27, #0x100, lsl #12` = 1048576; 2.1.339 f79)
              if (b.t === 'imm') { F[d] = { k: 'c', v: (BigInt(b.v) * 2n ** BigInt(immShift(b)) + BigInt(this.desc.jsvalue.numberTag)) & M64 }; continue; }
              const ie = this.intExpr({ ...b, ext: undefined, shift: undefined }, F, usedLocal, true);
              if (!ie || b.shift) { fail('box:int-payload'); F[d] = RT('?'); continue; }
              setRt(d, 'v', `(${ie.e} | 0)`); continue;
            }
            // double boxing: raw double bits + 2^49 is the JS number itself
            if (m === 'add' && F[rk(a)] && F[rk(a)].k === 'rt' && F[rk(a)].t === 'fb') {
              const k2 = b.t === 'imm' ? BigInt(b.v) << BigInt(immShift(b)) : F[rk(b)] && F[rk(b)].k === 'c' ? F[rk(b)].v : null;
              if (k2 === 1n << BigInt(this.desc.jsvalue.doubleOffsetBit)) { setRt(d, 'v', usedLocal(rk(a))); continue; }
            }
            // value + tag register: a double's JSValue minus 2^49 = its raw bits (unbox); orr = int boxing
            if (m === 'add' && b && rk(b) === tagReg && !b.shift && F[rk(a)] && F[rk(a)].k === 'rt' && (F[rk(a)].t === 'v' || F[rk(a)].t === '?')) { setRt(d, 'fb', usedLocal(rk(a))); continue; }
            if ((m === 'orr' || m === 'add') && b && rk(b) === tagReg && !b.shift) { const sf = F[rk(a)]; if (sf && sf.k === 'c') { F[d] = { k: 'c', v: (sf.v | (BigInt(this.desc.jsvalue.numberTag))) & M64 }; continue; } setRt(d, 'v', usedLocal(rk(a))); continue; }
            // NaN quieting on raw double bits: (bits >> 51 | 1) << 51 keeps a NaN a NaN; the JS number is unchanged
            if (!w && b && b.t === 'imm' && F[rk(a)] && (F[rk(a)].k === 'rt' && F[rk(a)].t === 'fb' || F[rk(a)].k === 'fbq')) {
              const fa = F[rk(a)], imm = Number(b.v) * 2 ** immShift(b), src = fa.k === 'fbq' ? fa.of : usedLocal(rk(a)), step = fa.k === 'fbq' ? fa.n : 0;
              if (m === 'lsr' && imm === 51 && step === 0) { F[d] = { k: 'fbq', of: src, n: 1 }; continue; }
              if (m === 'orr' && imm === 1 && step === 1) { F[d] = { k: 'fbq', of: src, n: 2 }; continue; }
              if (m === 'lsl' && imm === 51 && step === 2) { setRt(d, 'fb', src); continue; }
            }
            // a value's not-cell bits (`and xD, xV, <notCellMask>; cbnz xD`, 2.1.339 f1686): nonzero = not a cell
            if (m === 'and' && !w && b && b.t === 'reg' && !b.shift && rk(b) === this.desc.registers.notCellMask && F[rk(a)] && F[rk(a)].k === 'rt' && (F[rk(a)].t === 'v' || F[rk(a)].t === '?')) { setRt(d, 'i', `($isCell(${usedLocal(rk(a))}) ? 0 : 1)`); continue; }
            // a value's number-tag bits (`and x2, x1, #numberTag`, then tst x2, x2): nonzero = a number
            if (m === 'and' && !w && b && b.t === 'imm' && BigInt.asUintN(64, BigInt(b.v) << BigInt(immShift(b))) === BigInt(this.desc.jsvalue.numberTag) && F[rk(a)] && F[rk(a)].k === 'rt' && (F[rk(a)].t === 'v' || F[rk(a)].t === '?')) { F[d] = { k: 'ntag', of: usedLocal(rk(a)) }; continue; }
            if (m === 'sub' && b && b.t === 'imm' && F[rk(a)] && F[rk(a)].k === 'rt' && F[rk(a)].t === 'v') { F[d] = { k: 'jm', of: rk(a), c: Number(b.v) }; continue; }
            if (!w && m === 'lsr' && F[rk(a)] && F[rk(a)].k === 'mulc' && b.t === 'imm') {
              const D = this.magicDivisor(F[rk(a)].M, Number(b.v));
              if (D) { setRt(d, 'i', `Math.floor(${F[rk(a)].e} / ${D})`); continue; }
              fail('alu:mul-high'); F[d] = RT('?'); continue;
            }
            // a cell pointer compressed to 32 bits (>> 3) for a rep-2 field, and back (<< 3): the same JS value
            // A value of unknown kind compressed for a rep-3 slot (`lsr x2, x19, #3; cmp x19, #0xa; csel x19, x2,
            // x19, hi`: a cell's pointer >> 3, an immediate as it is; 2.1.339 f1740) is a JS value too
            const c3pick = (q) => { const i1 = c.ins[k + 1], i2 = c.ins[k + 2]; return i1 && i2 && i1.mnemonic === 'cmp' && rk(i1.ops[0]) === q && i1.ops[1].t === 'imm' && Number(i1.ops[1].v) === 10 && i2.mnemonic === 'csel' && rk(i2.ops[1]) === d && rk(i2.ops[2]) === q && i2.cc === 'hi'; };
            // A narrow store to a known cell-pointer field proves what an untyped direct result represents.
            const cellFieldStore = () => {
              const next = c.ins[k + 1];
              if (!next || !/^st(?:u?r|p)$/.test(next.mnemonic) || next.writeback || !isW(next.ops[0])) return false;
              const paired = next.mnemonic === 'stp';
              const slot = rk(next.ops[0]) === d ? 0 : paired && rk(next.ops[1]) === d ? 1 : -1;
              const mem = next.ops[paired ? 2 : 1], base = F[rk(mem.base)];
              if (slot < 0 || mem.index || rk(mem.base) === d || typeof base?.shape !== 'number') return false;
              const offset = (mem.disp || 0) + slot * 4;
              return this.layoutFields(base.shape)?.get(offset)?.rep === 2 || this.methodSlot(base.shape, offset) !== null;
            };
            if (b && b.t === 'imm' && Number(b.v) === 3 && F[rk(a)] && F[rk(a)].k === 'rt' && ((m === 'lsr' && !w && (F[rk(a)].t === 'v' || (F[rk(a)].t === '?' && (c3pick(rk(a)) || cellFieldStore())))) || (m === 'lsl' && F[rk(a)].cptr))) {
              const sa = F[rk(a)];
              setRt(d, 'v', usedLocal(rk(a)));
              if (m === 'lsr') { F[d].cptr = true; F[d].lsrOf = rk(a); }
              for (const key of ['shape', 'coll', 'isStr', 'deferredMethod']) if (sa[key] !== undefined) F[d][key] = sa[key];
              continue;
            }
            const ea = this.intExpr(a, F, usedLocal, w || m === 'sxtw'), eb = b ? this.intExpr(b, F, usedLocal, w) : null;
            const ec = o[3] ? this.intExpr(o[3], F, usedLocal, w) : null;
            if (ea === null || (b && eb === null) || (o[3] && ec === null)) { if (ENV.RAISE_DEBUG) console.error('  alu', m, (c.start + 4 * k).toString(16), JSON.stringify([a, b, o[3]].map((x) => x && x.t === 'reg' ? F[rk(x)] : x), (q, v) => typeof v === 'bigint' ? String(v) : v)); fail('alu:operand-not-int'); F[d] = RT('?'); continue; }
            // constant fold
            if (ea.c !== undefined && (!b || eb.c !== undefined) && m !== 'madd' && m !== 'msub') {
              const r = this.foldInt(m, ea.c, eb ? eb.c : 0n, w);
              if (r !== null) { F[d] = { k: 'c', v: r }; continue; }
            }
            if (!w && m === 'mul' && (ea.c !== undefined) !== (eb.c !== undefined)) {
              const k2 = ea.c !== undefined ? ea.c : eb.c, x = ea.c !== undefined ? eb : ea;
              if (k2 >= 1n << 21n) { F[d] = { k: 'mulc', e: x.e, M: k2 }; continue; }   // product may pass 2^53: only a following lsr (division) is exact
            }
            let e;
            const A = ea.e, Bv = eb ? eb.e : null;
            if (w) {
              switch (m) {
                case 'add': e = `(${A} + ${Bv}) | 0`; break;
                case 'sub': e = `(${A} - ${Bv}) | 0`; break;
                case 'mul': e = `Math.imul(${A}, ${Bv})`; break;
                case 'madd': e = `(Math.imul(${A}, ${Bv}) + ${ec.e}) | 0`; break;
                case 'msub': e = `(${ec.e} - Math.imul(${A}, ${Bv})) | 0`; break;
                case 'and': e = `${A} & ${Bv}`; break;
                case 'orr': e = `${A} | ${Bv}`; break;
                case 'eor': e = `${A} ^ ${Bv}`; break;
                case 'lsl': e = `${A} << ${Bv}`; break;
                case 'lsr': e = `(${A} >>> ${Bv}) | 0`; break;
                case 'asr': e = `${A} >> ${Bv}`; break;
                case 'ror': e = `(${A} >>> ${Bv}) | (${A} << -(${Bv}))`; break;
                case 'neg': e = `-${A} | 0`; break;
                case 'mvn': e = `~${A}`; break;
                case 'sdiv': e = `${Bv} === 0 ? 0 : (${A} / ${Bv}) | 0`; break;
                default: e = null;
              }
            } else {
              // 64-bit integer ops on numbers: exact while |v| < 2^53 (the int32 sums the compiler widens)
              switch (m) {
                case 'add': e = `${A} + ${Bv}`; break;
                case 'sub': e = `${A} - ${Bv}`; break;
                case 'mul': e = `${A} * ${Bv}`; break;
                case 'madd': e = `${A} * ${Bv} + ${ec.e}`; break;
                case 'msub': e = `${ec.e} - ${A} * ${Bv}`; break;
                case 'neg': e = `-${A}`; break;
                case 'sxtw': e = A; break;
                case 'and': e = (ea.c !== undefined && ea.c < 0x80000000n) || (eb.c !== undefined && eb.c < 0x80000000n) ? `(${A} & ${Bv})` : null; break;
                case 'lsl': e = eb.c !== undefined ? `(${A} * ${2 ** Number(eb.c)})` : null; break;
                case 'lsr': case 'asr': e = eb.c !== undefined ? `Math.floor(${A} / ${2 ** Number(eb.c)})` : null; break;
                // a word packed from small parts (16-bit code units for StringOfCodeUnits, 2.1.339 f2099): exact
                // below 2^53 ($or64 falls back to BigInt past it); a header word's tag byte is the cellhdr rule's
                case 'orr': e = eb.c !== undefined && eb.c >= 1n << 53n ? null : `$or64(${A}, ${Bv})`; break;
                default: e = null;
              }
            }
            // sign mask (asr #63) and the abs / conditional-not idiom built on it: x ^ mask = mask ? ~x : x
            if (!w && m === 'asr' && eb && eb.c === 63n) { setRt(d, 'i', `(${A} < 0 ? -1 : 0)`); F[d].signOf = rk(a); continue; }
            // `eor xD, xA, xA, lsl #1; tbnz xD, #63`: bits 63 and 62 of A differ, i.e. A is outside [-2^62, 2^62)
            // (a value fcvtzs made, checked before it is boxed or shifted; 2.1.339 f1680)
            if (!w && m === 'eor' && b && b.t === 'reg' && b.shift === 'lsl' && b.amt === 1 && rk(b) === rk(a)) { setRt(d, 'i', `(${A} < -4611686018427387904 || ${A} >= 4611686018427387904 ? -1 : 0)`); continue; }
            if (!w && m === 'eor' && b && b.t === 'reg' && !b.shift && F[rk(b)] && F[rk(b)].signOf === rk(a)) { setRt(d, 'i', `(${Bv} ? -${A} - 1 : ${A})`); continue; }
            // the overflow fix-up after adds/subs + b.vs (sign-extend, flip the high word) gives back the
            // exact sum, which an exact register already holds
            if (m === 'eor' && !w && F[rk(a)] && F[rk(a)].exact && eb && eb.c === 0xffffffff00000000n && rk(a) === d) { F[d] = RT('i'); continue; }
            // a header word with the tag byte set (the first word of a cell the compiled code lays out on
            // the stack, e.g. the resolve / reject functions of an inlined new Promise): opaque, never a JS value
            if (e === null && !w && m === 'orr' && eb && eb.c === 0xff00000000000000n) { F[d] = { k: 'cellhdr' }; continue; }
            if (e === null) { fail('alu:' + m + (w ? '32' : '64')); F[d] = RT('?'); continue; }
            if (m === 'sxtw' && e === d) { const ex = F[rk(a)] && F[rk(a)].exact; F[d] = RT('i'); if (ex) F[d].exact = true; continue; }
            const sa = F[rk(a)];
            setRt(d, w ? 'w' : 'i', e);
            // the shape word with bit 23 forced on (a transition flag; every -shape word has it set): still the
            // object's shape for a following shape test
            if (m === 'orr' && w && b && b.t === 'imm' && BigInt(b.v) === 0x800000n && sa && sa.shapeOf) { F[d].shapeOf = sa.shapeOf; F[d].ofFact = sa.ofFact; }
            continue;
          }
          // ---- floating point select: both sides are doubles; the same JS number when both are views of
          // one boxed value (scvtf of its int32 payload / its decoded double bits), whatever the condition
          if (m === 'fcsel') {
            const fx = (op) => { const r = rk(op), sf = F[r]; if (sf && sf.k === 'c') return numText(f64bits(sf.v)); return sf && sf.k === 'rt' ? usedLocal(r) : null; };
            const A = fx(o[1]), Bv = fx(o[2]);
            if (A === null || Bv === null) { fail('fp:fcsel-operand'); F[d] = RT('?'); continue; }
            const ra = F[rk(o[1])], rb = F[rk(o[2])];
            if (ra && rb && ra.k === 'rt' && rb.k === 'rt' && ra.numOf && ra.numOf === rb.numOf) { setRt(d, 'f', A); F[d].numOf = ra.numOf; continue; }
            const cond = this.flagCond(i.cc, flags);
            if (cond === null || cond === undefined) { fail('fp:fcsel-condition'); F[d] = RT('?'); continue; }
            setRt(d, 'f', cond === true ? A : cond === false ? Bv : `(${cond}) ? ${A} : ${Bv}`); continue;
          }
          // ---- floating point
          if (['fadd', 'fsub', 'fmul', 'fdiv', 'fabs', 'fneg', 'fsqrt', 'scvtf', 'ucvtf', 'fmax', 'fmin', 'fcvtzs', 'frintm', 'frintp', 'frintz'].includes(m)) {
            const fe = (op) => { const r = rk(op), sf = F[r]; if (sf && sf.k === 'c' && r.startsWith('d')) return numText(f64bits(sf.v)); if (sf && sf.k === 'c') return String(Number(BigInt.asIntN(isW(op) ? 32 : 64, sf.v))); return usedLocal(r); };
            if (isS(o[0])) { fail('fp:single'); F[d] = RT('?'); continue; }
            const A = fe(o[1]), Bv = o[2] ? fe(o[2]) : null;
            const e = { fadd: `${A} + ${Bv}`, fsub: `${A} - ${Bv}`, fmul: `${A} * ${Bv}`, fdiv: `${A} / ${Bv}`, fabs: `Math.abs(${A})`, fneg: `-${A}`,
              fsqrt: `Math.sqrt(${A})`, scvtf: isW(o[1]) && !/^-?\d+$/.test(A) ? `(${A} | 0)` : A, ucvtf: isW(o[1]) ? `${A} >>> 0` : A, fmax: `Math.max(${A}, ${Bv})`, fmin: `Math.min(${A}, ${Bv})`,
              fcvtzs: `$toInt${isW(o[0]) ? 32 : 64}(${A})`, frintm: `Math.floor(${A})`, frintp: `Math.ceil(${A})`, frintz: `Math.trunc(${A})` }[m];
            setRt(d, m === 'fcvtzs' ? 'i' : 'f', e); continue;
          }
          if (m === 'ldr' || m === 'ldur') { /* handled above */ }
          // ---- compares
          if (m === 'cmp' || m === 'cmn' || m === 'tst' || m === 'fcmp' || m === 'fcmpe') {
            if (m === 'tst' && k < B.e && selectEmptyCompressed(this, i, c.ins[k + 1], F, setRt, usedLocal)) { flags = null; k++; continue; }
            flags = this.heap.preCompare({ m, o, F, usedLocal }) || this.compare(m, o, F, usedLocal) || this.heap.compare({ m, o, F, usedLocal, R: this });
            if (flags) { const sr = this.heap.shapeCompare(m, o, F); if (sr) flags = { ...flags, shapeRange: sr }; const cc = this.heap.orderedFlags({ m, o, F, usedLocal }); if (cc) flags = { ...flags, cc }; }
            if (!flags) { fail("cmp:untyped"); if (ENV.RAISE_DEBUG && emitting) console.error("  facts", JSON.stringify([F[rk(o[0])], o[1].t === "reg" ? F[rk(o[1])] : o[1]], (k, v) => typeof v === "bigint" ? v.toString(16) : v)); }
            continue;
          }
          // ---- branches
          if (CBR.has(m) || m === 'b' || m === 'ret') {
            continue;   // handled at block end
          }
          if (m === 'bl') {
            const t = i.sem.br.target;
            if (this.hostFnAt(t) >= 0) { this.callHost(this.hostFnAt(t), F, st, usedLocal, fail); continue; }
            if (this.startSet.has(t)) { this.callFunction(this.startSet.get(t), F, st, usedLocal, fail); continue; }
            const ne = this.numberEntry(t);
            if (ne) {
              const fr = F[ne.r];
              if (!fr || fr.k !== 'rt') { fail('call:number-entry-arg'); continue; }
              const v = usedLocal(ne.r), F1 = { ...F };
              st(`if (typeof ${v} !== "number") {`);
              this.callFunction(ne.h, F1, st, usedLocal, fail);
              st('} else {');
              F[ne.d] = RT('f'); usedLocal(ne.d); st(`${ne.d} = ${v};`);
              this.callFunction(ne.g, F, st, usedLocal, fail);
              st('}');
              for (const r of Object.keys(F1)) if (F1[r] !== F[r] && /^[xd]\d+$/.test(r)) F[r] = RT(r.startsWith('d') ? 'f' : '?');
              if (F1.x0 && F.x0 && F1.x0.k === 'rt' && F.x0.k === 'rt' && F1.x0.t === F.x0.t) F.x0 = F1.x0;
              continue;
            }
            if (this.heap.tailEntry(t)) { this.heap.tailCall(t, F, st, usedLocal); this.callFunction(this.heap.tailEntry(t).g, F, st, usedLocal, fail); continue; }   // past the callee's argument moves
            this.curOperand = k === B.e ? B.operand : undefined;
            this.stubFlags = null; this.curCallAt = i.addr;
            // a register-preserving operation's thunk moves feed its trampoline, not the caller: the caller's
            // registers survive the call, so the moved-to registers read the source through an alias and get
            // their facts back after the stub
            const sn = this.stubName(t), keep = /^CallOperationPreservingRegisters/.test(sn || '') ? new Map() : null;
            for (const [to, from] of this.thunkMoves(t)) {
              if (keep && !keep.has(to)) keep.set(to, F[to]);
              if (typeof from === 'bigint') { F[to] = { k: 'c', v: from }; continue; }
              const sf = F[from];
              F[to] = sf; if (sf && sf.k === 'rt') { F[to] = keep ? { ...sf, alias: sf.alias || from } : { ...sf }; if (emitting && !keep) { usedLocal(to); st(`${to} = ${usedLocal(from)};`); } }
            }
            this.callStub(sn, F, st, usedLocal, fail, emitting, t);
            if (keep) for (const [r, f] of keep) if (r !== 'x10') { if (f === undefined) delete F[r]; else F[r] = f; }
            if (this.stubFlags) flags = this.stubFlags;
            continue;
          }
          // a call through ResolveCallValue's code word (x11, type 'ce'): this = x8, w9 = argument count, x0..
          if (m === 'blr' && F[rk(o[0])] && F[rk(o[0])].k === 'rt' && F[rk(o[0])].t === 'ce' && F.x9 && F.x9.k === 'c' && Number(F.x9.v & 0xffffffffn) <= 6) {
            const val = (r) => { const fe = F[r]; if (fe && fe.k === 'c') return this.constAs(fe.v, 'v', r); if (fe && fe.k === 'rt') return usedLocal(fe.alias || r); return null; };
            const thisv = val('x8'), args = ['x0', 'x1', 'x2', 'x3', 'x4', 'x5'].slice(0, Number(F.x9.v & 0xffffffffn)).map(val);
            if (thisv === null || args.includes(null)) { fail('call:blr-args'); F.x0 = RT('?'); continue; }
            const callee = usedLocal(rk(o[0]));
            for (let r = 0; r <= 17; r++) delete F['x' + r];   // a JS call: the caller-saved registers are gone
            setRt('x0', 'v', `${callee}.call(${[thisv, ...args].join(', ')})`);
            continue;
          }
          if (m === 'udf' || m === 'brk' || m === 'nop') continue;
          if (m === 'ldursb' && o[1].t === 'mem' && (o[1].disp || 0) === this.desc.cell.typeInfoFlagsByte && F[rk(o[1].base)] && F[rk(o[1].base)].k === 'rt') { F[d] = { k: 'c', v: 0n }; continue; }
          if (m === 'dmb' || m === 'dsb' || m === 'isb') continue;                 // fences: one thread in raised code
          fail('insn:' + m); if (d) F[d] = RT('?');
        } catch (e) {
          fail('raise-error:' + m); if (emitting && ENV.RAISE_DEBUG) console.error(e);
        }
      }
      // terminator
      const last = c.ins[B.e], m = last.mnemonic;
      const term = { flags, F };
      if ((m === 'tbz' || m === 'tbnz') && Number(last.ops[1].v) === 0 && F[rk(last.ops[0])] && F[rk(last.ops[0])].k === 'rt' && F[rk(last.ops[0])].t === 'bf' && !F[rk(last.ops[0])].str) F[rk(last.ops[0])] = { ...F[rk(last.ops[0])], str: true };
      if (CBR.has(m)) term.cond = this.condExpr(last, flags, F, usedLocal);
      if (CBR.has(m) && flags && flags.shapeTest && (last.cc === 'eq' || last.cc === 'ne') && F[flags.shapeTest.of] === flags.shapeTest.ofFact) {
        const t = flags.shapeTest, R = { ...F, [t.of]: { ...F[t.of], shape: t.shape } };
        // the other edge: not that layout, but the one the code expected (a PutKnownField slow path names its
        // field by that layout's field record; 2.1.339 f1853)
        const N = F[t.of] && F[t.of].k === 'rt' && F[t.of].shape === undefined ? { ...F, [t.of]: { ...F[t.of], wantShape: t.shape } } : null;
        term.refine = last.cc === 'eq' ? { taken: R, ...(N ? { fall: N } : {}) } : { fall: R, ...(N ? { taken: N } : {}) };
      }
      if (CBR.has(m)) { const hr = this.heap.refine({ last, flags, F }); if (hr) term.refine = term.refine ? { taken: hr.taken || term.refine.taken, fall: hr.fall || term.refine.fall } : hr; }
      // JSType == string: the value is a string on that edge (its impl word reads as a string's)
      if (CBR.has(m) && flags && flags.kind === 'jt' && flags.c === this.desc.cell.types.string && (last.cc === 'eq' || last.cc === 'ne') && F[flags.v] && F[flags.v].k === 'rt') {
        const R = { ...F, [flags.v]: { ...F[flags.v], isStr: true } };
        term.refine = last.cc === 'eq' ? { taken: R } : { fall: R };
      }
      if (CBR.has(m) && flags?.immediateCheck) {
        const { reg, fact } = flags.immediateCheck;
        const objectEdge = flags.kind === 'eq' ? { eq: 'fall', ne: 'taken' }[last.cc]
          : { ls: 'fall', hi: 'taken' }[last.cc];
        if (objectEdge && F[reg] === fact) {
          const edge = objectEdge;
          term.refine = { ...term.refine, [edge]: {
            ...(term.refine?.[edge] || F), [reg]: { ...fact, shape: fact.guardedShape, guardedShape: undefined }
          } };
        }
      }
      // `cmp x, #2; b.eq/b.ne` (x === null): x is null on the equal edge (isNull, read by ObjectCreate's rule)
      if ((last.cc === 'eq' || last.cc === 'ne') && CBR.has(m) && B.e > B.s && !term.refine) {
        const pv = c.ins[B.e - 1], r = pv.mnemonic === 'cmp' && !isW(pv.ops[0]) && pv.ops[1] && pv.ops[1].t === 'imm' && BigInt(pv.ops[1].v) === 2n && !immShift(pv.ops[1]) ? rk(pv.ops[0]) : null;
        if (r && F[r] && F[r].k === 'rt' && F[r].t === 'v') { const R = { ...F, [r]: { ...F[r], isNull: true } }; term.refine = last.cc === 'eq' ? { taken: R } : { fall: R }; }
      }
      if (m === 'ret') term.ret = true;
      if (flags && (CBR.has(m) || m === "bl")) F.$flags = { k: 'flags', f: flags };
      // tail jump into another function (or a Bun JS builtin): call it, then return its results
      if (m === 'b' && B.tail !== undefined) {
        curK = B.e;
        if (this.hostFnAt(B.tail) >= 0) { this.callHost(this.hostFnAt(B.tail), F, st, usedLocal, fail); term.ret = true; }
        else if (this.startSet.has(B.tail)) { this.callFunction(this.startSet.get(B.tail), F, st, usedLocal, fail); term.ret = true; }
        else if (this.heap.tailEntry(B.tail)) { this.heap.tailCall(B.tail, F, st, usedLocal); this.callFunction(this.heap.tailEntry(B.tail).g, F, st, usedLocal, fail); term.ret = true; }
        // a tail call into a named stub (`b CallValueCell` after the frame is torn down): the stub returns
        // to our caller with its result in x0, the same as calling it and returning
        else if (!ENV.RAISE_NO_TAIL_STUB && /^[A-Z]/.test(this.stubName(B.tail) || '')) {
          const t = B.tail;
          this.curOperand = undefined; this.stubFlags = null; this.curCallAt = last.addr;
          for (const [to, from] of this.thunkMoves(t)) {
            if (typeof from === 'bigint') { F[to] = { k: 'c', v: from }; continue; }
            const sf = F[from];
            F[to] = sf; if (sf && sf.k === 'rt') { F[to] = { ...sf }; if (emitting) { usedLocal(to); st(`${to} = ${usedLocal(from)};`); } }
          }
          this.callStub(this.stubName(t), F, st, usedLocal, fail, emitting, t);
          term.ret = true;
        }
      }
      return { F, term, dead };
    };

    // fixpoint over facts
    this.statics = this.statics || new Set();
    this.staticInit = this.staticInit || new Map();
    const H0 = this.handlerOf(c, fall), H = H0 && H0.several ? null : H0;
    if (H0 && H0.several) fb['handler:several'] = 1;
    let spBody = null;
    // a block whose entry facts are the same object as at its last run gives the same result (run reads only
    // its facts): keep it. An edge whose last meet changed nothing, with the same source result and target
    // facts as then, changes nothing again (meet is a function of its two arguments): skip it.
    // RAISE_CHECK_SKIP=1 recomputes both and checks
    const runCache = new Map(), edgeLast = new Map(), checkSkip = !!ENV.RAISE_CHECK_SKIP;
    const runFix = (B) => {
      const e = entryFacts[B.b], k = runCache.get(B.b);
      if (k && k.facts === e) { if (checkSkip && !same(run(B, e, false).F, k.out.F)) throw new Error(`run cache f${f} B${B.b}`); return k.out; }
      const out = run(B, e, false); runCache.set(B.b, { facts: e, out }); return out;
    };
    for (let it = 0; it < 20; it++) {
      let changed = false;
      for (const B of c.blocks) {
        if (!entryFacts[B.b]) continue;
        const { F, term, dead } = runFix(B);
        // exceptional edge: every block of the try region flows into the landing pad (same frame layout)
        if (H && B.b === 0 && F.sp && F.sp.k === 'sp') spBody = F.sp.off;
        if (H && B.b !== 0 && H.region.has(B.b) && F.sp && F.sp.k === 'sp' && F.sp.off === spBody) {
          const m2 = meet(entryFacts[H.pad], F);
          if (!entryFacts[H.pad] || !same(m2, entryFacts[H.pad])) { entryFacts[H.pad] = m2; changed = true; }
        }
        // a branch whose condition folded to a constant reaches only one successor
        if (ENV.RAISE_MEETDBG && entryFacts[B.b][ENV.RAISE_MEETDBG] && entryFacts[B.b][ENV.RAISE_MEETDBG].coll && F[ENV.RAISE_MEETDBG] && !F[ENV.RAISE_MEETDBG].coll) console.error("  lost in", (c.start + 4 * B.s).toString(16));
        const succ = dead && !ENV.RAISE_NODEAD ? [] : B.succ.length === 2 && (term.cond === true || term.cond === false) ? [B.succ[term.cond ? 0 : 1]] : B.succ;
        for (const s of succ) {
          const Fe = term.refine && B.succ.length === 2 ? (s === B.succ[0] ? term.refine.taken : term.refine.fall) || F : F;
          if (ENV.RAISE_EDGEDBG && (!ENV.RAISE_EDGETO || +ENV.RAISE_EDGETO === s)) console.error("  edge B" + B.b + "->B" + s, JSON.stringify(Fe[ENV.RAISE_EDGEDBG], (q, v) => typeof v === "bigint" ? v.toString(16) : v));
          const ek = B.b * 4194304 + s, el = edgeLast.get(ek);
          if (el && el.E === entryFacts[s] && el.Fe === Fe) {
            if (checkSkip && !same(meet(entryFacts[s], Fe), entryFacts[s])) { const m3 = meet(entryFacts[s], Fe), E3 = entryFacts[s]; const ks = [...new Set([...Object.keys(m3), ...Object.keys(E3)])].filter((q) => !same(m3[q], E3[q])); throw new Error(`edge skip f${f} B${B.b}->B${s} ` + JSON.stringify(ks.slice(0, 3).map((q) => [q, m3[q], E3[q]]), (a, v) => typeof v === 'bigint' ? v.toString() : v)); }
            continue;
          }
          let m2 = meet(entryFacts[s], Fe);
          // the flags a call left for the branch after it (`bl ValueIsTruthy(x19); b.ne`: the call ends its block):
          // one predecessor, so its latest flags, not a meet with an earlier pass's (`!false` then `!x19`, once the
          // register became a variable: a conflict, then an untyped branch; 2.1.339 f4 at 0x1f78)
          if (c.blocks[s].pred.length === 1 && Fe.$flags && m2.$flags && m2.$flags.k === 'conflict') m2 = { ...m2, $flags: Fe.$flags };
          if (!entryFacts[s] || !same(m2, entryFacts[s])) { entryFacts[s] = m2; changed = true; edgeLast.delete(ek); }
          else edgeLast.set(ek, { E: entryFacts[s], Fe });
        }
      }
      if (!changed) break;
    }
    // a function that returns a JS value on some path returns JS values on all: a constant x0 there is a
    // JSValue (2 null, 6 false, 7 true, 10 undefined), not a raw word (2.1.339 cli: `return null` beside a string)
    // (and an entry the host calls, a generic or closure entry, returns one by contract: `() => null` is `mov x0, #2`)
    let retIsValue = gen;
    for (const B of c.blocks) {
      if (retIsValue) break;
      if (!entryFacts[B.b] || c.ins[B.e].mnemonic !== 'ret') continue;
      const { F } = runFix(B);
      if (F.x0 && F.x0.k === 'rt' && F.x0.t === 'v') { retIsValue = true; break; }
    }
    // emission (T: each block's terminator as an edge list, for --structure; nb: body length before it)
    const T = {}, nb = {};
    for (const B of c.blocks) {
      if (!entryFacts[B.b]) continue;    // unreachable
      const { F, term, dead: dead0 } = run(B, entryFacts[B.b], true), dead = dead0 && !ENV.RAISE_NODEAD;
      // materialize constants a successor sees as runtime values
      const mat = (s) => {
        const E = entryFacts[s] || {}, lines = [];   // none: the edge folded away
        for (const [r, fe] of Object.entries(E)) {
          if (!fe || fe.k === 'conflict') continue;   // a later use of it falls back
          if (fe.k !== 'rt') continue;
          const here = F[r];
          if (here && here.k === 'c') {
            const name = r.startsWith('@') ? r.slice(1) : r;
            usedLocal(name);
            lines.push(`${name} = ${r.startsWith('d') ? numText(f64bits(here.v)) : this.constAs(here.v, fe.t, name)};`);
          }
        }
        return lines;
      };
      const goto = (s) => [...mat(s), s === B.b + 1 ? '' : `pc = ${s}; continue;`].filter(Boolean).join(' ');
      const edge = (s) => ({ to: s, mat: mat(s) });
      nb[B.b] = out[B.b].length;
      if (term.ret || B.noreturn || dead) T[B.b] = { k: 'stop' };
      else if (term.cond === true || term.cond === false) { const [tk, ft] = B.succ.length === 2 ? B.succ : [null, B.succ[0]]; const s = term.cond ? tk : ft; if (s !== null && s !== undefined) T[B.b] = { k: 'goto', ...edge(s) }; }
      else if (term.cond === null) T[B.b] = { k: 'stop' };
      else if (term.cond !== undefined) { if (B.succ.length === 2) T[B.b] = { k: 'if', cond: term.cond, t: edge(B.succ[0]), f: edge(B.succ[1]) }; }
      else if (B.succ.length === 1) T[B.b] = { k: 'goto', ...edge(B.succ[0]) };
      else if (B.tail !== undefined) T[B.b] = { k: 'stop' };
      else if (!B.succ.length) T[B.b] = { k: 'stop' };
      if (dead) {
        /* a stub fell back: its $fb throws */
      } else if (term.ret) {
        // what this function returns in x0 (kind and object shape), for its callers: the meet over its returns
        if (!S.async) {
          const result = F.x0, M = this.retFacts || (this.retFacts = new Map());
          const rf = result?.k === 'rt' ? { t: result.t, shape: result.shape, guardedShape: result.guardedShape }
            : retIsValue && result?.k === 'c' && result.v === 2n ? { t: 'v', immediate: true } : null;
          // the first return of this raise replaces what the function's previous body returned (a callee's
          // shape known only now: 2.1.339 f1638 returns a field holding f1637's object)
          const fresh = !this._retFresh || !this._retFresh.has(f); if (this._retFresh) this._retFresh.add(f);
          const prev = fresh ? undefined : M.get(f);
          M.set(f, prev === undefined ? rf : meetReturn(prev, rf));
          // the object shapes other returned registers hold (2.1.339 f17 returns its option tables in x1..x3, and f4
          // reads a flag byte of one): the meet over the returns, a register only while every return agrees
          const RR = this.retRegs || (this.retRegs = new Map()), pr = fresh ? undefined : RR.get(f), cur = {};
          for (const r of S.exp) if (r !== 'x0' && /^x\d+$/.test(r) && F[r] && F[r].k === 'rt' && typeof F[r].shape === 'number') cur[r] = F[r].shape;
          if (pr === undefined) RR.set(f, cur); else { const m = {}; for (const r of Object.keys(pr)) if (cur[r] === pr[r]) m[r] = pr[r]; RR.set(f, m); }
        }
        const exp = [...S.exp].filter((r) => locals.has(r) || F[r]);
        for (const r of exp) if (F[r] && F[r].k === 'opaque') fall(F[r].why, B.b, c.start + 4 * B.e);
        const NTr = BigInt(this.desc.jsvalue.numberTag);
        // a returned x0 word with the number tag is a JS number (a boxed int32 -1 is 0xfffe0000ffffffff, not a raw word)
        const sets = exp.map((r) => { const fe = F[r]; if (fe && fe.k === 'c') return `G.${r} = ${r.startsWith('d') ? numText(f64bits(fe.v)) : this.constAs(fe.v, r === 'x0' && ((fe.v & NTr) || (retIsValue && [2n, 6n, 7n, 10n].includes(fe.v))) ? 'v' : '?', r)};`; if (fe && fe.k === 'rt') return `G.${usedLocal(r)} = ${r};`; return ''; }).filter(Boolean);
        emit(B.b, `${sets.join(' ')} return${S.async ? ' $ret' : ''};`); opsOut++;
      } else if (B.noreturn) {
        /* the stub call already emitted a throw */
      } else if (term.cond !== undefined) {
        const [taken, fallThrough] = B.succ.length === 2 ? B.succ : [null, B.succ[0]];
        if (term.cond === true) emit(B.b, goto(taken));
        else if (term.cond === false) emit(B.b, goto(fallThrough));
        else if (term.cond === null) { fall('branch:untyped-condition', B.b, c.start + 4 * B.e); if (ENV.RAISE_DEBUG) console.error('  untyped branch at', (c.start + 4 * B.e).toString(16), 'block from', (c.start + 4 * B.s).toString(16), c.ins[B.e].mnemonic, JSON.stringify(term.flags, (k, v) => typeof v === 'bigint' ? v.toString(16) : v)); }
        else { emit(B.b, `if (${term.cond}) { ${goto(taken)} }`); opsOut++; const g = goto(fallThrough); if (g) emit(B.b, g); }
      } else if (B.succ.length === 1) { const g = goto(B.succ[0]); if (g) emit(B.b, g); }
      else if (B.tail !== undefined && !this.heap.tailEntry(B.tail)) { fall('tail-jump', B.b, c.start + 4 * B.e); if (ENV.RAISE_DEBUG) console.error('  tail to', B.tail.toString(16), this.stubName(B.tail), this.startSet.has(B.tail) ? 'fn-start' : this.img.functionAt(B.tail)); }
      else if (!B.succ.length && !['ret', 'udf', 'brk'].includes(c.ins[B.e].mnemonic)) fall('end:' + c.ins[B.e].mnemonic, B.b, c.start + 4 * B.e);
    }
    // assemble
    const decl = [...locals].filter((r) => !S.use.has(r) && !(/^s\d+$/.test(r) && +r.slice(1) % 8 === 0 && +r.slice(1) < 8 * this.incomingArgs(f)));
    // arguments past the eighth: the caller's outgoing words [sp + 8k] are this function's incoming slots s<8k>
    // (`ldp x8, x9, [x29, #0x10]` after the frame link), passed through G.$sa
    const nArgIn = this.incomingArgs(f), inSlots = [...locals].filter((r) => /^s\d+$/.test(r) && +r.slice(1) % 8 === 0 && +r.slice(1) < 8 * nArgIn);
    const head = [...S.use].map((r) => `let ${r} = G.${r};`).concat(inSlots.map((r) => `let ${r} = G.$sa[${+r.slice(1) / 8}];`)).join(' ');
    let body = '';
    c.blocks.forEach((B) => { if (entryFacts[B.b]) body += `      case ${B.b}: ${H ? `pc = ${B.b}; ` : ''}${this.opts.count ? `$C.n += ${B.e - B.s + 1}; ` : ''}${out[B.b].join(' ')}\n`; });
    let src = null;
    if (this.opts.structure && !H) {   // structured control flow; null = keep the switch (and with a handler)
      const blocks = new Map();
      c.blocks.forEach((B) => { if (entryFacts[B.b]) blocks.set(B.b, { code: [...(this.opts.count ? [`$C.n += ${B.e - B.s + 1};`] : []), ...(T[B.b] && T[B.b].k === 'stop' ? out[B.b] : out[B.b].slice(0, nb[B.b]))], term: T[B.b] }); });
      const webs = this.opts.ssa ? splitWebs(blocks, 0, [...S.use, ...decl]) : null;   // mutates blocks
      const sf = structureFunction(blocks, 0);
      if (sf) {
        this.stats.structured = (this.stats.structured || 0) + 1;
        const al = this.opts.alias !== false && sf.loops ? aliasBuiltins(fuseDivRem(sf.code)) : { lines: fuseDivRem(sf.code), decls: [] };
        const kw = this.opts.letLocals ? 'let' : 'var';   // QuickJS checks the TDZ on every `let` access
        const text = al.lines.join('\n');
        const lets = [...(S.async ? ['$ret'] : []), ...sf.vars, ...al.decls, ...(webs ? decl.filter((r) => new RegExp(`\\b${r}\\b`).test(text)) : decl), ...(webs ? webs.added : [])];
        src = `  ${S.async ? 'async ' : ''}function f${f}() { ${head.replace(/\blet /g, kw + ' ')}${lets.length ? ` ${kw} ${lets.join(', ')};` : ''}\n${al.lines.map((l) => '    ' + l).join('\n')}\n  }\n`;
      }
    }
    if (!src && H) {
      const region = [...H.region].filter((b) => entryFacts[b]);
      src = `  ${S.async ? 'async ' : ''}function f${f}() { ${head} let ${['pc = 0', '$exc', ...(S.async ? ['$ret'] : []), ...decl].join(', ')};\n    for (;;) try { switch (pc) {\n${body}      default: throw new Error("bad pc");\n    } } catch ($e) { if (!$inTry(pc, ${JSON.stringify(region)}, $e)) throw $e; $exc = $e; pc = ${H.pad}; }\n  }\n`;
    }
    if (!src) src = `  ${S.async ? 'async ' : ''}function f${f}() { ${head} let ${['pc = 0', ...(S.async ? ['$ret'] : []), ...decl].join(', ')};\n    for (;;) switch (pc) {\n${body}      default: throw new Error("bad pc");\n    }\n  }\n`;
    if (H0 && H0.several) src = src.replace(/^(  (?:async )?function f\d+\(\) \{)/, '$1 try {').replace(/\n  \}\n$/, `\n  } catch ($e) { if ($e && ($e.name === "ProcessExit" || /^raise fallback/.test($e.message))) throw $e; if ($trace) $trace("handler:several in f${f}: " + ($e && $e.stack)); $fb("handler:several (" + ${H0.several} + " catches) on: " + ($e && $e.message || $e)); }\n  }\n`);
    const nIn = c.ins.filter((i) => i.mnemonic !== 'udf').length;
    this.stats.insIn += nIn; this.stats.opsOut += opsOut; this.stats.functions++;
    if (!Object.keys(fb).length) this.stats.raised++;
    for (const [k, v] of Object.entries(fb)) { const key = k.replace(/@.*$/, ''); this.stats.fallbacks[key] = (this.stats.fallbacks[key] || 0) + 1; }
    this.functionStats.set(f, { f, insIn: nIn, opsOut, fallbacks: fb, sites });
    return src;
  }

  constAs(v, t, where) {
    if (t === 'v') { const j = jsConst(v, this.desc); if (j !== null) return j; }
    // an untyped merge of a boxed int32 (tag 0xfffe in the top 16 bits) and a value: the int32 (2.1.339 f54932, an
    // index of -1 boxed as `mov x22, #-0x1ffff00000001`; as a raw integer that word is -2^49 + low, never a count)
    if (t === '?' && (BigInt.asUintN(64, v) >> 48n) === 0xfffen) return String(Number(BigInt.asIntN(32, v)));
    const n = BigInt.asIntN(64, v);
    if (n >= -(2n ** 53n) && n <= 2n ** 53n) return String(n);
    return `$wide("${BigInt.asUintN(64, v).toString(16)}")`;   // a raw word with no JS meaning (dead, or a fallback where used)
  }

  intExpr(op, F, usedLocal, w) {
    if (op.t === 'imm') { let v = BigInt(op.v) << BigInt(immShift(op)); return { c: v & (w ? 0xffffffffn : M64), e: w ? String(Number(BigInt.asIntN(32, v))) : String(Number(BigInt.asIntN(64, v))) }; }
    const r = rk(op);
    if (r === 'zr') return { c: 0n, e: '0' };
    const sf = F[r];
    let base;
    if (sf && sf.k === 'c') base = { c: sf.v & (w ? 0xffffffffn : M64), e: w ? String(Number(BigInt.asIntN(32, sf.v))) : String(Number(BigInt.asIntN(64, sf.v))) };
    // the low 32 bits of a JSValue are its int32 payload (the code reads them after proving int32)
    else if (sf && sf.k === 'rt' && (sf.t !== 'v' || w || op.ext === 'sxtw' || op.ext === 'uxtw') && sf.t !== 'f' && sf.t !== 'fb' && sf.t !== 'bf') {
      const ext = op.ext;
      if (w) base = { e: sf.t === 'w' ? usedLocal(r) : `(${usedLocal(r)} | 0)` };
      else if (ext === 'sxtw') base = { e: sf.t === 'w' ? usedLocal(r) : `(${usedLocal(r)} | 0)` };
      else if (ext === 'uxtw' || sf.t === 'w') base = { e: `(${usedLocal(r)} >>> 0)` };
      else base = { e: usedLocal(r) };
    } else return null;
    if (op.shift) {
      const a = op.amt;
      if (base.c !== undefined) {
        const x = op.shift === 'lsl' ? base.c << BigInt(a) : op.shift === 'asr' ? BigInt.asIntN(w ? 32 : 64, base.c) >> BigInt(a) : base.c >> BigInt(a);
        return { c: x & (w ? 0xffffffffn : M64), e: String(Number(BigInt.asIntN(w ? 32 : 64, x))) };
      }
      // 64-bit lsr: exact for non-negative values, and zero exactly when the value is in [0, 2^a)
      if (!w) { if (op.shift === 'lsl') return { e: `(${base.e} * ${2 ** a})` }; if (op.shift === 'asr' || op.shift === 'lsr') return { e: `Math.floor(${base.e} / ${2 ** a})` }; return null; }
      return { e: `(${base.e} ${op.shift === 'lsl' ? '<<' : op.shift === 'asr' ? '>>' : '>>>'} ${a})` };
    }
    if (op.ext && !['sxtw', 'uxtw'].includes(op.ext)) return null;
    return base;
  }

  /** D with floor(a * M / 2^s) === floor(a / D) for every uint32 a, else null */
  magicDivisor(M, s) {
    const D = Math.round(2 ** s / Number(M));
    if (!(D >= 1) || D > 2 ** 32) return null;
    const Db = BigInt(D), S = BigInt(s);
    const probe = [0n, 1n, Db - 1n, Db, Db + 1n, 2n * Db - 1n, 0x7fffffffn, 0x80000000n, 0xffffffffn, 0xfffffffen];
    for (let k = 0n; k < 64n; k++) probe.push((k * 0x9e3779b9n) & 0xffffffffn, (Db * k * 1000003n - 1n) & 0xffffffffn);
    for (const a of probe) if (a >= 0n && (a * M) >> S !== a / Db) return null;
    return D;
  }

  foldInt(m, a, b, w) {
    const mask = w ? 0xffffffffn : M64;
    const s = (x) => BigInt.asIntN(w ? 32 : 64, x);
    switch (m) {
      case 'add': return (a + b) & mask; case 'sub': return (a - b) & mask; case 'mul': return (a * b) & mask;
      case 'and': return a & b; case 'orr': return a | b; case 'eor': return a ^ b;
      case 'lsl': return (a << b) & mask; case 'lsr': return a >> b; case 'asr': return s(a) >> b & mask;
      case 'ror': { const count = b & 31n; return ((a >> count) | (a << (32n - count))) & mask; }
      case 'neg': return (-a) & mask; case 'mvn': return ~a & mask; case 'sxtw': return BigInt.asIntN(32, a) & M64;
      default: return null;
    }
  }

  compare(m, o, F, usedLocal) {
    const ra = rk(o[0]), fa = F[ra];
    const fbE = o[1] && o[1].t === 'reg' ? F[rk(o[1])] : null;
    // The double slot's reserved NaN word represents a missing value, distinct from an ordinary NaN.
    const emptyDouble = this.desc.programTables?.layoutReps?.doubleEmpty;
    if (emptyDouble && m === 'cmp' && !isW(o[0]) && fa?.t === 'fb' && fbE?.k === 'c'
        && fbE.v === BigInt(emptyDouble)) {
      const v = usedLocal(ra);
      const empty = fa.optionalDouble ? `${v} === undefined` : `$atDoubleSentinel(${v}, ${Number(fbE.v >> 32n)})`;
      return { kind: 'bool', cc: { ge: empty, lt: `!(${empty})` } };
    }
    // a JS value against an empty cache row's key (0, never a JS value's word): the cache misses
    if (m === 'cmp' && fa && fbE && ((fa.k === 'rt' && fa.t === 'v' && fbE.k === 'c' && fbE.emptyCache) || (fbE.k === 'rt' && fbE.t === 'v' && fa.k === 'c' && fa.emptyCache))) return { kind: 'const', eq: false };
    if (m === 'cmp' && fa?.k === 'applyStructureGuard') return { kind: 'const', eq: false };
    if ((fa && fa.k === 'structw') || (o[1] && o[1].t === 'reg' && F[rk(o[1])] && F[rk(o[1])].k === 'structw')) return { kind: 'structw' };
    // an array's storage pointer against a literal's shared copy-on-write storage (a static + 16): the guard of
    // an inlined `literal.includes(v)`; a JS array has no storage identity, so taken as different and the
    // generic search runs (2.1.339 f1752)
    if (m === 'cmp' && fa && fbE && fa.k === 'rt' && fa.t === 'bf' && fbE.k === 'rt' && fbE.t === 'i') return { kind: 'const', eq: false };
    // a function's structure id against the instance's ordinary-function structure (an inlined
    // f.bind(...) allocating the bound function itself): not taken as equal, the code's generic bind runs
    if (m === 'cmp' && fa && o[1] && o[1].t === 'reg' && F[rk(o[1])] && ((fa.k === 'sid' && F[rk(o[1])].k === 'ifld' && F[rk(o[1])].name === 'functionStructure') || (fa.k === 'ifld' && fa.name === 'functionStructure' && F[rk(o[1])].k === 'sid'))) return { kind: 'const', eq: false };
    // a value against a word of a cache keyed by (structure, key) (a put-by-value row): never equal
    if (m === 'cmp' && fa && fa.k === 'rt' && o[1] && o[1].t === 'reg' && F[rk(o[1])] && F[rk(o[1])].k === 'icw') return { kind: 'const', eq: false };
    const tags = { undefined: 0xa, false: 6, numberTag: this.desc.jsvalue.numberTag }, regs = this.desc.registers;
    if (m === 'tst' && fa && fa.k === 'rt' && fa.mapOf && o[1].t === 'imm') return { kind: 'const', eq: false };
    // two BigInt digit magnitudes (an inlined BigInt compare): unsigned 64-bit, as BigInts
    if (m === 'cmp' && !isW(o[0]) && fa && fa.k === 'rt' && fa.t === 'big64' && o[1].t === 'reg' && F[rk(o[1])] && F[rk(o[1])].k === 'rt' && F[rk(o[1])].t === 'big64')
      return { kind: 'i', a: { e: usedLocal(ra) }, b: { e: usedLocal(rk(o[1])) }, w: false };
    // bit 0 of a boxed boolean (false 6, true 7): the boolean itself
    if (m === 'tst' && fa && fa.k === 'rt' && fa.bool && o[1].t === 'imm' && BigInt(o[1].v) === 1n) return { kind: 'bool', ne: usedLocal(ra) };
    // a field word against itself: the empty word (0) marks a field not yet set, read as undefined; a raised
    // object's field holds a JS value (undefined when absent), never the empty word
    if (m === 'tst' && !isW(o[0]) && o[1].t === 'reg' && rk(o[1]) === ra && fa && fa.k === 'rt' && (fa.t === 'v' || fa.field) && !ENV.RAISE_NO_EMPTY_FIELD) return { kind: 'const', eq: false };
    {
      const fb0 = o[1] && o[1].t === 'reg' ? F[rk(o[1])] : null;
    // the int32 payloads of two JS values (the code proved both int32 first)
    if (m === 'cmp' && isW(o[0]) && o[1].t === 'reg' && fa && fa.k === 'rt' && fa.t === 'v' && fb0 && fb0.k === 'rt' && fb0.t === 'v') return { kind: 'i', a: { e: `(${usedLocal(ra)} | 0)` }, b: { e: `(${usedLocal(rk(o[1]))} | 0)` }, w: true };
    if ((m === 'cmp' || m === 'cmn') && isW(o[0]) && o[1].t === 'imm' && fa && fa.k === 'rt' && fa.t === 'v') { const c = BigInt(o[1].v) * (1n << BigInt(immShift(o[1]))); return { kind: 'i', a: { e: `(${usedLocal(ra)} | 0)` }, b: m === 'cmn' ? { e: `${-c}`, c: (-c) & 0xffffffffn } : { e: `${c}`, c }, w: true }; }
    // two JS value words: the same value (a marker, a cell)
    if (m === 'cmp' && !isW(o[0]) && o[1].t === 'reg' && fa && fa.k === 'rt' && fa.t === 'v' && fb0 && fb0.k === 'rt' && fb0.t === 'v') return { kind: 'eq', a: usedLocal(ra), b: usedLocal(rk(o[1])) };
    // the bit patterns of two doubles: equal bits = the same double (fcvtzs/scvtf round-trip: integral)
    if (m === 'cmp' && !isW(o[0]) && o[1].t === 'reg' && fa && fa.k === 'rt' && fa.t === 'fb' && fb0 && fb0.k === 'rt' && fb0.t === 'fb') return { kind: 'bool', eqTrue: `Object.is(${usedLocal(ra)}, ${usedLocal(rk(o[1]))})` };
    }   // "found and inline": store through MapSet
    if (m === 'cmn' && fa && fa.k === 'rt' && fa.mapOf && o[1].t === 'imm' && Number(o[1].v) === 1) return { kind: 'i', a: { c: 0n, e: '0' }, b: { c: 0n, e: '0' }, w: false };   // a found offset or -1: never below -1
    if (m === 'fcmp' || m === 'fcmpe') {
      const fe = (op) => { if (op.t === 'imm' || op.t === 'fp') return String(Number(op.v)); const r = rk(op), sf = F[r]; if (sf && sf.k === 'c') return numText(f64bits(sf.v)); return usedLocal(r); };
      return { kind: 'f', a: fe(o[0]), b: fe(o[1]) };
    }
    // a string's inline flags tested against the atom bits (2.1.339 f2: `ldurb w2, [s, #6]; mov w3, #0x90; tst w2, w3`):
    // zero, so the code compares the characters instead of the atom's address against the identifier table
    if (m === 'tst' && fa && fa.k === 'tif' && F[fa.of] && F[fa.of].isStr) {
      const mk = o[1].t === 'imm' ? BigInt(o[1].v) : F[rk(o[1])] && F[rk(o[1])].k === 'c' ? F[rk(o[1])].v : null;
      if (mk !== null && (mk & 0x90n) === mk && mk) return { kind: 'const', eq: true };
    }
    // the inline flags of any other cell tested against a mask (2.1.339 f133: `ldurb w1, [o, #6]; tst w1, #0xc0`
    // after a layout check): an object the compiled code laid out overrides nothing (zero: its fast path); any
    // other value has the assumed "overrides" bits set (the generic path), MasqueradesAsUndefined never
    if (m === 'tst' && fa && fa.k === 'tif') {
      const mk = o[1].t === 'imm' ? BigInt(o[1].v) : F[rk(o[1])] && F[rk(o[1])].k === 'c' ? F[rk(o[1])].v : null, fl = this.desc.cell.inlineFlags || {};
      if (mk !== null && mk) {
        const fo = F[fa.of];
        if (fo && fo.k === 'rt' && typeof fo.shape === 'number' && !fo.isStr) return { kind: 'const', eq: true };
        const assumed = (fl.assumedSet || []).reduce((a, b) => a | (1n << BigInt(b)), 0n);
        if (mk & assumed) return { kind: 'const', eq: false };
        if (fl.masqueradesAsUndefined !== undefined && mk === 1n << BigInt(fl.masqueradesAsUndefined)) return { kind: 'const', eq: true };
      }
    }
    if (m === 'tst' && fa && fa.k === 'ntag' && o[1].t === 'reg' && F[rk(o[1])] === fa) return { kind: 'bool', ne: `typeof ${fa.of} === "number"` };
    // JS value tests
    if (fa && fa.k === 'rt' && fa.t === 'v' || fa && fa.k === 'rt' && fa.t === '?' && (m === 'tst' || m === 'cmp' && rk(o[1]) === regs.numberTag)) {
      const v = usedLocal(ra);
      if (m === 'tst' && rk(o[1]) === regs.notCellMask) return { kind: 'bool', ne: `!$isCell(${v})` };
      if (m === 'tst' && o[1].t === 'imm' && BigInt.asUintN(64, BigInt(o[1].v)) === BigInt(tags.numberTag)) return { kind: 'bool', ne: `typeof ${v} === "number"` };
      if (m === 'tst' && o[1].t === 'reg' && rk(o[1]) === regs.numberTag) return { kind: 'bool', ne: `typeof ${v} === "number"` };
      if (m === 'cmp' && o[1].t === 'imm') {
        const j = jsConst(BigInt(o[1].v), this.desc);
        if (j !== null) {
          const test = { kind: 'eq', a: v, b: j };
          if (!isW(o[0]) && (j === 'undefined' || j === 'null') && fa.guardedShape !== undefined) test.immediateCheck = { reg: ra, fact: fa };
          return test;
        }
      }
      if (m === 'cmp' && rk(o[1]) === regs.numberTag) return { kind: 'bool', hs: `$isInt32(${v})` };
      // a JS value word against a constant word in a register (a number literal too wide for an immediate)
      if (m === 'cmp' && !isW(o[0]) && o[1].t === 'reg' && F[rk(o[1])] && F[rk(o[1])].k === 'c' && fa.t === 'v') { const j = jsConst(F[rk(o[1])].v, this.desc); if (j !== null) return { kind: 'eq', a: v, b: j }; }
      // a JS value word against an untyped word (a value loaded from the heap): the same value (eq / ne only)
      if (m === 'cmp' && !isW(o[0]) && fa.t === 'v' && o[1].t === 'reg' && F[rk(o[1])] && F[rk(o[1])].k === 'rt' && F[rk(o[1])].t === '?' && !ENV.RAISE_NO_UNTYPED_EQ) return { kind: 'eq', a: v, b: usedLocal(rk(o[1])) };
      return null;
    }
    // an untyped word against the undefined tag (a generic entry's this / new.target check): a JS undefined
    // or the raw word 10 both pass
    if (fa && fa.k === 'rt' && fa.t === '?' && m === 'cmp' && !isW(o[0]) && o[1].t === 'imm' && !o[1].shift && BigInt(o[1].v) === BigInt(tags.undefined)) {
      const v = usedLocal(ra);
      return { kind: 'bool', eqTrue: `(${v} === undefined || ${v} === ${Number(tags.undefined)})` };
    }
    // stack-limit check at a prologue (sp against the instance's limit word): raised code never overflows here
    if (fa && fa.k === 'sp' && m === 'cmp' && F[rk(o[1])] && F[rk(o[1])].k === 'ifld' && /^stackLimit/.test(F[rk(o[1])].name)) return { kind: 'i', a: { c: 1n, e: '1' }, b: { c: 0n, e: '0' }, w: false };
    // two frame addresses (a big frame's wrap-around check, `cmp x29, x16`): compared by offset (the stack sits far from 0)
    if (fa && fa.k === 'sp' && m === 'cmp' && !isW(o[0]) && o[1].t === 'reg' && F[rk(o[1])] && F[rk(o[1])].k === 'sp') {
      const at = (q) => (1n << 40n) + BigInt(q.off);
      return { kind: 'i', a: { c: at(fa), e: '0' }, b: { c: at(F[rk(o[1])]), e: '0' }, w: false };
    }
    if (fa && fa.k === 'stop') {   // status word of a host call: never "stop" in raised code
      if (m === 'cmp' && o[1].t === 'imm' && BigInt(o[1].v) === BigInt(tags.undefined)) return { kind: 'const', eq: true };
      return null;
    }
    // a word loaded from the heap or statics against this frame's address (the await fast path asks "is the
    // running drain's frame mine?"): never equal in raised code, so an await always suspends
    const fb0 = o[1] && o[1].t === 'reg' ? F[rk(o[1])] : null;
    if (m === 'cmp' && fa && fb0 && ((fa.k === 'icw' && fb0.k === 'sid') || (fa.k === 'sid' && fb0.k === 'icw'))) return { kind: 'const', eq: false };
    if (m === 'cmp' && fb0 && fb0.k === 'icw') return { kind: 'const', eq: false };
    // a cell's structure id against one a static word caches (the structure a builtin callee had when the
    // code was compiled): not taken as equal, the code's own slow path checks again generically
    if (m === 'cmp' && fa && fb0 && isW(o[0]) && ((fa.k === 'sid' && fb0.k === 'rt' && typeof fb0.staticOff === 'number') || (fb0.k === 'sid' && fa.k === 'rt' && typeof fa.staticOff === 'number'))) return { kind: 'const', eq: false };
    if (fa && fa.k === 'icw') return { kind: 'const', eq: false };
    if (fa && fa.k === 'both' && m === 'cmp' && o[1].t === 'reg' && rk(o[1]) === regs.numberTag) return { kind: 'bool', hs: `$isInt32(${usedLocal(fa.a)}) && $isInt32(${usedLocal(fa.b)})` };
    if (fa && fa.k === 'nullish' && m === 'cmp' && o[1].t === 'imm' && Number(o[1].v) === 2) return { kind: 'bool', eqTrue: `${usedLocal(fa.of)} == null` };
    if (m === 'cmp' && fa && fb0 && ((fa.k === 'sp' && fb0.k === 'rt') || (fb0.k === 'sp' && fa.k === 'rt'))) return { kind: 'const', eq: false };
    if (fa && fa.k === 'jt') {
      const v = usedLocal(fa.of);
      if (m === 'cmp' && o[1].t === 'imm') return { kind: 'jt', v, c: Number(o[1].v), sub: fa.sub };
      return null;
    }
    if (fa && fa.k === 'jm') {
      const v = usedLocal(fa.of);
      if (m === 'cmp' && o[1].t === 'imm') return { kind: 'jm', v, base: fa.c, c: Number(o[1].v) };
      return null;
    }
    // eight characters (\`$chars8\`) against a constant word (2.1.339 / canary: a 24-character case label, three
    // eight-byte compares): BigInt equality
    if (m === 'cmp' && !isW(o[0]) && o[1].t === 'reg' && fa && fa.k === 'rt' && fa.t === 'q' && fb0 && fb0.k === 'c') return { kind: 'eq', a: usedLocal(ra), b: `${BigInt.asUintN(64, fb0.v)}n` };
    if (m === 'cmp' && !isW(o[0]) && o[1].t === 'reg' && fb0 && fb0.k === 'rt' && fb0.t === 'q' && fa && fa.k === 'c') return { kind: 'eq', a: usedLocal(rk(o[1])), b: `${BigInt.asUintN(64, fa.v)}n` };
    const w = isW(o[0]);
    const A = this.intExpr(o[0], F, usedLocal, w), B = o[1].t === 'imm' ? this.intExpr(o[1], F, usedLocal, w) : this.intExpr(o[1], F, usedLocal, w);
    if (!A || !B) {
      // an untyped word against a JS value word or another untyped word (64-bit, eq / ne only): the same value
      if (m === 'cmp' && !w && o[1].t === 'reg' && fa && fa.k === 'rt' && fa.t === '?' && fb0 && fb0.k === 'rt' && (fb0.t === 'v' || fb0.t === '?') && !ENV.RAISE_NO_UNTYPED_EQ) return { kind: 'eq', a: usedLocal(ra), b: usedLocal(rk(o[1])) };
      return null;
    }
    // shape test: on the equal edge the object has that shape (its fields are known there)
    if (fa && fa.shapeOf && (m === 'cmp' || m === 'cmn') && B.c !== undefined) {
      const c = Number(BigInt.asIntN(32, m === 'cmn' ? -B.c : B.c));
      if (c < 0) {
        const r = { kind: 'i', a: A, b: m === 'cmn' ? { e: `-(${B.e})`, c: (-B.c) & 0xffffffffn } : B, w, shapeTest: { of: fa.shapeOf, ofFact: fa.ofFact, shape: -c } };
        // a plain-object layout (a module's exports, an object literal) also matches an object the host
        // made with every field as an own data property: `require("path")` checked against the shape the
        // compiler proved for Bun's own path module. Class instances (layout kind != plain) never do
        const ek = F[fa.shapeOf] === fa.ofFact && !fa.bias && !ENV.RAISE_NO_DUCK_SHAPE ? this.plainLayoutKeys(-c) : null;
        if (ek) { const e = `$isShape(${usedLocal(fa.shapeOf)}, ${-c})`; r.cc = { eq: e, ne: `!${e}` }; r.duck = true; }
        return r;
      }
    }
    if (m === 'cmn') return { kind: 'i', a: A, b: { e: `-(${B.e})`, c: B.c !== undefined ? (-B.c) & (w ? 0xffffffffn : M64) : undefined }, w };
    if (m === 'tst') return { kind: 'tst', e: `(${A.e} & ${B.e})`, c: A.c !== undefined && B.c !== undefined ? A.c & B.c : undefined, w };
    return { kind: 'i', a: A, b: B, w };
  }

  condExpr(i, flags, F, usedLocal) {
    const m = i.mnemonic;
    if (flags && flags.kind === 'structw' && i.cc) return this.towardOperation(i);
    if ((m === 'cbz' || m === 'cbnz' || m === 'tbz' || m === 'tbnz') && F[rk(i.ops[0])] && F[rk(i.ops[0])].k === 'structw') return this.towardOperation(i);
    if (m === 'cbz' || m === 'cbnz') {
      const r = rk(i.ops[0]), sf = F[r];
      if (sf && sf.k === 'c') return (sf.v === 0n) === (m === 'cbz');
      if (sf?.deferredMethod && sf.cptr && isW(i.ops[0])) return `${m === 'cbz' ? '!' : ''}$isCell(${usedLocal(r)})`;
      // a 32-bit slot read (rep 2/3): 0 is the empty word (a field not defined yet), never in a raised object
      if (sf && sf.k === 'rt' && sf.cptr && isW(i.ops[0])) return m === 'cbnz';
      // a boolean byte field (rep 13): 0 is the byte before the field was made (false 6, true 7, undefined 10,
      // null 2 after), never in a raised object (2.1.339 f1727 checks each before publishing the object)
      if (sf && sf.k === 'rt' && sf.boolByte) return m === 'cbnz';
      if (sf && sf.k === 'rt' && sf.orZero) return `${usedLocal(r)} ${m === 'cbz' ? '===' : '!=='} 0`;   // a name or 0 (EnumeratorNext)
      // A static cache can still hold the initial empty word even after its stored value acquired a JS type.
      if (sf?.k === 'rt' && sf.t === 'v' && sf.staticSlot && !isW(i.ops[0])
          && this.missCalls(m === 'cbz' ? i.sem.br.target : i.addr + 4, /->(?:ModuleBuiltinCell|GetModuleNamespace|NewTemplateObject|SharedRegExpLiteral)$/, 8)) {
        return `${usedLocal(r)} ${m === 'cbz' ? '===' : '!=='} 0`;
      }
      if (sf && sf.k === 'rt' && sf.t === 'v' && isW(i.ops[0])) return `(${usedLocal(r)} | 0) ${m === 'cbz' ? '===' : '!=='} 0`;   // the int32 payload of a value the code proved int32
      if (sf && (sf.k === 'csite' || sf.k === 'ctw')) return m === 'cbnz';   // a site constant's cache word: already made
      if (sf && sf.k === 'rt' && (sf.t === 'v' || sf.t === 'bf')) return m === 'cbnz';
      if (sf && sf.k === 'rt' && sf.t === 'cs') return m === 'cbz' ? `${usedLocal(r)}.size === 0` : `${usedLocal(r)}.size !== 0`;   // never the empty word (hole / TDZ) in raised code
      if (sf && sf.k === 'rt' && sf.t !== 'v') return `${usedLocal(r)} ${m === 'cbz' ? '===' : '!=='} 0`;
      return null;
    }
    if (m === 'tbz' || m === 'tbnz') {
      const r = rk(i.ops[0]), sf = F[r], bit = Number(i.ops[1].v);
      if (sf && sf.k === 'c') return (((sf.v >> BigInt(bit)) & 1n) === 0n) === (m === 'tbz');
      if (sf && sf.k === 'tif') {   // inline TypeInfo flags: OverridesGetCallData = may be callable; MasqueradesAsUndefined never
        const fl = this.desc.cell.inlineFlags || {};
        if (bit === fl.overridesGetCallData) { const e = `typeof ${usedLocal(sf.of)} === "function"`; return m === 'tbz' ? `!(${e})` : e; }
        if (bit === fl.masqueradesAsUndefined) return m === 'tbz';
        if (bit === 7 && m === 'tbnz' && this.hasLayoutReadFallback(i, sf.of)) return true;
        if (F[sf.of] && F[sf.of].k === 'rt' && typeof F[sf.of].shape === 'number' && !F[sf.of].isStr) return m === 'tbz';   // an object the compiled code laid out: no flag set
        if ((fl.assumedSet || []).includes(bit)) return m === 'tbnz';   // an "overrides" flag: the generic path
        return null;
      }
      if (sf && sf.k === 'rt' && sf.t === 'bf' && sf.str && bit === 0) return m === 'tbz';
      if (sf && sf.k === 'rt' && sf.mapOf && bit === 0) return m === 'tbz';   // a string impl word, not a rope
      if (sf && sf.k === 'rt' && sf.t !== 'v' && bit === 63 && sf.t !== 'w') return `${usedLocal(r)} ${m === 'tbz' ? '>=' : '<'} 0`;
      if (sf && sf.k === 'rt' && (sf.t !== 'v' || isW(i.ops[0])) && bit < 32) return `(${usedLocal(r)} & ${2 ** bit === 2 ** 31 ? '0x80000000' : 2 ** bit}) ${m === 'tbz' ? '===' : '!=='} 0`;
      return null;
    }
    // a host object matched against a compiled layout only where the mismatch throws (a CheckProof):
    // a guard with a slow path keeps the exact test, the slow path being the generic code
    if (flags && flags.duck && (i.cc === 'eq' || i.cc === 'ne') && !this.missCalls(i.cc === 'ne' ? i.sem.br.target : i.addr + 4, /Throw/)) { const { cc, duck, ...f2 } = flags; return this.flagCond(i.cc, f2); }
    return this.flagCond(i.cc, flags);
  }

  flagCond(cc, flags) {
    if (!flags) return null;
    if (flags.cc && flags.cc[cc] !== undefined) return flags.cc[cc];   // per-condition expressions (rules-heap.mjs)
    if (flags.eqTrue !== undefined) return cc === 'eq' ? flags.eqTrue : cc === 'ne' ? `!(${flags.eqTrue})` : null;
    if (flags.kind === 'const') return cc === 'eq' ? flags.eq : cc === 'ne' ? !flags.eq : null;
    if (flags.kind === 'bool') {
      if (flags.ne !== undefined) return cc === 'ne' ? flags.ne : cc === 'eq' ? `!(${flags.ne})` : null;
      if (flags.hs !== undefined) return cc === 'hs' ? flags.hs : cc === 'lo' ? `!(${flags.hs})` : null;
    }
    // 32-bit signed overflow of `cmp w, #imm` (a subtraction): w - imm leaves the int32 range. `cmp w, #5; b.vs`
    // tests a 32-bit integer slot (rep 5) for its undefined / null words 0x80000000..0x80000004 (m21-intsentinel)
    if (flags.kind === 'i' && flags.w && (cc === 'vs' || cc === 'vc') && flags.b && flags.b.c !== undefined && flags.b.c < 4096n && flags.a && flags.a.e) {
      const d = `((${flags.a.e} | 0) - ${Number(flags.b.c)})`;
      return cc === 'vs' ? `(${d} < -2147483648)` : `(${d} >= -2147483648)`;
    }
    // 64-bit signed overflow of a JS-number-sized integer (|x| < 2^53, from fcvtzs / an int32) against a small
    // immediate: never (`cmn x1, #1; cinc x1, x1, vs` undoes fcvtzs saturation at INT64_MAX)
    if (flags.kind === 'i' && !flags.w && (cc === 'vs' || cc === 'vc') && flags.b && flags.b.c !== undefined && BigInt.asIntN(64, flags.b.c) > -(1n << 32n) && BigInt.asIntN(64, flags.b.c) < (1n << 32n)) return cc === 'vc';
    if (flags.kind === 'ovf') return { vs: `${flags.v} !== (${flags.v} | 0)`, vc: `${flags.v} === (${flags.v} | 0)`, eq: `${flags.v} === 0`, ne: `${flags.v} !== 0`,
      mi: `${flags.v} < 0`, pl: `${flags.v} >= 0` }[cc] ?? null;
    // a JS value unsigned <= undefined (0xa): one of the immediates null / false / true / undefined
    if (flags.kind === 'eq' && flags.b === 'undefined' && (cc === 'ls' || cc === 'hi')) return cc === 'ls' ? `$isImm(${flags.a})` : `!$isImm(${flags.a})`;
    if (flags.kind === 'eq') return cc === 'eq' ? `${flags.a} === ${flags.b}` : cc === 'ne' ? `${flags.a} !== ${flags.b}` : null;
    if (flags.kind === 'jt') {
      const ty = this.desc.cell.types;
      // JSType ranges -> typeof tests
      const t = flags.v;
      const isStr = `typeof ${t} === "string"`, isObj = `$isObject(${t})`;
      if (flags.sub !== undefined) {
        const typed = typedArrayRange(flags, cc, ty);
        if (typed !== null) return typed;
        // JSType - array < 2: an array or a derived array
        if (flags.sub === ty.array && flags.c === 2 && (cc === 'lo' || cc === 'hs')) return cc === 'lo' ? `Array.isArray(${t})` : `!Array.isArray(${t})`;
        // a callable JSType range (JSFunction .. NullSetterFunction, the slim closures): a host function
        const fr = (ty.callable || []).find(([a, n]) => a === flags.sub && n === flags.c);
        if (fr && (cc === 'lo' || cc === 'hs')) return cc === 'lo' ? `typeof ${t} === "function"` : `typeof ${t} !== "function"`;
        return null;
      }
      // a proxy object (Array.isArray looks through it): one raised code made ($construct records them)
      // one JSType of a callable range (the slim closure type before ChangedClosureHasNumber): a host function
      if ((cc === 'eq' || cc === 'ne') && (ty.callable || []).some(([a, n]) => flags.c >= a && flags.c < a + n)) return `typeof ${t} ${cc === 'eq' ? '===' : '!=='} "function"`;
      // an engine-internal iterator object (map / set / string iterator, generator): never one in raised code
      if (ty.internalIterators && flags.c >= ty.internalIterators[0] && flags.c < ty.internalIterators[0] + ty.internalIterators[1] && (cc === 'eq' || cc === 'ne')) return cc === 'eq' ? 'false' : 'true';
      if (ty.proxy !== undefined && flags.c === ty.proxy && (cc === 'eq' || cc === 'ne')) return `${cc === 'eq' ? '' : '!'}$proxies.has(${t})`;
      if (flags.c === ty.string && (cc === 'eq' || cc === 'ne')) return cc === 'eq' ? isStr : `!(${isStr})`;
      // JSType <= HeapBigInt (string 2, bigint 3; 0 / 1 are not values): a string or a bigint
      if (ty.bigint !== undefined && flags.c === ty.bigint && (cc === 'ls' || cc === 'hi')) { const e = `(${isStr} || typeof ${t} === "bigint")`; return cc === 'ls' ? e : `!${e}`; }
      if (ty.bigint !== undefined && flags.c === ty.bigint && (cc === 'eq' || cc === 'ne')) return `typeof ${t} ${cc === 'eq' ? '===' : '!=='} "bigint"`;
      if (ty.symbol !== undefined && flags.c === ty.symbol && (cc === 'eq' || cc === 'ne')) return `typeof ${t} ${cc === 'eq' ? '===' : '!=='} "symbol"`;
      // a native promise (the await fast path): any host promise
      if (ty.promise !== undefined && flags.c === ty.promise && (cc === 'eq' || cc === 'ne')) return cc === 'eq' ? `${t} instanceof Promise` : `!(${t} instanceof Promise)`;
      // a RegExp / Date object (the result check after an inlined new RegExp): a host one of that class
      for (const [k, C] of [['regexp', 'RegExp'], ['date', 'Date']])
        if (ty[k] !== undefined && flags.c === ty[k] && (cc === 'eq' || cc === 'ne')) return cc === 'eq' ? `${t} instanceof ${C}` : `!(${t} instanceof ${C})`;
      // a collection object (the result check after an inlined Map / WeakMap set): a host one of that class
      if (ty.classes && ty.classes[flags.c] && (cc === 'eq' || cc === 'ne')) return `${cc === 'eq' ? '' : '!'}(${t} instanceof ${ty.classes[flags.c]})`;
      // an object with a compiled layout: one raised code laid out
      if (ty.layoutObject !== undefined && flags.c === ty.layoutObject && (cc === 'eq' || cc === 'ne')) return `$shape(${t}) ${cc === 'eq' ? '!==' : '==='} 0`;
      if (ty.array !== undefined && flags.c === ty.array && (cc === 'eq' || cc === 'ne')) return cc === 'eq' ? `Array.isArray(${t})` : `!Array.isArray(${t})`;
      // one typed-array JSType: a host typed array of that kind (a Buffer is a Uint8Array)
      if (ty.typedArrays && flags.c >= ty.typedArrays[0] && flags.c < ty.typedArrays[0] + ty.typedArrays[1].length && (cc === 'eq' || cc === 'ne')) {
        const e = `(ArrayBuffer.isView(${t}) && ${t}[Symbol.toStringTag] === "${ty.typedArrays[1][flags.c - ty.typedArrays[0]]}")`;
        return cc === 'eq' ? e : `!${e}`;
      }
      if (flags.c === ty.firstObject && (cc === 'lo' || cc === 'hs')) return cc === 'hs' ? isObj : `!(${isObj})`;
      return null;
    }
    if (flags.kind === 'jm') {
      // (bits - base) <= c with base=false: boolean test
      if (BigInt(flags.base) === 6n && flags.c === 1 && (cc === 'ls' || cc === 'hi')) return cc === 'ls' ? `typeof ${flags.v} === "boolean"` : `typeof ${flags.v} !== "boolean"`;
      return null;
    }
    if (flags.kind === 'f') {
      const a = flags.a, b = flags.b;
      return { eq: `${a} === ${b}`, ne: `!(${a} === ${b})`, mi: `${a} < ${b}`, lo: `${a} < ${b}`, cc: `${a} < ${b}`, lt: `!(${a} >= ${b})`, ge: `${a} >= ${b}`, gt: `${a} > ${b}`,
        le: `!(${a} > ${b})`, hi: `!(${a} <= ${b})`, hs: `!(${a} < ${b})`, cs: `!(${a} < ${b})`, ls: `${a} <= ${b}`, pl: `!(${a} < ${b})`, vs: `(${a} !== ${a} || ${b} !== ${b})`, vc: `(${a} === ${a} && ${b} === ${b})` }[cc] ?? null;
    }
    if (flags.kind === 'tst') {
      if (flags.c !== undefined) return cc === 'eq' ? flags.c === 0n : cc === 'ne' ? flags.c !== 0n : null;
      return cc === 'eq' ? `${flags.e} === 0` : cc === 'ne' ? `${flags.e} !== 0` : null;
    }
    if (flags.kind === 'i') {
      const { a, b, w } = flags;
      const bits = w ? 32 : 64;
      if (a.c !== undefined && b.c !== undefined) {
        const sa = BigInt.asIntN(bits, a.c), sb = BigInt.asIntN(bits, b.c), ua = BigInt.asUintN(bits, a.c), ub = BigInt.asUintN(bits, b.c);
        return { eq: sa === sb, ne: sa !== sb, lt: sa < sb, ge: sa >= sb, gt: sa > sb, le: sa <= sb, lo: ua < ub, cc: ua < ub, hs: ua >= ub, cs: ua >= ub, hi: ua > ub, ls: ua <= ub }[cc] ?? null;
      }
      // unsigned against 0: never below, always at or above
      if (b.c !== undefined && BigInt.asUintN(bits, b.c) === 0n && (cc === 'lo' || cc === 'cc' || cc === 'hs' || cc === 'cs')) return cc === 'hs' || cc === 'cs';
      if (a.c !== undefined && BigInt.asUintN(bits, a.c) === 0n && (cc === 'hi' || cc === 'ls')) return cc === 'ls';
      const A = a.e, B = b.e;
      const ua = w ? `(${A} >>> 0)` : A, ub = w ? `(${B} >>> 0)` : B;   // 64-bit numbers: non-negative assumed for unsigned
      return { eq: `${A} === ${B}`, ne: `${A} !== ${B}`, lt: `${A} < ${B}`, ge: `${A} >= ${B}`, gt: `${A} > ${B}`, le: `${A} <= ${B}`,
        lo: `${ua} < ${ub}`, cc: `${ua} < ${ub}`, hs: `${ua} >= ${ub}`, cs: `${ua} >= ${ub}`, hi: `${ua} > ${ub}`, ls: `${ua} <= ${ub}`,
        mi: `${A} - ${B} < 0`, pl: `${A} - ${B} >= 0` }[cc] ?? null;
    }
    return null;
  }

  /** how many words past the eighth argument function g reads from its caller's outgoing area: loads from
   *  [x29, #16 + 8k] after the standard frame link (`stp x29, x30, [sp, #-16]!; mov x29, sp`) */
  incomingArgs(g) {
    (this.inArgs ||= new Map());
    if (this.inArgs.has(g)) return this.inArgs.get(g);
    let n = 0;
    const s0 = this.starts[g], e = this.img.functionEnd(g);
    let linked = false;
    for (let a = s0; a < e && a < s0 + 4 * 4096; a += 4) {
      const i = decode(this.img.word(a), a), o = i.ops || [];
      if (i.mnemonic === 'mov' && o[0] && rk(o[0]) === 'x29' && o[1] && rk(o[1]) === 'sp') { linked = true; continue; }
      if (!linked || !/^ld/.test(i.mnemonic)) continue;
      const mem = o.find((q) => q && q.t === 'mem');
      if (!mem || rk(mem.base) !== 'x29' || mem.index || (mem.disp || 0) < 16 || i.writeback) continue;
      n = Math.max(n, ((mem.disp - 16) >> 3) + (i.mnemonic === 'ldp' ? 2 : 1));
    }
    this.inArgs.set(g, n);
    return n;
  }

  // does a direct callee test argument register r as a JSValue before anything else reads it? A direct call
  // also passes unboxed int32 arguments (a raw 10 that is the number 10, used as `w`), so a constant immediate
  // is turned into undefined / null / false / true only when the callee's straight-line start tests it as a
  // value: `tst r, <numberTag / notCellMask register>` or `cmp r, #imm` with a JSValue immediate (through moves)
  argIsValue(g, r) {
    const C = this._aiv || (this._aiv = new Map()), key = g + ':' + r;
    if (C.has(key)) return C.get(key);
    const s0 = this.starts[g], e = this.img.functionEnd(g), regs = this.desc.registers, al = new Set([r]);
    const tagRegs = new Set([regs.numberTag, regs.notCellMask].filter(Boolean));
    let res = false;
    for (let a = s0, n = 0; a < e && n < 48; a += 4, n++) {
      const i = decode(this.img.word(a), a), o = i.ops || [], m = i.mnemonic;
      const reads = o.slice(1).filter((q) => q && q.t === 'reg').map((q) => ({ r: rk(q), w: isW(q) }));
      if (m === 'mov' && o[0] && o[1] && o[1].t === 'reg' && !isW(o[0]) && al.has(rk(o[1]))) { al.add(rk(o[0])); continue; }
      if (m === 'tst' && o[0] && al.has(rk(o[0])) && !isW(o[0]) && o[1] && tagRegs.has(rk(o[1]))) { res = true; break; }
      if (m === 'cmp' && o[0] && al.has(rk(o[0])) && !isW(o[0]) && o[1] && o[1].t === 'imm' && [2, 6, 7, 10].includes(Number(o[1].v))) { res = true; break; }
      if ((o[0] && o[0].t === 'reg' && al.has(rk(o[0])) && (m === 'cmp' || m === 'tst')) || reads.some((q) => al.has(q.r))) break;   // another use first: unknown
      if (/^(b|blr|br|ret)$/.test(m)) break;
      if (m === 'bl') { for (const q of [...al]) if (/^x([0-9]|1[0-8])$/.test(q)) al.delete(q); if (!al.size) break; continue; }   // a call: the caller-saved copies are gone
      if (/^(cbz|cbnz|tbz|tbnz|b\.\w+)$/.test(m)) continue;   // the fall-through path
      if (o[0] && o[0].t === 'reg' && al.has(rk(o[0]))) al.delete(rk(o[0]));   // redefined
      if (!al.size) break;
    }
    C.set(key, res); return res;
  }
  callFunction(g, F, st, usedLocal, fail) {
    const C = this.summ.get(g);
    const sets = [];
    // stack-passed arguments: the outgoing words [sp], [sp + 8], .. the callee reads as its incoming slots
    const nIn = this.incomingArgs(g);
    if (nIn) {
      const sp = F.sp, vals = [];
      for (let k = 0; k < nIn; k++) {
        const slot = sp && sp.k === 'sp' ? spSlot(sp.off + 8 * k) : null, fe = slot && F['@' + slot];
        vals.push(fe && fe.k === 'c' ? this.constAs(fe.v, '?', slot) : fe && fe.k === 'rt' ? usedLocal(slot) : null);
      }
      if (vals.includes(null)) fail('call:stack-args'); else sets.push(`G.$sa = [${vals.join(', ')}];`);
    }
    for (const r of C.use) {
      const fe = F[r];
      // a JSValue immediate (null 2, false 6, true 7, undefined 10) passed in an argument register is that value:
      // a direct callee's entry registers are untyped, and it tests them as values (`cmp x1, #0xa` is
      // `x1 !== undefined`; 2.1.339 f1842 -> f1896, an inlined `new C()` passing undefined as raw 10)
      if (fe && fe.k === 'c' && !r.startsWith('d') && [2n, 6n, 7n, 10n].includes(BigInt.asUintN(64, fe.v)) && !this.heap.off('arg-immediates') && this.argIsValue(g, r)) sets.push(`G.${r} = ${this.constAs(fe.v, 'v', r)};`);
      else if (fe && fe.k === 'c') sets.push(`G.${r} = ${r.startsWith('d') ? numText(f64bits(fe.v)) : this.constAs(fe.v, '?', r)};`);
      else if (fe && fe.k === 'rt') sets.push(`G.${r} = ${usedLocal(r)};`);
      // an inlined new Promise(executor): the executor gets resolve / reject as cells laid out on the stack
      // (header word, ..., the promise at +0x28): pass functions that settle that promise
      else if (fe && fe.k === 'sp' && (r === 'x0' || r === 'x1') && this.inlinePromise && (F['@' + spSlot(fe.off)] || {}).k === 'cellhdr' && (F['@' + spSlot(fe.off + 0x28)] || {}).k === 'rt')
        sets.push(`G.${r} = $settler(${usedLocal(spSlot(fe.off + 0x28))}, ${r === 'x0' ? 0 : 1});`);
      // a nullish-test word (value & ~8) left in an argument register: compare scratch, never a value a callee reads
      // the scratch words of an inlined type or barrier test (a cell's JSType byte, its header word, the
      // barrier threshold) left in an argument register: compared, never passed as a value
      else if (fe && (fe.k === 'jt' || fe.k === 'hdr' || (fe.k === 'ifld' && fe.name === 'barrierThreshold'))) { /* scratch */ }
      // an image address left in a scratch register (x10 = the words a template allocation copied, 2.1.339 f75
      // before f82): never a JS value (a closure's captures are a heap cell), so a callee's read of it is a stub
      // summary's conservative use
      else if (fe && fe.k === 'pc' && /^x(9|1[0-7])$/.test(r)) { /* scratch */ }
      // the same for a statics address (x9 = a site's static, 2.1.339 f58908 before f3856), an inlined
      // TypeInfo-flags byte (tif) and a value minus a tag constant (jm: `sub x1, x0, #6` of a boolean test,
      // f58578 before ToBoolean f38): compare scratch or addresses, never a JS value or an unboxed number
      else if (fe && ((fe.k === 'st' && /^x(9|1[0-7])$/.test(r)) || fe.k === 'tif' || fe.k === 'jm')) { /* scratch */ }
      // a host call's ignored result (CallDirectFunction.WithHostFrame: x0 'stop') or the caller's frame address (the
      // argument area of that call, x1): raised functions take JS values in registers, never a frame pointer, so a
      // callee's read of either is a stub summary's conservative use (canary m20-mapiter: console.log(..) then f())
      else if (fe && (fe.k === 'stop' || fe.k === 'sp')) { /* scratch */ }
      else if (!fe || fe.k === 'conflict' || fe.k === 'nullish') { /* never defined here, or defined differently on merging paths: native code would read garbage, so the callee's read is dead (a stub summary's conservative use) */ }
      else { fail('call:symbolic-arg'); if (ENV.RAISE_DEBUG) console.error('  symbolic', r, JSON.stringify(fe), 'callee f' + g, [...C.use].join(',')); }
    }
    // what this caller passes in x0 (argShapeOf): a known layout, else null
    if (C.use.has('x0')) { const AS = this.argShapes || (this.argShapes = new Map()), fe = F.x0; const M = AS.get(g) || (AS.set(g, new Map()), AS.get(g)), v = fe && fe.k === 'rt' && typeof fe.shape === 'number' && !fe.isStr ? fe.shape : null;
      const seen = this._argSeen || (this._argSeen = new Set()); M.set(this.curFn, seen.has(g) && M.get(this.curFn) !== v ? null : v); seen.add(g); }
    // a coroutine body returns its promise (what the arm64 code finds in x0 once the body first suspends)
    st(`${sets.join(' ')} ${C.async ? usedLocal('x0') + ' = ' : ''}f${g}();`);
    for (const r of C.def) { F[r] = RT(r.startsWith('d') ? 'f' : '?'); if (C.exp.has(r) && !(C.async && r === 'x0')) st(`${usedLocal(r)} = G.${r};`); }
    if (C.async) F.x0 = RT('v');
    const rr = this.dep('R' + g, this.retRegs && this.retRegs.get(g));
    if (rr) for (const [r, sh] of Object.entries(rr)) if (C.def.has(r) && F[r] && F[r].k === 'rt' && (F[r].t === 'v' || F[r].t === '?')) F[r].shape = sh;
    if (C.async) { /* x0 is the promise */ }
    else if (C.def.has('x0')) {
      const rf = this.dep('r' + g, this.retFacts?.get(g));
      if (rf && !rf.immediate) {
        F.x0 = RT(rf.t);
        if (rf.shape !== undefined) F.x0.shape = rf.shape;
        if (rf.guardedShape !== undefined) F.x0.guardedShape = rf.guardedShape;
      }
    }
  }

  /** call of a Bun JS builtin compiled into the image: the host's own builtin, x0 = this, x1..xk =
   *  the arguments the builtin's body reads */
  callHost(g, F, st, usedLocal, fail) {
    const path = this.hostFns.get(g);
    // a builtin whose host equivalent is a constant (descriptor path "=<word>"): its result folds
    if (path && path[0] === '=') { F.x0 = { k: 'c', v: BigInt(path.slice(1)) }; return; }
    if (!path) { fail('host:no-equivalent:' + (this.rec(g).source || '').replace(/^.*\//, '') + ':' + this.rec(g).name); F.x0 = RT('?'); return; }
    const C = this.summ.get(g);
    let k = 0;
    for (let a = 1; a < 8; a++) if (C.use.has('x' + a)) k = a;
    // the descriptor's arity for a builtin whose body reads more registers than it takes arguments
    const jb = this.desc.jsBuiltins, rr = this.rec(g), key = rr && jb && rr.source ? `${rr.source.slice(jb.sourcePrefix.length)}:${rr.name}` : null;
    if (key && jb.arity && key in jb.arity) k = jb.arity[key];
    // a builtin that reads its argument count gets it in x1 (boxed int) and its arguments from x2
    const counted = key && jb.argumentCount && jb.argumentCount.includes(key) && F.x1 && F.x1.k === 'c' ? Number(F.x1.v & 0xffffffffn) : null;
    const v = (r) => { const fe = F[r]; if (fe && fe.k === 'c') return this.constAs(fe.v, 'v', r); if (fe && fe.k === 'rt') return usedLocal(fe.alias || r); if (!fe) return 'undefined'; return null; };
    if (this.hostBodyFns.has(g)) {
      let n = 0;
      for (let a = 0; a < 8; a++) if (C.use.has('x' + a)) n = a + 1;
      let bargs = Array.from({ length: n }, (_, a) => v('x' + a));
      // registers the body reads past the first with no JS value (scratch, saved registers) are not
      // arguments; the host function ignores the missing trailing ones
      if (bargs[0] !== null && bargs.includes(null)) bargs = bargs.slice(0, bargs.indexOf(null));
      if (bargs.includes(null)) { if (ENV.RAISE_DEBUG) console.error('  host-body-arg', path, n, JSON.stringify(Array.from({ length: n }, (_, a) => F['x' + a]), (q, w) => (typeof w === 'bigint' ? String(w) : w))); fail('host:symbolic-arg'); F.x0 = RT('?'); return; }
      usedLocal('x0'); st(`x0 = $B(${JSON.stringify(path)})(${bargs.join(', ')});`);
      F.x0 = RT('v'); return;
    }
    let args = (counted !== null ? ['x0', ...Array.from({ length: counted }, (_, a) => 'x' + (a + 2))] : ['x0', ...Array.from({ length: k }, (_, a) => 'x' + (a + 1))]).map(v);
    // a body that reads more registers than the call passes (scratch it saves, a register it reads before
    // writing): the registers past the first one with no JS value are not arguments; a host builtin
    // ignores the missing trailing ones the same way it ignores extra ones
    if (counted === null && args[0] !== null && args.includes(null) && !(key && jb.arity && key in jb.arity)) args = args.slice(0, args.indexOf(null));
    if (args.includes(null)) { if (ENV.RAISE_DEBUG) console.error('  host-arg', path, k, counted, JSON.stringify(['x0','x1','x2','x3','x4','x5'].map((r) => F[r]), (q, w) => (typeof w === 'bigint' ? String(w) : w))); fail('host:symbolic-arg'); F.x0 = RT('?'); return; }
    if (this.hostRestFns.has(g) && args.length > 1) args[args.length - 1] = '...' + args[args.length - 1];
    usedLocal('x0'); st(`x0 = $B(${JSON.stringify(path)}).call(${args.join(', ')});`);
    F.x0 = RT('v');
  }

  /** the immediate a stub thunk moves into register r before its jump */
  /** Map(x26 offset -> {module, name}) of the named imports of Node builtins (builtinImportStatics), the
   *  modules' exports read from the raising node's own builtins */
  builtinImports() {
    if (this._bimp !== undefined) return this._bimp;
    let ex = null;
    try {
      const req = createRequire(import.meta.url); ex = {};
      for (const m of builtinModules) if (!m.startsWith('_') && !m.includes(':') && !['wasi', 'sys', 'punycode', 'test', 'sqlite', 'sea'].includes(m)) { try { ex[m] = new Set(Object.keys(req(m))); } catch (e) { /* not loadable here */ } }
    } catch (e) { ex = null; }
    return (this._bimp = ex && this.text ? builtinImportStatics(this.img, this.text, ex) : null);
  }

  thunkImmOf(t, r) {
    for (let a = t, n = 0; n < 4; n++, a += 4) {
      const i = decode(this.img.word(a), a);
      if ((i.mnemonic === 'mov' || i.mnemonic === 'movz') && rk(i.ops[0]) === r && i.ops[1].t === 'imm') return Number(i.ops[1].v) * 2 ** immShift(i.ops[1]);
      if (i.sem.br) break;
    }
    return null;
  }

  /** the source (file or module name) of a map unit */
  unitSource(u) {
    if (!this.map) return null;
    const r = this.map.functions.find((x) => x && x.unit === u && x.source);
    return r ? r.source : null;
  }

  /** a builtin-method form name (ArraySlice, StringStartsWith, RegExpTest) -> the method's name */
  builtinMethodName(form) {
    const m = /^(Array|String|RegExp|Object|Map|Set|Number|Math|JSON|Promise|Function)([A-Z]\w*)$/.exec(form);
    return m ? m[2][0].toLowerCase() + m[2].slice(1) : null;
  }

  /** A constructor specialization checks the parent function's structure before
   *  inlining its work. The other edge gets that function's apply and invokes it
   *  with the receiver and the constructed arguments object. */
  applyStructureGuard(c, k, receiver) {
    const [read, expected, compare, miss] = c.ins.slice(k, k + 4);
    if (expected.mnemonic !== 'ldr' || !isW(expected.ops[0]) || expected.ops[1].t !== 'mem' ||
        rk(expected.ops[1].base) !== 'x26' || expected.ops[1].index || rk(expected.ops[0]) === rk(read.ops[0]) ||
        compare.mnemonic !== 'cmp' || !isW(compare.ops[0]) ||
        rk(compare.ops[0]) !== rk(read.ops[0]) || rk(compare.ops[1]) !== rk(expected.ops[0]) ||
        miss.mnemonic !== 'b.ne') return false;
    const slow = c.idx.get(miss.sem.br.target);
    if (slow === undefined) return false;
    const calls = [];
    for (const ins of c.ins.slice(slow, slow + 18)) {
      if (ins.mnemonic === 'bl') calls.push(ins.sem.br.target);
      else if (ins.sem.br || ins.mnemonic === 'ret') break;
      if (calls.length === 3) break;
    }
    if (calls.length !== 3) return false;
    const [get, args, call] = calls;
    return this.stubName(get) === 'GetById' && this.thunkMov(get, 'x0') === receiver &&
      this.ident(this.thunkImm(get)) === 'apply' && this.stubName(args) === 'CreateArguments' &&
      /^CallValue\.Ordinary\.n2$/.test(refineStub(this, this.stubName(call), call));
  }

  /** a branch on what the code read from a Structure: is its taken edge the nearer one to a generic
   *  ->Operation call (the path that does what the fast path does without the Structure)? */
  towardOperation(i) {
    const dist = (a0) => {
      const seen = new Set(), q = [[a0, 0]];
      while (q.length) {
        const [a, d] = q.shift();
        if (seen.has(a) || d > 64 || a < 0 || a + 4 > this.img.codeSize) continue;
        seen.add(a);
        const x = decode(this.img.word(a), a), mm = x.mnemonic;
        if (mm === 'bl') { const nm = this.stubName(x.sem.br.target) || ''; if (/->/.test(nm) && !/StopAtNativeResult|Throw/.test(nm)) return d; }
        if (mm === 'ret' || mm === 'udf' || mm === 'br') continue;
        if (mm === 'b' && x.sem.br) { q.push([x.sem.br.target, d + 1]); continue; }
        if (x.sem.br && x.sem.br.kind !== 'call') { q.push([x.sem.br.target, d + 1]); q.push([a + 4, d + 1]); continue; }
        q.push([a + 4, d + 1]);
      }
      return Infinity;
    };
    const t = dist(i.sem.br.target), f = dist(i.addr + 4);
    return t <= f;
  }

  /** the register a stub copy tests for a cell first (`tst xR, <notCellMask>`): its operand when the
   *  copy is specialised to the caller's register (GetLengthAtSite on x21) */
  cellTestReg(t) {
    if (t === undefined) return null;
    const i = decode(this.img.word(t), t);
    return i.mnemonic === 'tst' && i.ops[1].t === 'reg' && rk(i.ops[1]) === this.desc.registers.notCellMask && /^x\d+$/.test(rk(i.ops[0])) ? rk(i.ops[0]) : null;
  }

  /** does the code at a call a stub named like re within a few instructions (moves only before it)? */
  missCalls(a, re, max = 4) {
    for (let n = 0; n < max && a >= 0 && a + 4 <= this.img.codeSize; n++, a += 4) {
      const i = decode(this.img.word(a), a);
      if (i.mnemonic === 'bl') return re.test(this.stubName(i.sem.br.target) || '');
      if (i.mnemonic !== 'mov' && i.mnemonic !== 'movz' && i.mnemonic !== 'movk') return false;
    }
    return false;
  }

  /** A layout guard whose fall-through indexes a field-offset table and whose miss shares the shape guards' target. */
  hasLayoutReadFallback(branch, object) {
    if (branch.addr < 12) return false;
    const word = (pc) => decode(this.img.word(pc), pc), miss = branch.sem.br.target;
    const range = word(branch.addr - 12), member = word(branch.addr - 8);
    if (range.mnemonic !== 'b.hs' || member.mnemonic !== 'tbz' || range.sem.br.target !== miss || member.sem.br.target !== miss) return false;
    for (let d = 4; d <= 64 && branch.addr + d + 20 <= this.img.codeSize; d += 4) {
      const pc = branch.addr + d, page = word(pc);
      if (page.sem.br) break;
      if (page.mnemonic !== 'adrp') continue;
      const base = word(pc + 4), offset = word(pc + 8), add = word(pc + 12), load = word(pc + 16);
      if (base.mnemonic === 'add' && rk(base.ops[1]) === rk(page.ops[0]) && base.ops[2].t === 'imm'
          && offset.mnemonic === 'ldrb' && rk(offset.ops[1].base) === rk(base.ops[0]) && offset.ops[1].index
          && add.mnemonic === 'add' && rk(add.ops[1]) === object && rk(add.ops[2]) === rk(offset.ops[0])
          && /^ldu?r$/.test(load.mnemonic) && rk(load.ops[1].base) === rk(add.ops[0])) return true;
    }
    return false;
  }

  /** the builtin a FillBuiltinValue block at address a loads (mov x10, #key; movk; bl ...->FillBuiltinValue) */
  builtinValueAt(a) {
    let key = 0n;
    for (let n = 0; n < 4; n++, a += 4) {
      const i = decode(this.img.word(a), a);
      if ((i.mnemonic === 'mov' || i.mnemonic === 'movz') && rk(i.ops[0]) === 'x10' && i.ops[1].t === 'imm') key = BigInt(i.ops[1].v) << BigInt(immShift(i.ops[1]));
      else if (i.mnemonic === 'movk' && rk(i.ops[0]) === 'x10') key |= BigInt(i.ops[1].v) << BigInt(immShift(i.ops[1]));
      else if (i.mnemonic === 'bl') { if (!/->Fill(Watched)?BuiltinValue$/.test(this.stubName(i.sem.br.target) || '')) return null; const id = Number(key & 0xffffffn); return this.builtins ? this.builtins[id] || null : null; }
      else return null;
    }
    return null;
  }

  /** the register copies (to <- from) a per-site stub thunk makes before jumping into a shared body:
   *  leading `mov xA, xB` instructions, following `b` into the next thunk (x9 immediates stay thunkImm's) */
  thunkMoves(t) {
    const out = [];
    for (let a = t, n = 0; n < 6; n++) {
      if (a < 0 || a + 4 > this.img.codeSize) break;
      const i = decode(this.img.word(a), a);
      if (i.mnemonic === 'mov' && i.ops[0].t === 'reg' && i.ops[1].t === 'reg' && !isW(i.ops[0]) && !isW(i.ops[1]) && rk(i.ops[1]) !== 'sp') { out.push([rk(i.ops[0]), rk(i.ops[1])]); a += 4; continue; }
      if (i.mnemonic === 'b' && i.sem && i.sem.br && n > 0 && out.length) { a = i.sem.br.target; continue; }
      break;
    }
    return out;
  }

  /** register a per-site stub thunk copies into `to` before jumping to the shared body (mov to, xN) */
  thunkMov(t, to) {
    const i = decode(this.img.word(t), t);
    return i.mnemonic === 'mov' && rk(i.ops[0]) === to && i.ops[1].t === 'reg' ? rk(i.ops[1]) : null;
  }

  /** immediate a per-site stub thunk loads into w9 before jumping to the shared body (site / name number) */
  thunkImm(t) {
    for (let a = t, n = 0, jumps = 0; n < 6; n++, a += 4) {
      const i = decode(this.img.word(a), a);
      if ((i.mnemonic === 'mov' || i.mnemonic === 'movz') && rk(i.ops[0]) === 'x9' && i.ops[1].t === 'imm') {
        let v = Number(i.ops[1].v) * 2 ** immShift(i.ops[1]);
        const k = decode(this.img.word(a + 4), a + 4);   // a wide number: mov + movk (wideSiteThunk)
        if (k.mnemonic === 'movk' && rk(k.ops[0]) === 'x9' && k.ops[1].t === 'imm') { const sh = immShift(k.ops[1]); v = v % 2 ** sh + Number(k.ops[1].v) * 2 ** sh + (sh < 16 ? 0 : Math.floor(v / 2 ** (sh + 16)) * 2 ** (sh + 16)); }
        return v;
      }
      // a register-move thunk that jumps into the per-site thunk setting x9 (v5: mov x0, x1; b <mov w9, #id; b body>)
      if (i.mnemonic === 'b' && jumps++ < 2 && n > 0) { a = i.sem.br.target - 4; continue; }
      if (i.sem.br) break;
    }
    return null;
  }

  /** a word of a table the instance points at -> JS expression, or null */
  instanceTableLoad(table, disp) {
    if (table === 'singleCharacterStrings' && disp % 8 === 0 && disp >= 0 && disp < 256 * 8) return JSON.stringify(String.fromCharCode(disp / 8));
    return null;
  }

  /** property-name identifier number -> JS text */
  /** the fields of the layout of a shape (ProgramTables.layouts -> LayoutData + FieldData[]):
   *  Map(byte offset in the cell -> {name, rep}) or null (aot/object/AOTLayoutData.h) */
  /** a layout holding private fields (#x; FieldData name word bit 31): raised code keeps those in $priv maps by
   *  (class token, index; index k = FieldData k, field 0 holds the class token itself), which the slot
   *  offsets alone do not name. Raised objects of such a layout carry no shape ($alloc(sh, 1), $NOSH), so the
   *  code's shape tests send them down the generic path ($priv*); a known-shape slot access falls back */
  privateLayout(shape) {
    if (typeof shape !== 'number') return false;
    this.privLayoutCache ||= new Map();
    if (this.privLayoutCache.has(shape)) return this.privLayoutCache.get(shape);
    const T = this.desc.programTables || {}, lays = programTable(this.img, T.layoutsIndex), img = this.img;
    let r = false;
    if (lays && shape < lays.n && img.u32(lays.at + 4 * shape) && !(T.scopeLayout && (img.u32(img.off + img.sections.ProgramTables[0] + img.u32(lays.at + 4 * shape)) & 15) === T.scopeLayout.kind)) {
      const L = img.off + img.sections.ProgramTables[0] + img.u32(lays.at + 4 * shape), nf = img.dv.getUint16(L + 16, true);
      for (let k = 0; k < nf && !r; k++) if (img.u32(L + T.layoutDataSize + 12 * k) >>> 31) r = true;
    }
    this.privLayoutCache.set(shape, r);
    return r;
  }
  /** a method kept in an object literal's layout (SlotData representation 0x12, 2.1.339 f17's option table): a
   *  u32 word at the field's slot (0 when made) and the scope cell it closes over, compressed (>> 3), in the
   *  unnamed slot 4 bytes after it. The layout's operand words after its FieldData give the closure: the word
   *  before (rep 2 << 24 | scope slot) is its closure number (the one NewSlimClosure's x9 uses).
   *  -> {at: 'word' | 'scope', name, closure} for a slot of such a field, else null */
  methodSlot(shape, off) {
    if (typeof shape !== 'number') return null;
    const parsed = this.methodLayout(shape);
    if (parsed) return parsed.get(off) || null;
    this.methodSlotCache ||= new Map();
    const key = shape + ':' + off;
    if (this.methodSlotCache.has(key)) return this.methodSlotCache.get(key);
    let r = null;
    const T = this.desc.programTables || {}, lays = programTable(this.img, T.layoutsIndex), img = this.img, fs = this.layoutFields(shape);
    const own = fs && fs.get(off), prev = fs && fs.get(off - 4), fld = own && own.rep === 0x12 ? own : !own && prev && prev.rep === 0x12 ? prev : null;
    if (fld && lays && shape < lays.n && img.u32(lays.at + 4 * shape) && !fs.get(0)?.scope) {
      const L = img.off + img.sections.ProgramTables[0] + img.u32(lays.at + 4 * shape), nf = img.dv.getUint16(L + 16, true), E = L + T.layoutDataSize + 12 * nf;
      const scope = (fld === own ? off + 4 : off) | (2 << 24), n = img.u32(E), hits = [];
      for (let k = 2; k <= 2 * Math.min(n, 64); k++) if (img.u32(E + 4 * k) === scope) hits.push(img.u32(E + 4 * k - 4));
      if (hits.length === 1 && hits[0] > 0 && hits[0] < 0x1000000) r = { at: fld === own ? 'word' : 'scope', name: fld.name, closure: hits[0] };
    }
    this.methodSlotCache.set(key, r);
    return r;
  }
  /** The operand words give one (field index, closure, compressed scope slot) row per layout method. */
  methodLayout(shape) {
    this.methodLayouts ||= new Map();
    if (this.methodLayouts.has(shape)) return this.methodLayouts.get(shape);
    const T = this.desc.programTables, img = this.img, layouts = programTable(img, T?.layoutsIndex);
    const fields = this.layoutFields(shape);
    let slots = null;
    if (fields && layouts && shape < layouts.n && ![...fields.values()].some((field) => field.scope)) {
      const section = img.section('ProgramTables');
      const at = section.at + img.u32(layouts.at + 4 * shape);
      const count = img.u16(at + 16), words = img.u16(at + 18);
      const rows = at + T.layoutDataSize, operands = rows + count * 12;
      if (words > 0 && words % 3 === 0 && operands + words * 4 <= section.at + section.size) {
        slots = new Map();
        for (let k = 0; k < words; k += 3) {
          const row = operands + k * 4;
          const index = img.u32(row), closure = img.u32(row + 4), scopeWord = img.u32(row + 8);
          if (index >= count || closure === 0 || closure >= 0x1000000 || scopeWord >>> 24 !== 2) { slots = null; break; }
          const offset = img.u32(rows + index * 12 + 8) & 0xffffff, scope = scopeWord & 0xffffff;
          const field = fields.get(offset), previous = slots.get(scope);
          if (field?.rep !== 0x12 || scope % 4 || scope < 8 || fields.has(scope) || slots.has(offset)) { slots = null; break; }
          slots.set(offset, { at: 'word', name: field.name, closure });
          const captures = previous?.methods || [];
          slots.set(scope, { at: 'scope', methods: [...captures, { name: field.name, closure }] });
        }
      }
    }
    this.methodLayouts.set(shape, slots);
    return slots;
  }
  layoutFields(shape) {
    this.layoutCache ||= new Map();
    if (this.layoutCache.has(shape)) return this.layoutCache.get(shape);
    const T = this.desc.programTables || {}, lays = programTable(this.img, T.layoutsIndex), img = this.img;
    let out = null;
    if (lays && shape < lays.n && img.u32(lays.at + 4 * shape) && T.scopeLayout && (img.u32(img.off + img.sections.ProgramTables[0] + img.u32(lays.at + 4 * shape)) & 15) === T.scopeLayout.kind) {
      // a scope cell (the variables closures capture by reference): word 5 = number of slots, then
      // (name, offset24 | rep8) pairs from word 7; a slot is the property $s<offset> of the raised object
      const S = T.scopeLayout, L = img.off + img.sections.ProgramTables[0] + img.u32(lays.at + 4 * shape), n = img.u32(L + 4 * S.countWord);
      out = new Map();
      for (let k = 0; k < n && k < 256; k++) { const w = img.u32(L + 4 * (S.firstPair + 2 * k) + 4); out.set(w & 0xffffff, { name: '$s' + (w & 0xffffff), rep: w >>> 24, scope: true }); }
    } else if (lays && shape < lays.n && img.u32(lays.at + 4 * shape)) {
      const L = img.off + img.sections.ProgramTables[0] + img.u32(lays.at + 4 * shape), nf = img.dv.getUint16(L + 16, true);
      out = new Map();
      for (let k = 0; k < nf; k++) {
        const Fd = L + T.layoutDataSize + 12 * k, nm = img.u32(Fd) & 0xffffff, slot = img.u32(Fd + 8);
        // an optional property of the object's declared type that this layout does not hold (descriptor
        // fieldAbsent): its slot is shared with a present one, so it names nothing
        const FA = T.fieldAbsent;
        if (FA && ((img.u32(Fd + FA.word) & FA.mask) === FA.value)) continue;
        const name = this.ident(nm);
        if (name !== null) out.set(slot & 0xffffff, { name, rep: slot >>> 24 });
      }
    }
    this.layoutCache.set(shape, out);
    return out;
  }
  /** shape -> class number of an Instance layout (LayoutData word 1: the per-class prototype cache's index
   *  and, by the descriptor's classRequest, the NewClass request) */
  instanceClasses() {
    if (this.instClassMap) return this.instClassMap;
    const M = this.instClassMap = new Map(), T = this.desc.programTables || {}, lays = programTable(this.img, T.layoutsIndex), img = this.img;
    for (let sh = 0; lays && sh < lays.n; sh++) {
      const lo = img.u32(lays.at + 4 * sh), L = img.off + img.sections.ProgramTables[0] + lo;
      if (lo && (img.u32(L) & 15) === T.instanceLayoutKind) M.set(sh, img.u32(L + 4));
    }
    return M;
  }

  /** FunctionID of a class method -> shape of the class's instances (Instance layouts: ClassData
   *  before the LayoutData, MethodData[] after the fields and field operands) */
  /** a function the map starts in the middle of another one, entered only by that one's jump after a shape test
   *  of x0 (`ldur w1, [x0, #12]; orr w1, w1, #0x800000; cmn w1, #s; b.eq START`: a constructor's field stores
   *  past its receiver check): x0's shape there, else null */
  entryShape(f) {
    (this.entryShapeMap ||= new Map());
    if (this.entryShapeMap.has(f)) return this.entryShapeMap.get(f);
    let r = null;
    const S = this.img.starts(), t = S[f], w0 = this.desc.jsvalue.shapeWordOffset;
    if (f > 0 && w0 !== undefined) {
      const dec = (a) => decode(this.img.word(a), a);
      let shapes = [];
      for (let a = S[f - 1]; a < t; a += 4) {
        const i = dec(a);
        if (!(i.sem && i.sem.br && i.sem.br.target === t)) continue;
        // a shape range test (`ldur w1, [x0, #12]; mov w2, #K; add w1, w1, w2; cmp w1, #N; b.hs THROW; b START`,
        // 2.1.339 f1656 -> f1657): shapes K-N+1..K; the one whose fields every other has (same names); an
        // `undefined` test that jumps to the same `b START` is ignored
        const q = [dec(a - 20), dec(a - 16), dec(a - 12), dec(a - 8), dec(a - 4)];
        if (i.mnemonic === 'b' && q[4].mnemonic === 'b.hs' && q[3].mnemonic === 'cmp' && q[3].ops[1].t === 'imm' && q[2].mnemonic === 'add' && q[1].mnemonic === 'mov' && q[1].ops[1].t === 'imm'
          && q[0].mnemonic === 'ldur' && rk(q[0].ops[1].base) === 'x0' && q[0].ops[1].disp === w0 && isW(q[0].ops[0]) && rk(q[2].ops[1]) === rk(q[0].ops[0]) && rk(q[2].ops[2]) === rk(q[1].ops[0]) && rk(q[3].ops[0]) === rk(q[0].ops[0])) {
          const K = Number(q[1].ops[1].v) * 2 ** immShift(q[1].ops[1]), N = Number(q[3].ops[1].v);
          const cands = Array.from({ length: N }, (_, j) => K - j).filter((sh) => this.layoutFields(sh));
          const sub = (x, y) => [...this.layoutFields(x)].every(([o, fd]) => this.layoutFields(y).has(o) && this.layoutFields(y).get(o).name === fd.name && this.layoutFields(y).get(o).rep === fd.rep);
          const pick = N > 0 && N <= 8 && cands.length === N ? cands.find((x) => cands.every((y) => sub(x, y))) : undefined;
          if (pick === undefined) { shapes = null; break; }
          shapes.push(pick); continue;
        }
        // one shape by register (`ldur w17, [x0, #12]; mov w16, #-s; cmp w17, w16; b.ne THROW; b START`, f1696 -> f1697)
        if (i.mnemonic === 'b' && q[4].mnemonic === 'b.ne' && q[3].mnemonic === 'cmp' && q[3].ops[1].t === 'reg' && q[2].mnemonic === 'mov' && q[2].ops[1].t === 'imm'
          && q[1].mnemonic === 'ldur' && rk(q[1].ops[1].base) === 'x0' && q[1].ops[1].disp === w0 && isW(q[1].ops[0]) && rk(q[3].ops[0]) === rk(q[1].ops[0]) && rk(q[3].ops[1]) === rk(q[2].ops[0])) {
          const sh = -Number(BigInt.asIntN(32, BigInt(q[2].ops[1].v) * 2n ** BigInt(immShift(q[2].ops[1]))));
          if (!(sh > 0) || !this.layoutFields(sh)) { shapes = null; break; }
          shapes.push(sh); continue;
        }
        if (i.mnemonic === 'b.eq' && q[4].mnemonic === 'cmp' && q[4].ops[1].t === 'imm' && Number(q[4].ops[1].v) === 0xa && rk(q[4].ops[0]) === 'x0' && dec(i.sem.br.target).mnemonic === 'b' && dec(i.sem.br.target).sem.br.target === t) continue;
        const p = [dec(a - 12), dec(a - 8), dec(a - 4)];
        const ok = i.mnemonic === 'b.eq' && p[0].mnemonic === 'ldur' && rk(p[0].ops[1].base) === 'x0' && p[0].ops[1].disp === w0 && isW(p[0].ops[0])
          && p[1].mnemonic === 'orr' && p[1].ops[2].t === 'imm' && BigInt(p[1].ops[2].v) === 0x800000n && p[2].mnemonic === 'cmn' && p[2].ops[1].t === 'imm'
          && rk(p[1].ops[0]) === rk(p[0].ops[0]) && rk(p[2].ops[0]) === rk(p[0].ops[0]);
        if (!ok) { shapes = null; break; }
        shapes.push(Number(p[2].ops[1].v));
      }
      if (shapes && shapes.length && shapes.every((x) => x === shapes[0])) r = shapes[0];
    }
    this.entryShapeMap.set(f, r);
    return r;
  }

  methodShapes() {
    if (this.methodShapeMap) return this.methodShapeMap;
    const M = this.methodShapeMap = new Map(), found = [], T = this.desc.programTables || {}, lays = programTable(this.img, T.layoutsIndex), img = this.img;
    // Instance layouts: ClassData (classDataSize bytes before the LayoutData and its optional words) word 1 =
    // the parent's class number (~0 = none), word 2 = the constructor's FunctionID, word 4 = prototype members,
    // word 5 = static members; LayoutData word 1 = the class number. MethodData (after the fields and field
    // operands): name24 | flags8 (low 2 bits: 0 method, 1 getter, 2 setter), FunctionID; the prototype's
    // members first, then the statics. r9-classes.
    const classes = [];   // ordinal -> {sh, cls, parent class number, ctorFid}
    for (let sh = 0; lays && sh < lays.n; sh++) {
      const lo = img.u32(lays.at + 4 * sh);
      if (!lo) continue;
      const L = img.off + img.sections.ProgramTables[0] + lo, w0 = img.u32(L);
      if ((w0 & 15) !== T.instanceLayoutKind) continue;
      const pre = (w0 >>> 29 & 1 ? 16 : 0) + (w0 >>> 28 & 1 ? 4 : 0), CD = L - pre - T.classDataSize;
      const nMethods = img.u32(CD + T.classDataMethods), nStatics = img.u32(CD + T.classDataMethods + 4);
      classes.push({ sh, cls: img.u32(L + 4), parent: img.u32(CD + 4), ctorFid: img.u32(CD + 8) });
      const nf = img.dv.getUint16(L + 16, true), nfo = img.dv.getUint16(L + 18, true);
      const at = L + T.layoutDataSize + 12 * nf + 4 * nfo;
      for (let k = 0; k < nMethods + (nStatics < 4096 ? nStatics : 0) && k < 4096; k++) {
        const w = img.u32(at + 8 * k);
        found.push({ name: this.ident(w & 0xffffff), nameId: w & 0xffffff, flags: w >>> 24, isStatic: k >= nMethods, fid: img.u32(at + 8 * k + 4), sh, cls: classes.length - 1 });
      }
    }
    this.classList = classes; this.classMembers = found;
    const ordOf = new Map(classes.map((c, k) => [c.cls, k]));
    // a method's receiver is an instance of its class or of any subclass that inherits it
    const below = (c, name) => [classes[c].sh, ...classes.flatMap((d, k) => (ordOf.get(d.parent) === c && !found.some((o) => o.cls === k && o.name === name && !o.isStatic) ? below(k, name) : []))];
    // the image numbers functions globally (FunctionID), the map per unit (the compiler's ids): within one unit
    // the two differ by one constant K, the one under which the most method names match a map body of that
    // name in that unit. Keys are `unit:id` (ids repeat across units: an image with Node-compat classes)
    const bodies = new Map(), maxId = new Map();   // name -> [{unit, id}]
    (this.map ? this.map.functions : []).forEach((r) => {
      // only the raised units: Bun's builtins and Node-compat modules are the host's (their classes too), and
      // their many common member names would outvote the program's own unit
      if (!r || this.hostFns.has(r.index)) return;
      maxId.set(r.unit, Math.max(maxId.get(r.unit) ?? 0, r.id));
      if (r.name) { if (!bodies.has(r.name)) bodies.set(r.name, []); bodies.get(r.name).push(r); }
    });
    const votes = new Map();   // unit -> Map(K -> count)
    for (const m of found) for (const r of new Set((bodies.get(m.name) || []).map((r) => `${r.unit}:${m.fid - r.id}`))) {
      const [u, K] = r.split(':').map(Number);
      if (!votes.has(u)) votes.set(u, new Map());
      votes.get(u).set(K, (votes.get(u).get(K) || 0) + 1);
    }
    const cand = [];   // [{unit, K, n}] best K per unit, only when it explains at least two methods (or the unit's only one)
    for (const [u, vs] of votes) {
      const best = [...vs].sort((x, y) => y[1] - x[1]);
      if (best[0][1] >= 2 || (best.length === 1 && best[0][1] >= 1)) if (!(best[1] && best[1][1] === best[0][1])) cand.push({ unit: u, K: best[0][0], n: best[0][1] });
    }
    // FunctionIDs are global, so the units' ranges [K, K + max id] are disjoint: the better-supported unit wins
    const unitK = [];
    for (const c of cand.sort((a, b) => b.n - a.n)) if (c.K >= 0 && !unitK.some((o) => c.K <= o.K + maxId.get(o.unit) && o.K <= c.K + maxId.get(c.unit))) unitK.push(c);
    for (const m of found) {
      let hits = unitK.filter(({ unit, K }) => m.fid - K >= 0 && m.fid - K <= maxId.get(unit));
      // a named method: the unit with a body of that name at that id (unnamed: only an unambiguous range)
      if (m.name) hits = hits.filter(({ unit, K }) => (bodies.get(m.name) || []).some((r) => r.unit === unit && r.id === m.fid - K));
      if (hits.length !== 1) continue;
      const { unit, K } = hits[0];
      m.unit = unit; m.id = m.fid - K;
      if (m.isStatic) continue;
      const shs = below(m.cls, m.name);
      M.set(`${unit}:${m.fid - K}`, shs.length === 1 ? shs[0] : shs);
    }
    // a constructor: in the unit of its class's members, else the one unit whose range holds it
    classes.forEach((c, k) => {
      const mine = found.find((m) => m.cls === k && m.unit !== undefined);
      const hits = mine ? unitK.filter((u) => u.unit === mine.unit) : unitK.filter(({ unit, K }) => c.ctorFid - K >= 0 && c.ctorFid - K <= maxId.get(unit));
      if (hits.length === 1 && c.ctorFid !== 0xffffffff) { c.unit = hits[0].unit; c.ctorId = c.ctorFid - hits[0].K; }
    });
    // an image with no function records (v5): a FunctionID less the ProgramTables FunctionID base is the
    // ClosureWords number (functionIdBase), so constructors and members are closures by number (2.1.339: 2,411
    // classes, 16,283 members, none placed by the vote above)
    const fidBase = this.noRecords ? this.functionIdBase() : null;
    if (fidBase !== null) {
      const cl = (fid) => (fid !== 0xffffffff && fid >= fidBase && this.closureEntry.has(fid - fidBase) ? fid - fidBase : undefined);
      for (const c of classes) if (c.ctorId === undefined) c.ctorId = cl(c.ctorFid);
      for (const m of found) if (m.id === undefined) m.id = cl(m.fid);
    }
    if (ENV.RAISE_DEBUG) console.error('  methodShapes', JSON.stringify(unitK), M.size);
    return M;
  }
  /** ClosureWords index -> the descriptor's builtinClosures entry it matches (flags, and the step from the entry
   *  before it), or null */
  builtinClosure(k) {
    const bcs = this.desc.builtinClosures, cw = this.img.sections.ClosureWords;
    if (!bcs || !cw || k < 1 || 8 * k + 8 > cw[1]) return null;
    const at = this.img.off + cw[0] + 8 * k, flags = this.img.u32(at + 4) >>> 24, pflags = this.img.u32(at - 4) >>> 24, delta = this.img.u32(at) - this.img.u32(at - 8);
    return bcs.find((b) => b.flags === flags && b.prevFlags === pflags && b.prevDelta === delta) || null;
  }
  /** class number (an Instance layout's LayoutData word 1) -> {sh, cls, parent, ctorId, unit, members: [{name,
   *  nameId, flags, isStatic, id}]} */
  classInfo(cls) {
    this.methodShapes();
    const k = this.classList.findIndex((c) => c.cls === cls);
    if (k < 0) return null;
    return { ...this.classList[k], members: this.classMembers.filter((m) => m.cls === k) };
  }
  /** a NewClass request (byte offset into ProgramTables.requests) -> the class number it holds */
  classOfRequest(req) {
    const r = programTable(this.img, this.desc.programTables && this.desc.programTables.requestsIndex);
    if (!r || req % 4 || req / 4 >= r.n) return null;
    return this.img.u32(r.at + req);
  }
  /** Template request: a segment count, then pairs of cooked-plus-one and raw string constant numbers. */
  templateRequest(offset) {
    const r = programTable(this.img, this.desc.programTables?.requestsIndex);
    if (!this.text || !r || !Number.isSafeInteger(offset) || offset < 0 || offset % 4 || offset / 4 >= r.n) return null;
    const at = r.at + offset, count = this.img.u32(at);
    if (count > (r.n - offset / 4 - 1) / 2) return null;
    const cooked = [], raw = [];
    for (let i = 0; i < count; i++) {
      const c = this.img.u32(at + 4 + 8 * i), s = this.img.u32(at + 8 + 8 * i);
      if (c > this.text.nConstants || s >= this.text.nConstants) return null;
      const cv = c ? this.text.stringConstant(c - 1) : undefined;
      const rv = this.text.stringConstant(s);
      if (cv === null || rv === null) return null;
      cooked.push(cv === undefined ? 'undefined' : JSON.stringify(cv));
      raw.push(JSON.stringify(rv));
    }
    return { cooked, raw };
  }
  /** Object rest uses a one-based index into a table of counted identifier lists. */
  copyExclusions(index) {
    const table = programTable(this.img, this.desc.programTables?.copyExclusionsIndex);
    if (!table || index < 1 || index >= table.n) return null;
    const word = (i) => this.img.u32(table.at + 4 * i);
    const first = word(0), start = word(index - 1), end = word(index);
    if (index >= first || start < first || end <= start || end > table.n || word(start) !== end - start - 1) return null;
    const keys = [];
    for (let i = start + 1; i < end; i++) {
      const key = this.keyOfIdentifier(word(i));
      if (key === null) return null;
      keys.push(key);
    }
    return keys;
  }
  /** a property key identifier -> a JS key expression: a string literal, or Symbol.<name> for a well-known
   *  symbol (PropertyKeyKind 3, index in bits 3..: the descriptor's wellKnownSymbols order); null if unknown */
  keyExpr(n) {
    const nm = this.ident(n);
    if (nm !== null) return JSON.stringify(nm);
    const ids = this.img.sections.Identifiers, wk = this.desc.wellKnownSymbols;
    if (!ids || !wk || !n) return null;
    const kb = this.img.data[this.img.off + ids[0] + n];
    return (kb & 7) === 3 && wk[kb >>> 3] ? `Symbol.${wk[kb >>> 3]}` : null;
  }
  /** the field names of a plain-object layout (kind 0) with at least one field, recorded for the prelude's
   *  $isShape; null for class instances and other kinds */
  plainLayoutKeys(shape) {
    this.duckShapes ||= new Map();
    if (this.duckShapes.has(shape)) return this.duckShapes.get(shape);
    const T = this.desc.programTables || {}, lays = programTable(this.img, T.layoutsIndex), img = this.img;
    let r = null;
    if (lays && shape > 0 && shape < lays.n && img.u32(lays.at + 4 * shape)) {
      const w0 = img.u32(img.off + img.sections.ProgramTables[0] + img.u32(lays.at + 4 * shape));
      const fs = this.layoutFields(shape);
      if ((w0 & 15) === 0 && fs && fs.size) r = [...fs.values()].map((f) => f.name);
    }
    this.duckShapes.set(shape, r);
    return r;
  }
  /** shape of an allocation number (ProgramTables.allocationRows: Number24 shape, Number24 form) */
  allocationShape(n) {
    const rows = programTable(this.img, (this.desc.programTables || {}).allocationRowsIndex);
    return rows && n < rows.n ? this.img.u32(rows.at + 6 * n) & 0xffffff : null;
  }
  /** the field at a byte offset: of the object's layout when its shape is known ('internal' = a word
   *  that is no named field), else the one every layout agrees on; null when unknown or ambiguous */
  fieldAt(off, shape) {
    if (Array.isArray(shape)) {   // one of several shapes (an inherited method's receiver): they must agree
      let r;
      for (const sh of shape) { const f = this.fieldAt(off, sh); if (r === undefined) r = f; else if (!same(r, f)) return null; }
      return r === undefined ? null : r;
    }
    if (shape !== undefined && shape !== null) { const fs = this.layoutFields(shape); return fs ? fs.get(off) || (off >= 0x18 && this.privateLayout(shape) ? null : 'internal') : null; }
    this.fieldByOff ||= new Map();
    if (!this.fieldByOff.has(off)) {
      const lays = programTable(this.img, (this.desc.programTables || {}).layoutsIndex);
      const agree = (only) => {
        let found;
        for (let sh = 0; lays && sh < lays.n; sh++) {
          if (only && !only(sh)) continue;
          const fs = this.layoutFields(sh), f = fs && fs.get(off);
          if (!f) continue;
          if (found === undefined) found = f; else if (found && (found.name !== f.name || found.rep !== f.rep)) found = null;
        }
        return found;
      };
      // else the one every class-instance layout agrees on (an unguarded load the compiler proved to be on
      // an instance: an inlined getter on a callback's argument)
      let found = agree(null);
      if (!found) { const T = this.desc.programTables || {}, img = this.img; found = agree((sh) => { const lo = img.u32(lays.at + 4 * sh); return lo && (img.u32(img.off + img.sections.ProgramTables[0] + lo) & 15) === T.instanceLayoutKind; }); }
      this.fieldByOff.set(off, found || null);
    }
    return this.fieldByOff.get(off);
  }
  /** field loads / stores on an object laid out by the image (regs[k] at disp + k*size): obj.name.
   *  Returns false when this is not such an access (the caller reports the fallback) */
  fieldAccess(isLoad, regs, ws, br, F, disp, size, setRt, st, usedLocal, writeback) {
    const base = F[br];
    if (writeback || !base || base.k !== 'rt' || (base.t !== 'v' && base.t !== '?') || base.coll) return false;
    const shape = base.shape, plan = [];
    for (let k = 0; k < regs.length; k++) {
      const off = disp + k * size;
      // the shape word itself (a class constructor adding fields moves its instance to the next layout): the
      // raised object's recorded shape follows, so later shape tests see the layout the code stored
      if (!isLoad && off === this.desc.jsvalue.shapeWordOffset && ws[k] && F[regs[k]] && F[regs[k]].k === 'c' && BigInt.asIntN(32, F[regs[k]].v) < 0n) {
        plan.push({ shapeTo: -Number(BigInt.asIntN(32, F[regs[k]].v)) }); continue;
      }
      // a private-field layout (privateLayout) the code laid out here: FieldData k at its slot is ($priv) index k
      // of the class token; field 0 holds the token itself, so storing it names the token for the rest
      const ps = this.privateLayout(shape) ? privateLayoutSlots(this, shape).get(off) : null;
      if (ps) {
        const r = regs[k], k2 = ps.k, dbl = [9, 10].includes(ps.rep);
        // an int64 slot (rep 8, a whole word): the integer itself
        if (ps && ps.rep === 8 && !ws[k] && !r.startsWith('d')) {
          if (isLoad) { plan.push({ priv: k2, r, t: 'i' }); continue; }
          // the slot's empty marker (0 is an integer, so an int64 slot of a new object is set to this word
          // before its constructor runs, which checks it): the field is not defined yet, nothing to raise
          const empty = BigInt((this.desc.programTables || {}).layoutReps?.int64Empty ?? '0x4002000000000000');
          if (F[r] && F[r].k === 'c' && BigInt.asUintN(64, F[r].v) === empty) { plan.push(null); continue; }
          const sf = F[r], e = r === 'zr' ? '0' : sf && sf.k === 'c' && BigInt.asIntN(64, sf.v) >= -(2n ** 53n) && BigInt.asIntN(64, sf.v) <= 2n ** 53n ? String(Number(BigInt.asIntN(64, sf.v))) : sf && sf.k === 'rt' && (sf.t === 'i' || sf.t === 'w') ? usedLocal(r) : null;
          if (e === null) return false;
          plan.push({ priv: k2, e }); continue;
        }
        // a 32-bit JSValue slot (rep 3) given a cell (pointer >> 3) or an immediate (null, false, true, undefined)
        if (ps && ps.rep === 3 && isLoad && ws[k] && !r.startsWith('d')) { plan.push({ priv: k2, r, t: 'v', c3: true }); continue; }
        if (ps && ps.rep === 3 && !isLoad && ws[k] && F[r] && F[r].k === 'rt' && F[r].cptr) { plan.push({ priv: k2, e: usedLocal(r) }); continue; }
        if (ps && ps.rep === 3 && !isLoad && ws[k] && F[r] && F[r].k === 'c' && [2n, 6n, 7n, 10n].includes(F[r].v & 0xffffffffn)) { plan.push({ priv: k2, e: this.constAs(F[r].v & 0xffffffffn, 'v', r) }); continue; }
        // a value word (rep 0/1) or a double (9/10: raw bits; the raised value is the number)
        if (!ps || (ws[k] && !(isLoad && ps.rep <= 1)) || (r.startsWith('d') && !dbl) || !(ps.rep <= 1 || dbl)) return false;
        // a value slot read as 32 bits (a boolean's tag test): the low word of true / false / null / undefined
        if (isLoad && ws[k]) { plan.push({ priv: k2, r, t: 'w', low: true }); continue; }
        if (isLoad) { plan.push({ priv: k2, r, t: dbl ? (r.startsWith('d') ? 'f' : 'fb') : 'v' }); continue; }
        const sf = F[r];
        const e = r === 'zr' ? (dbl ? '0' : null) : sf && sf.k === 'c' ? (dbl ? numText(f64bits(sf.v)) : this.constAs(sf.v, 'v', r)) : sf && sf.k === 'rt' && !(dbl && sf.t !== 'fb' && sf.t !== 'f') ? usedLocal(r) : null;
        if (e === null) return false;
        plan.push({ priv: k2, e }); continue;
      }
      const sf0 = off < 16 && typeof shape === 'number' ? this.layoutFields(shape) : null;
      if (off < 16 && !(sf0 && sf0.get(off)?.scope)) { if (isLoad || shape === undefined) return false; plan.push(null); continue; }   // header words of a new cell
      // a layout method's two words (methodSlot): the word is 0 when made, the scope slot gives the closure
      const ms = !isLoad && ws[k] ? this.methodSlot(shape, off) : null;
      if (ms && ms.at === 'word' && regs[k] === 'zr') { plan.push(null); continue; }
      if (ms?.at === 'scope' && (regs[k] === 'zr' || F[regs[k]]?.v === 0n)) {
        plan.push({ scopeSlot: off }); continue;
      }
      if (ms && F[regs[k]]?.k === 'rt' && F[regs[k]].cptr) {
        const value = usedLocal(regs[k]);
        if (ms.at === 'word') plan.push({ name: ms.name, e: value });
        else {
          plan.push({ scopeSlot: off, e: value, sf: F[regs[k]] });
          for (const method of ms.methods || [ms]) plan.push({
            name: method.name, e: `$closure(${this.closureId(method.closure)}, [${value}])`, ifMissing: !!ms.methods
          });
        }
        continue;
      }
      const f = this.fieldAt(off, shape);
      if (!f || (f === 'internal' && isLoad)) return false;
      // a cell with an empty layout filled by hand and then made a class (`stp x20, x21, [x0, #0x28]` before
      // NewClass, 2.1.339 f1838): its words from 0x28 are the class constructor's captures, read back as $c[3..]
      // by the class's static methods (a lazily made singleton's `static get instance()`); $newClass moves them
      if (f === 'internal' && !isLoad && !ws[k] && off >= 0x28 && off % 8 === 0 && typeof shape === 'number' && this.layoutFields(shape)?.size === 0 && !regs[k].startsWith('d')) {
        const r = regs[k], sf = F[r], e = r === 'zr' ? null : sf && sf.k === 'c' ? this.constAs(sf.v, 'v', r) : sf && sf.k === 'rt' ? usedLocal(r) : null;
        if (e !== null) { plan.push({ capw: (off - 16) >> 3, e }); continue; }
      }
      if (f === 'internal') { plan.push(null); continue; }                       // an engine word of the new cell: not JS-visible
      const r = regs[k], fp = r.startsWith('d');
      if (isLoad && f.rep === 18 && ws[k] && !fp && this.methodSlot(shape, off)?.at === 'word') {
        plan.push({ r, t: 'cv', name: f.name, off, deferredMethod: true }); continue;
      }
      // an integer slot that also holds undefined / null (rep 5, 32-bit: 0x80000002 / 0x80000003; rep 8, a whole
      // word: 0x4000 / 0x4001 << 48, 0x4002 << 48 being the not-defined marker): those words are the JS values
      // (`o.x = undefined` into a field the literal made with an integer; m21-singleton)
      if ((f.rep === 5 || f.rep === 8) && !isLoad && !fp && F[r] && F[r].k === 'c' && !r.startsWith('d') && !this.heap.off('int-sentinels')) {
        const v = ws[k] ? F[r].v & 0xffffffffn : BigInt.asUintN(64, F[r].v), base = f.rep === 5 && ws[k] ? 0x80000000n : f.rep === 8 && !ws[k] ? 0x4000n << 48n : null;
        const step = f.rep === 5 ? 1n : 1n << 48n, sv = base === null ? null : v === base + 2n * (f.rep === 5 ? 1n : 0n) ? 'undefined' : v === base + (f.rep === 5 ? 3n : step) ? 'null' : null;
        if (sv) { plan.push({ r, t: 'v', name: f.name, e: sv }); continue; }
      }
      // a 32-bit JSValue slot (SlotData representation 3, 2.1.339: `meter`, `atStart` set to undefined by a
      // 32-bit store): a stored immediate (null 2, false 6, true 7, undefined 10) is that JS value
      if (f.rep === 3 && !isLoad && ws[k] && !fp && F[r] && F[r].k === 'c' && [2n, 6n, 7n, 10n].includes(F[r].v & 0xffffffffn)) {
        plan.push({ r, t: 'v', name: f.name, e: this.constAs(F[r].v & 0xffffffffn, 'v', r) }); continue;
      }
      // the same slot given a cell: its pointer >> 3 (`lsr x, x, #3; stur w`, 2.1.339 f75: a Map, Set, array).
      // A load could be either form, so only stores are raised
      if (f.rep === 3 && !isLoad && ws[k] && !fp && F[r] && F[r].k === 'rt' && F[r].cptr) { plan.push({ r, t: 'cv', name: f.name, e: usedLocal(r), off, sf: F[r] }); continue; }
      // a load of the 32-bit slot (rep 3): the raised field holds the JS value either form decodes to; the
      // fact keeps both readings (c3): a compressed cell (add x25, w, uxtw #3) or an immediate (cmp w, #imm)
      if (f.rep === 3 && isLoad && ws[k] && !fp) { plan.push({ r, t: 'cv', c3: true, name: f.name, off }); continue; }
      const t = f.rep === 2 ? (fp || !ws[k] || (!isLoad && !(F[r] && F[r].cptr)) ? null : 'cv') : [0, 1].includes(f.rep) ? (fp ? null : 'v') : [9, 10].includes(f.rep) ? (fp ? 'f' : 'fb') : [4, 5, 6, 7, 8, 12, 13, 14, 15, 16, 17].includes(f.rep) ? (fp ? null : ws[k] ? 'w' : 'i') : null;
      if (!t || (t === 'v' && ws[k])) return false;
      let e = null;
      if (!isLoad) {
        const sf = F[r];
        if (r === 'zr') e = t === 'v' ? null : '0';
        else if (sf && sf.k === 'c') e = t === 'v' ? this.constAs(sf.v, 'v', r) : fp || t === 'fb' ? numText(f64bits(sf.v)) : String(Number(BigInt.asIntN(ws[k] ? 32 : 64, sf.v)));
        else if (sf && sf.k === 'rt') e = usedLocal(r);
        if (e === null) return false;
      }
      // a load of such a slot: undefined / null read back as their words, for the code's own tests
      const sent = isLoad && !this.heap.off('int-sentinels') && ((f.rep === 5 && ws[k] && t === 'w') || (f.rep === 8 && !ws[k] && t === 'i')) ? f.rep : undefined;
      const optionalDouble = isLoad && f.rep === 10 && !!this.desc.programTables?.layoutReps?.doubleEmpty;
      plan.push({ r, t, name: f.name, e, gs: !isLoad && F[r] && F[r].gs, off, sf: !isLoad ? F[r] : undefined, sent, optionalDouble });
    }
    const obj = usedLocal(br);
    for (const p of plan) {
      if (!p) continue;
      if (p.priv !== undefined) {
        if (p.e === undefined) { setRt(p.r, p.t, p.low ? `$vlow($privAt(${obj}, ${p.priv}))` : `$privAt(${obj}, ${p.priv})`); if (p.c3) Object.assign(F[p.r], { cptr: true, c3: true }); } else st(`$privAt(${obj}, ${p.priv}, ${p.e});`);
        continue;
      }
      if (p.shapeTo !== undefined) { if (base.shape !== p.shapeTo) st(`$shapes.set(${obj}, ${p.shapeTo});`); F[br] = { ...F[br], shape: p.shapeTo }; continue; }
      if (p.capw !== undefined) { st(`$capw(${obj}, ${p.capw}, ${p.e});`); continue; }
      if (p.scopeSlot !== undefined) {
        this.methodScopeStores = true;
        if (p.sf) this.noteField(shape + ':' + p.scopeSlot, p.sf);
        st(`$setMethodScope(${obj}, ${p.scopeSlot}, ${p.e ?? 'undefined'});`);
        continue;
      }
      const acc = /^[A-Za-z_$][\w$]*$/.test(p.name) ? `${obj}.${p.name}` : `${obj}[${JSON.stringify(p.name)}]`;
      // what every raised store into this field of this layout stored (a lazily made object kept in a field)
      if (typeof shape === 'number' && p.off !== undefined) {
        if (isLoad && (p.t === 'cv' || p.t === 'v')) {
          const ff = this.dep('F' + shape + ':' + p.off, this.fieldFacts?.get(shape + ':' + p.off));
          if (ff) { p.shape = ff.shape; p.coll = ff.coll; }
        }
        else if (!isLoad) this.noteField(shape + ':' + p.off, p.sf);
      }
      if (isLoad) {
        if (p.t === 'cv') { setRt(p.r, 'v', acc); F[p.r].cptr = true; if (p.c3) F[p.r].c3 = true; if (p.deferredMethod) F[p.r].deferredMethod = true; }
        else setRt(p.r, p.t, p.sent ? `$isent${p.sent}(${acc})` : acc);
        if (p.shape !== undefined) F[p.r].shape = p.shape;
        if (p.coll) F[p.r].coll = true;
        if (p.optionalDouble) F[p.r].optionalDouble = true;
      }
      else if (p.ifMissing) st(`if (!Object.prototype.hasOwnProperty.call(${obj}, ${JSON.stringify(p.name)})) ${acc} = ${p.e};`);
      else if (p.gs) st(`Object.defineProperty(${obj}, ${JSON.stringify(p.name)}, { ...${p.e}, enumerable: true, configurable: true });`);
      else st(`${acc} = ${p.e};`);
    }
    return true;
  }
  /** a one-byte boolean field (SlotData representation 13: the low byte of the JSValue, false 6 / true 7, also
   *  undefined 10 / null 2 before it is set):
   *  the byte read zero-extended is the JS boolean itself; a store takes the boolean's low byte */
  boolField(isLoad, r, br, F, off, setRt, st, usedLocal) {
    const base = F[br];
    if (!base || base.k !== 'rt' || (base.t !== 'v' && base.t !== '?') || base.coll || off < 16) return false;
    let f = this.fieldAt(off, base.shape), acc;
    // an object of a layout not known here: the boolean byte field some layouts have at that offset, named at
    // run time by the object's own shape (as $heapGet for value words; 2.1.339 f136, a run-once holder's flag)
    if ((!f || f === 'internal') && base.shape === undefined && this.heap.boolFieldsAt(off)) acc = this.heap.boolRef(usedLocal(br), off);
    else {
      if (!f || f === 'internal' || f.rep !== (this.desc.programTables || {}).layoutReps?.boolByte) return false;
      acc = /^[A-Za-z_$][\w$]*$/.test(f.name) ? `${usedLocal(br)}.${f.name}` : `${usedLocal(br)}[${JSON.stringify(f.name)}]`;
    }
    if (isLoad) { setRt(r, 'v', acc); F[r].boolByte = true; return true; }
    const sf = F[r];
    let e = null;
    if (sf && sf.k === 'c' && (sf.v & 0xffn) === 6n) e = 'false';
    else if (sf && sf.k === 'c' && (sf.v & 0xffn) === 7n) e = 'true';
    else if (sf && sf.k === 'c' && (sf.v & 0xffn) === 10n) e = 'undefined';   // a boolean field not set yet (2.1.339)
    else if (sf && sf.k === 'c' && (sf.v & 0xffn) === 2n) e = 'null';
    else if (sf && sf.k === 'rt' && sf.t === 'v') e = usedLocal(r);
    if (e === null) return false;
    st(`${acc} = ${e};`);
    return true;
  }
  /** a data word of ProgramTables.data (aot/runtime/AOTOperationData.h DataWord) -> JS source, or null */
  dataWord(w, depth = 0) {
    const NCM = BigInt(this.desc.jsvalue.numberTag) | 2n;
    if (w === 0n || (w & NCM) !== 0n) return jsConst(w, this.desc);              // Immediate (0 = hole)
    const tag = Number(w & 7n), operand = Number(w >> 3n) - 1;
    // constantOfDataWord (profile build) dispatches on tag & 5: 0 a string constant, 1 a BigInt constant
    // (bit 1 is not looked at there), 4 a node (buildNode)
    if ((tag & 5) === 0) { const t = this.text ? this.text.stringConstant(operand) : null; return t === null ? null : JSON.stringify(t); }
    if ((tag & 5) === 1) return this.bigIntConst(operand);
    if (tag === 4 && depth < 16) return this.dataNode(operand, depth + 1);
    return null;
  }
  /** a node of ProgramTables.data -> JS source, or null. Header word (DataTableWriter::appendNode): count in the
   *  low word, kind | arg << 3 in the high word. Kind 0 = an array (arg = its indexing type; a second header
   *  word, then the element words). Kind 4 = an object made from an allocation (arg = allocation number ->
   *  shape -> layout): the words are the cell's body from byte 16, each field at its slot offset in its
   *  representation, JSValue slots holding data words (buildNode, profile build) */
  dataNode(node, depth = 0) {
    const d = programTable(this.img, this.desc.programTables && this.desc.programTables.dataIndex);
    if (!d || node < 1 || node >= d.n) return null;
    const hdr = this.img.dv.getBigUint64(d.at + 8 * node, true), hi = Number(hdr >> 32n), kind = hi & 7, count = Number(hdr & 0xffffffffn);
    if (kind === 0) { const els = this.dataArray(node, depth); return els && `[${els.join(', ')}]`; }
    const word = (k) => this.img.dv.getBigUint64(d.at + 8 * k, true);
    // kinds 1 and 2 (buildObject): an object made with allocation `arg`; `count` value words, then one u16 per
    // value (four to a word) naming its field by index in the layout's FieldData list. Kind 2 adds a last word,
    // a node word of a kind-3 node: properties the layout does not hold, laid out as kind 5
    if (kind === 1 || kind === 2) {
      const nIdx = Math.ceil(count / 4), len = count + nIdx + (kind === 2 ? 1 : 0);
      if (node + 1 + len > d.n) return null;
      const shape = this.allocationShape(hi >>> 3), fd = shape === null ? null : this.layoutFieldList(shape);
      if (!fd) return null;
      const props = [];
      for (let k = 0; k < count; k++) {
        const fi = this.img.dv.getUint16(d.at + 8 * (node + 1 + count) + 2 * k, true), q = fd[fi];
        if (!q || q.scope) return null;
        const e = this.dataWord(word(node + 1 + k), depth);
        if (e === null || e === undefined) return null;
        props.push(`${JSON.stringify(q.name)}: ${e}`);
      }
      if (kind === 2) {
        const w = word(node + 1 + count + nIdx);
        if ((w & 7n) !== 4n) return null;
        const extra = this.ordinaryProps(Number(w >> 3n) - 1, 3, depth + 1);
        if (extra === null) return null;
        props.push(...extra);
      }
      return kind === 1 ? this.shapedLiteral(shape, props) : `{ ${props.join(', ')} }`;
    }
    // kind 5 (buildOrdinaryObject): a plain object; `count` value words, then one u32 identifier per value
    if (kind === 5) { const p = this.ordinaryProps(node, 5, depth); return p && `{ ${p.join(', ')} }`; }
    if (kind !== 4 || node + 1 + count > d.n) return null;
    const shape = this.allocationShape(hi >>> 3), fields = shape === null ? null : this.layoutFields(shape);
    if (!fields || [...fields.values()].some((q) => q.scope)) return null;
    const body = d.at + 8 * (node + 1), end = 8 * count, props = [];
    // in slot order: the properties' creation order (the FieldData list is sorted by name)
    for (const [off, q] of [...fields].sort((a, b) => a[0] - b[0])) {
      const at = off - 16, rep = q.rep;
      if (at < 0) return null;
      let e = null;
      if (rep === 4 && at + 4 <= end) e = String(this.img.dv.getInt32(body + at, true));
      // the empty word (0) in a value slot: an optional property of the layout this object does not have
      else if ((rep === 0 || rep === 1) && at + 8 <= end && this.img.dv.getBigUint64(body + at, true) === 0n) continue;
      else if ((rep === 0 || rep === 1) && at + 8 <= end) e = this.dataWord(this.img.dv.getBigUint64(body + at, true), depth);
      else if (rep === 8 && at + 8 <= end) e = String(Number(this.img.dv.getBigInt64(body + at, true)));
      else if ((rep === 9 || rep === 10) && at + 8 <= end) e = numText(f64bits(this.img.dv.getBigUint64(body + at, true)));
      else if (rep === (this.desc.programTables.layoutReps || {}).boolByte && at + 1 <= end) e = String((this.img.data[body + at] & 1) === 1);
      else if ((rep === 2 || rep === 3) && at + 4 <= end) e = this.compressedDataWord(this.img.u32(body + at), depth);
      if (e === null || e === undefined) return null;
      props.push(`${JSON.stringify(q.name)}: ${e}`);
    }
    return this.shapedLiteral(shape, props);
  }
  /** an object literal of layout `shape` that carries it, as $alloc does (the code tests the shape word:
   *  a range of shapes for an element of a constant array); a kind-2 object grew past its layout, so not that */
  shapedLiteral(shape, props) {
    return `Object.assign($alloc(${shape}${this.privateLayout(shape) ? ', 1' : ''}), { ${props.join(', ')} })`;
  }
  /** a 32-bit field (rep 2/3) of a kind-4 node (buildNode's second fixup list): below 0x200000 the word is
   *  itself (an immediate: null 2, false 6, true 7, undefined 10); otherwise w - 0x200000 = index << 2 | tag,
   *  tag 1 a string constant, 2 a BigInt constant, 3 a data node (0 is not emitted) */
  compressedDataWord(w, depth = 0) {
    if (w < 0x200000) return [2, 6, 7, 10].includes(w) ? jsConst(BigInt(w), this.desc) : null;
    const v = w - 0x200000, tag = v & 3, n = v >>> 2;
    if (tag === 1) { const t = this.text ? this.text.stringConstant(n) : null; return t === null ? null : JSON.stringify(t); }
    if (tag === 2) return this.bigIntConst(n);
    if (tag === 3 && depth < 16) return this.dataNode(n, depth + 1);
    return null;
  }
  /** the properties of a kind-3 / kind-5 node: `count` value words, then `count` u32 identifiers (two to a
   *  word) -> ["key: value", ...], or null */
  ordinaryProps(node, kind, depth = 0) {
    const d = programTable(this.img, this.desc.programTables && this.desc.programTables.dataIndex);
    if (!d || node < 1 || node >= d.n || depth > 16) return null;
    const hdr = this.img.dv.getBigUint64(d.at + 8 * node, true), count = Number(hdr & 0xffffffffn);
    if ((Number(hdr >> 32n) & 7) !== kind || node + 1 + count + Math.ceil(count / 2) > d.n) return null;
    const props = [];
    for (let k = 0; k < count; k++) {
      const name = this.ident(this.img.u32(d.at + 8 * (node + 1 + count) + 4 * k));
      const e = this.dataWord(this.img.dv.getBigUint64(d.at + 8 * (node + 1 + k), true), depth);
      if (name === null || e === null || e === undefined) return null;
      props.push(`${JSON.stringify(name)}: ${e}`);
    }
    return props;
  }
  /** a layout's FieldData list in order (data nodes of kinds 1/2 name fields by index) -> [{name, rep}] */
  layoutFieldList(shape) {
    const T = this.desc.programTables || {}, lays = programTable(this.img, T.layoutsIndex), img = this.img;
    if (!lays || shape >= lays.n || !img.u32(lays.at + 4 * shape)) return null;
    const L = img.off + img.sections.ProgramTables[0] + img.u32(lays.at + 4 * shape);
    if (T.scopeLayout && (img.u32(L) & 15) === T.scopeLayout.kind) return null;
    const nf = img.dv.getUint16(L + 16, true), out = [];
    for (let k = 0; k < nf; k++) { const Fd = L + T.layoutDataSize + 12 * k, slot = img.u32(Fd + 8); out.push({ name: this.ident(img.u32(Fd) & 0xffffff), rep: slot >>> 24 }); }
    return out.some((q) => q.name === null) ? null : out;
  }
  /** an Array node of ProgramTables.data: u32 count, a second header word, then the element words */
  dataArray(first, depth = 0) {
    const d = programTable(this.img, this.desc.programTables && this.desc.programTables.dataIndex);
    if (!d || first < 1 || first >= d.n) return null;
    const word = (k) => this.img.dv.getBigUint64(d.at + 8 * k, true);
    const count = Number(word(first) & 0xffffffffn);
    if (first + 2 + count > d.n) return null;
    const out = [];
    for (let k = 0; k < count; k++) { const e = this.dataWord(word(first + 2 + k), depth); if (e === null) return null; out.push(e); }
    return out;
  }
  /** a static slot the loader fills with constant data: the requests word holding its offset from the
   *  statics base (programTables.staticDataBase) follows the data node it is built from */
  staticData(off) {
    const pt = this.desc.programTables, r = programTable(this.img, pt && pt.requestsIndex);
    // the base: the descriptor's (canary), else the one fitted to the builtin import statics (v5: 2.1.339's
    // GC-settings list `x26 - 0x246000 + 0x50` is request (node 0x6d, 0x76050) with base 0x2bc000)
    let sb = pt && pt.staticDataBase;
    if (typeof sb !== 'number' && pt && pt.builtinImports) { this.builtinImports(); if (typeof this.img.fittedStaticBase === 'number') sb = -this.img.fittedStaticBase; }
    if (!r || typeof sb !== 'number') return null;
    const want = off - sb;
    if (want < 0) return null;
    for (let k = 1; k < r.n; k++) if (this.img.u32(r.at + 4 * k) === want) { const a = this.dataArray(this.img.u32(r.at + 4 * k - 4)); if (a) return a; }
    return null;
  }
  /** NewSetFromData / NewMapFromData request (a byte offset into ProgramTables.requests) -> element list */
  collectionData(request) {
    const r = programTable(this.img, this.desc.programTables && this.desc.programTables.requestsIndex);
    if (!r || request % 4 || request / 4 + 2 > r.n) return null;
    const tableInImage = this.img.u32(r.at + request), elements = this.img.u32(r.at + request + 4);
    if (tableInImage) return this.tableInImage(tableInImage);
    return this.dataArray(elements);
  }
  /** a string-keyed Set / Map literal the compiler stored as a hash table (runtime/AOTTableInImage.h), at a byte
   *  offset from the ProgramTables start: header {u64, u32 count @8, alive @12, capacity @16, u8 indexBits @20,
   *  keysShift @21, hasValues @22}, then a 2 << keysShift byte index, u32 strings[capacity] (StringID),
   *  u32 stringConstants[capacity], u64 values[capacity] (data leaves); entries 0..count-1 in insertion order.
   *  Same layout in v5 and the canary (m4-symbolsets) -> element list (Map: [key, value] pairs) */
  tableInImage(off) {
    const [a0, size] = this.img.sections.ProgramTables, a = this.img.off + a0 + off;
    if (off % 8 || off + 24 > size || !this.text) return null;
    const count = this.img.u32(a + 8), cap = this.img.u32(a + 16), ks = this.img.data[a + 21], hv = this.img.data[a + 22];
    if (count > cap || ks > 24) return null;
    const strs = a + 24 + (2 << ks), vals = strs + 8 * cap, out = [];
    if (vals + (hv ? 8 * cap : 0) - this.img.off - a0 > size) return null;
    for (let e = 0; e < count; e++) {
      const k = this.text.string(this.img.u32(strs + 4 * e));
      if (k === null) return null;
      if (!hv) { out.push(JSON.stringify(k)); continue; }
      const v = this.dataWord(this.img.dv.getBigUint64(vals + 8 * e, true));
      if (v === null) return null;
      out.push(`[${JSON.stringify(k)}, ${v}]`);
    }
    return out;
  }
  prop(obj, name) { return /^[A-Za-z_$][\w$]*$/.test(name) ? `${obj}.${name}` : `${obj}[${JSON.stringify(name)}]`; }
  /** a closure number (x9 at NewSlimClosure: 1-based among the closures the unit makes, in id order) -> the
   *  map id of its GenericCallEntry, the key of $CL. Checked on 03/06/s2/p3: every x9 = 1 is the unit's first
   *  generic entry. A number with no such entry keeps its value (the old id reading). */
  /** the closure number an empty closure-table slot's path makes: `mov x1, #n; [movk x1, #n >> 16, lsl 16;]
   *  bl ClosureOfTable` within 8 instructions of the cbz target, else null */
  closureOfTableAt(a) {
    let x1 = null;
    for (let k = 0; k < 8; k++, a += 4) {
      const x = decode(this.img.word(a), a), o = x.ops || [];
      if (x.mnemonic === 'mov' && o[0] && o[0].r === 'x1' && o[1] && o[1].t === 'imm') x1 = Number(o[1].v);
      else if (x.mnemonic === 'movk' && o[0] && o[0].r === 'x1' && x1 !== null && o[1] && o[1].t === 'imm') {
        const shift = immShift(o[1]), mask = 0xffffn << BigInt(shift);
        x1 = Number((BigInt(x1) & ~mask) | (BigInt(o[1].v) << BigInt(shift)));
      }
      else if (x.mnemonic === 'bl') return x1 !== null && /^ClosureOfTable$/.test(this.stubName(x.sem.br.target) || '') ? x1 : null;
    }
    return null;
  }
  /** registers a slim-closure stub body stores as captures (words 2.. of the new cell, in order) */
  slimCaptures(t) {
    this._slimCaps ||= new Map();
    if (this._slimCaps.has(t)) return this._slimCaps.get(t);
    const at = [];
    for (let a = t, n = 0; n < 24 && a + 4 <= this.img.codeSize; n++, a += 4) {
      const i = decode(this.img.word(a), a), m = i.mnemonic, o = i.ops;
      if (m === 'ret') break;
      const mem = o.find((q) => q && q.t === 'mem');
      if (!mem || rk(mem.base) !== 'x0' || mem.index) continue;
      const w = Number(mem.disp || 0);
      // a zero word after the captures (`stur xzr, [x0, #0x18]`, v5 NewSlimClosureInFrame) is no capture
      if ((m === 'stur' || m === 'str') && rk(o[0]) === 'zr') continue;
      if (m === 'stp' && w >= 16) { at[(w - 16) / 8] = rk(o[0]); at[(w - 16) / 8 + 1] = rk(o[1]); }
      else if ((m === 'stur' || m === 'str') && w >= 16 && !isW(o[0])) at[(w - 16) / 8] = rk(o[0]);
    }
    const out = at.length && !at.includes(undefined) ? at : [];
    this._slimCaps.set(t, out);
    return out;
  }

  // the capShapes key of capture k of the closure whose entry is f: unit:id:k from a record, e<entry>:k in an
  // image with no records (v5: the closure number's ClosureWords entry; 2.1.339 f22, a lazily made module holder)
  capKeyOf(f, k) { const me = this.rec(f); return me ? `${me.unit}:${me.id}:${k}` : this.noRecords && this.cwEntries.has(f) ? `e${f}:${k}` : null; }
  /** a captured scope cell's shape, for the closure's own loads of it (null once two sites disagree) */
  noteCapShapes(cid, facts) {
    const me = this.rec(this.curFn), ce = this.noRecords ? this.closureEntry.get(cid) : undefined;
    if (!me && ce === undefined) return;
    facts.forEach((cf, k) => {
      const sh = cf && cf.k === 'rt' && typeof cf.shape === 'number' && this.layoutFields(cf.shape) && [...this.layoutFields(cf.shape).values()].some((q) => q.scope) ? cf.shape : null, ck = me ? `${me.unit}:${cid}:${k}` : `e${ce}:${k}`;
      if (sh !== null && !this.capShapes.has(ck)) this.capShapes.set(ck, sh); else if (this.capShapes.get(ck) !== sh) this.capShapes.set(ck, null);
    });
  }
  /** the statics offset of the string-constant cache: `add x17, x26, #hi, lsl #12` at a CreateConstant.String(xN)
   *  entry (canary 0x60000, 2.1.339 0x6c000), or null */
  // a bare CallInternalFunction entry's form: v5 names some of the per-arity entries without their .Call.nN /
  // .Construct.nN suffix; they sit in order, so a bare entry is the next arity after the named one before it
  // (2.1.339: Call.n0, two bare = Call.n1 / Call.n2, then Construct.n0..)
  superBaseThunk(t) {
    if (t === undefined || t === null) return null;
    const C = this._sbt || (this._sbt = new Map()); if (C.has(t)) return C.get(t);
    let r = null;
    const i0 = decode(this.img.word(t), t), i1 = decode(this.img.word(t + 4), t + 4), i2 = decode(this.img.word(t + 8), t + 8);
    if (i0.mnemonic === 'mov' && rk(i0.ops[0]) === 'x1' && i0.ops[1].t === 'reg' && i1.mnemonic === 'mov' && rk(i1.ops[0]) === 'x2' && i1.ops[1].t === 'imm' && Number(i1.ops[1].v) === 0 && i2.mnemonic === 'b' && i2.sem && i2.sem.br) {
      const b = i2.sem.br.target; let mv = false, ld = false;
      for (let n = 0; n < 16; n++) { const i = decode(this.img.word(b + 4 * n), b + 4 * n), o = i.ops || [];
        if (i.mnemonic === 'mov' && rk(o[0]) === 'x10' && rk(o[1]) === 'x1') mv = true;
        if (/^ldu?r$/.test(i.mnemonic) && rk(o[0]) === 'x10' && o[1] && o[1].t === 'mem' && rk(o[1].base) === 'x10' && o[1].disp === 0x38) ld = true;
        if (i.mnemonic === 'ret') { if (mv && ld) r = rk(i0.ops[1]); break; } }
    }
    C.set(t, r); return r;
  }
  internalCallForm(t) {
    if (!this._icf) { this._icf = new Map(); if (this.map) {
      const ents = [...this.map.targets].filter(([, g]) => /^CallInternalFunction(\.|$)/.test(g.name)).sort((x, y) => x[0] - y[0]);
      let kind = null, n = -1;
      for (const [a, g] of ents) { const m = /^CallInternalFunction\.(Call|Construct)\.n(\d+)$/.exec(g.name);
        if (m) { kind = m[1]; n = +m[2]; } else if (g.name === 'CallInternalFunction' && kind) { n++; this._icf.set(a, { kind, n }); } } } }
    return this._icf.get(t) || null;
  }
  strCacheBase() {
    if (this._scb !== undefined) return this._scb;
    this._scb = null;
    if (this.map) for (const [a, t] of this.map.targets) if (/^CreateConstant\.String\(x\d+\)$/.test(t.name)) {
      const i = decode(this.img.word(a), a), o = i.ops || [];
      if (i.mnemonic === 'add' && rk(o[0]) === 'x17' && rk(o[1]) === 'x26' && o[2] && o[2].t === 'imm') { this._scb = Number(o[2].v) * 2 ** Number(o[2].shift || 0); break; }
    }
    return this._scb;
  }
  /** an InByValCached body that never loads a structure's prototype (`ldur x11, [x11, #0x38]` in the In form,
   *  within its first 70 words): the own-property test. A thunk (`mov x0, x19; b BODY`) is followed first */
  // a PutByValAtKnownIndex body's index: its slow path ends `mov w1, #K; b PutByValAtConstantIndex` (the
  // fast path stores x2 at butterfly + 8K); v5 names some of them without the .nK suffix (2.1.339 f1892)
  knownIndexOf(t) {
    if (t === undefined || t === null) return null;
    const C = this._kio || (this._kio = new Map()); if (C.has(t)) return C.get(t);
    let k = null;
    for (let n = 0; n < 80; n++) { const i = decode(this.img.word(t + 4 * n), t + 4 * n), o = i.ops || [];
      if (i.mnemonic === 'udf') break;
      if (i.mnemonic === 'mov' && o[0] && rk(o[0]) === 'x1' && o[1] && o[1].t === 'imm') {
        const j = decode(this.img.word(t + 4 * n + 4), t + 4 * n + 4);
        if (j.mnemonic === 'b' && j.sem && j.sem.br) { k = Number(o[1].v); break; } } }
    C.set(t, k); return k;
  }
  inByValOwn(t) {
    if (t === undefined || t === null) return false;
    const C = this._ibvo || (this._ibvo = new Map()); if (C.has(t)) return C.get(t);
    let a = t;
    for (let n = 0; n < 4; n++) { const i = decode(this.img.word(a + 4 * n), a + 4 * n); if (i.mnemonic === 'b' && i.sem && i.sem.br) { a = i.sem.br.target; break; } if (i.mnemonic !== 'mov') break; }
    let own = true;
    for (let n = 0; n < 70; n++) { const i = decode(this.img.word(a + 4 * n), a + 4 * n), o = i.ops || [];
      if (/^ldu?r$/.test(i.mnemonic) && o[1] && o[1].t === 'mem' && !isW(o[0]) && rk(o[0]) === rk(o[1].base) && o[1].disp === 0x38) { own = false; break; } }
    C.set(t, own); return own;
  }
  closureId(n) {
    const me = this.rec(this.curFn), unit = me ? me.unit : null;
    if (unit === null || !this.map) return n;
    // ClosureWords entry n: its entry's code offset / 4 (a ParameterGuard, an AllocatingConstructEntry or a Body
    // each get their own number: m17-forin, Base = 1 and 2), the image-wide numbering both NewSlimClosure's x9
    // and ClosureOfTable's x1 use
    const cw = this.img.sections.ClosureWords;
    if (ENV.RAISE_CLOSURE_WORDS !== '0' && cw && n > 0 && 8 * n + 8 <= cw[1]) {
      const o = this.img.u32(this.img.off + cw[0] + 8 * n) * 4, g = this.startSet.has(o) ? this.startSet.get(o) : this.img.functionAt(o), r = g >= 0 ? this.rec(g) : null;
      if (r && r.unit === unit && this.closureTable(unit).includes(r.id)) return r.id;
    }
    const t = this.closureTable(unit);
    return t[n - 1] !== undefined ? t[n - 1] : n;
  }

  /** the unit's function table (NewSlimClosure x9 / the closure table at instance field closureTable, both
   *  1-based): the ids that need a function object, in id order: every id with a GenericCallEntry, and every
   *  id (not the unit's top level, 0) whose code is never the target of a direct call (a closure whose body
   *  doubles as its generic entry). Checked on 03/06/p1/p2/p3/s2. */
  closureTable(unit) {
    this.closureTables = this.closureTables || new Map();
    if (this.closureTables.has(unit)) return this.closureTables.get(unit);
    const fns = this.map.functions.filter((r) => r && r.unit === unit && !this.hostFns.has(r.index));
    const direct = new Set();
    for (const r of fns) for (let a = r.off; a < r.off + r.size; a += 4) {
      const i = decode(this.img.word(a), a);
      if (i.mnemonic === 'bl' && i.sem && i.sem.br && this.startSet.has(i.sem.br.target)) direct.add(this.startSet.get(i.sem.br.target));
    }
    const ids = new Map();
    for (const r of fns) { if (!ids.has(r.id)) ids.set(r.id, []); ids.get(r.id).push(r); }
    // class members (ClassData MethodData FunctionIDs) always get a function object, even when the class's own
    // code also calls them directly (p9: runAll, id 6)
    const members = this.methodShapes();
    const t = [...ids].filter(([id, rs]) => rs.some((r) => r.kind === 'GenericCallEntry') || members.has(`${unit}:${id}`) || (id !== 0 && rs.every((r) => !direct.has(r.index)))).map(([id]) => id).sort((a, b) => a - b);
    this.closureTables.set(unit, t);
    if (ENV.RAISE_DEBUG) console.error('  closureTable', unit, JSON.stringify(t));
    // a closure with no generic entry is entered at its body
    // (or at its ParameterGuard when that starts `mov x0, x8`: the guard moves this into x0 and tests it before it
    // falls into the Body; canary m17-protoof: a method of a plain object literal. A guard of the arguments starts
    // with a jump to its SlowBody instead, its entry further in: p9-taskrunner's `(t) => !t.ok`)
    // (a closure's guard loads its captures first: `ldur x1, [x10, #0x10]; mov x0, x8`, canary m21-classmethods)
    const thisGuard = (r) => { if (r.kind !== 'ParameterGuard') return false;
      for (let a = this.starts[r.index], n = 0; n < 5; n++, a += 4) { const i = decode(this.img.word(a), a);
        if (i.mnemonic === 'mov' && rk(i.ops[0]) === 'x0' && i.ops[1].t === 'reg' && rk(i.ops[1]) === 'x8') return true;
        if (!(/^ldu?r$/.test(i.mnemonic) && i.ops[1].t === 'mem' && rk(i.ops[1].base) === 'x10' && rk(i.ops[0]) !== 'x0')) return false; }
      return false; };
    for (const id of t) if (!this.closureEntry.has(id)) { const b = ids.get(id).find(thisGuard) || ids.get(id).find((r) => r.role === 0); if (b) this.closureEntry.set(id, b.index); }
    return t;
  }

  /** the property name of an access site: x9 = sites.base + sites.stride * i, NamesOfSites[i] = identifier (aotimage siteIdentifier) */
  /** a global binding: its number from the entry's code (`mov w9, #n` before the branch into the
   *  stub) or a constant register fact, then its name from ProgramTables.globalBindings */
  globalBinding(target, fact) {
    let n = null;   // the entry's own number first: x9 may still hold an earlier stub's immediate
    if (target === null || target === undefined) n = fact && fact.k === 'c' ? Number(fact.v) : null;
    else {
      for (let a = target, k = 0; k < 8 && a + 4 <= this.img.codeSize; k++, a += 4) {
        const i = decode(this.img.word(a), a);
        if ((i.mnemonic === 'mov' || i.mnemonic === 'movz') && i.ops[0].r === 'w9' && i.ops[1].t === 'imm') { n = Number(i.ops[1].v); break; }
        if (i.mnemonic === 'b' || i.mnemonic === 'bl') break;
      }
    }
    const T = programTable(this.img, this.desc.programTables && this.desc.programTables.globalBindingsIndex);
    if (n === null || !T || n >= T.n) return null;
    const w = this.img.u32(T.at + 4 * n), name = this.ident(w & 0x0fffffff);
    // bit 31: a bare name read, which throws when the global is missing; clear on a read through globalThis
    // (`globalThis.x ?? (globalThis.x = ...)`, flags 0), which gives undefined (m19-globalprop)
    return name === null ? null : { name, forTypeOf: !!(w & (1 << 29)), throws: !!(w & (1 << 31)) };
  }

  siteName(x9) {
    const S = siteTable(this);
    if (!S || x9 === null || x9 === undefined) return null;
    const i = (Number(x9) - S.base) / S.stride;
    if (!Number.isInteger(i) || i < 0) return null;
    const n = this.img.siteIdentifier(i);   // wide names (past 0xFFFE) escaped over three site numbers
    return n === null ? null : this.ident(n);
  }

  /** a site's name as a key expression (a symbol identifier included), or null */
  siteKey(x9) {
    const S = siteTable(this);
    if (!S || x9 === null || x9 === undefined) return null;
    const i = (Number(x9) - S.base) / S.stride;
    if (!Number.isInteger(i) || i < 0) return null;
    const n = this.img.siteIdentifier(i);
    return n === null ? null : this.keyOfIdentifier(n);
  }

  ident(n) {
    if (this.idCheck && n !== null) return this.idCheck.isTextIdentifier(n) ? '$id' + n : null;
    const s = this.text && n !== null ? this.text.identifier(n) : null; return s === null ? null : s;
  }

  /** facts after a per-site argument thunk (only movs, then a jump to the shared body), else F itself */
  thunkFacts(t, F) {
    if (t === undefined) return F;
    const T = { ...F };
    let lead = true;   // the leading x-register moves: thunkMoves already applied them at the call site
    for (let a = t, n = 0; n < 8; n++, a += 4) {
      if (n > 0 && this.map && this.map.target(a)) return T;        // fell into a named shared entry
      const i = decode(this.img.word(a), a), m = i.mnemonic, d = rk(i.ops[0]);
      if (m === 'b') return T;
      if (lead && m === 'mov' && i.ops[0].t === 'reg' && i.ops[1].t === 'reg' && !isW(i.ops[0]) && !isW(i.ops[1]) && rk(i.ops[1]) !== 'sp') continue;
      lead = false;
      if ((m === 'mov' || m === 'movz') && i.ops[1].t === 'imm') { T[d] = { k: 'c', v: (BigInt(i.ops[1].v) << BigInt(immShift(i.ops[1]))) & M64 }; continue; }
      if (m === 'movk' && T[d] && T[d].k === 'c') { const sh = BigInt(immShift(i.ops[1])), mask = 0xffffn << sh; T[d] = { k: 'c', v: (T[d].v & ~mask) | ((BigInt(i.ops[1].v) << sh) & mask) }; continue; }
      // a frame slot the thunk reloads (ReturnAsyncResult: the coroutine's promise from [x29 - k]; a far slot
      // through `mov x17, #-k; ldr xN, [x29, x17]`)
      // (a 32-bit reload too: the index of an inlined Map iteration, `ldur w3, [x29, #-0x1c]`, canary m20-mapiter)
      if ((m === 'ldur' || m === 'ldr') && i.ops[1].t === 'mem' && rk(i.ops[1].base) === 'x29' && !i.writeback && F.x29 && F.x29.k === 'sp') {
        const ix = i.ops[1].index;
        if (ix && !(T[rk(ix)] && T[rk(ix)].k === 'c' && !i.ops[1].amt)) return F;
        const off = ix ? Number(BigInt.asIntN(64, T[rk(ix)].v)) : (i.ops[1].disp || 0);
        const slot = spSlot(F.x29.off + off), sf = F['@' + slot];
        if (sf && sf.k === 'rt') { T[d] = { ...sf, alias: slot }; continue; }
        if (sf && sf.k === 'c') { T[d] = sf; continue; }
        return F;
      }
      if (m === 'mov' && i.ops[1].t === 'reg') { const s2 = rk(i.ops[1]); if (s2 === 'zr') T[d] = { k: 'c', v: 0n }; else if (T[s2] && T[s2].k === 'rt') T[d] = { ...T[s2], alias: T[s2].alias || s2 }; else if (T[s2]) T[d] = T[s2]; else delete T[d]; continue; }
      return F;
    }
    return F;
  }

  /** n call arguments (x0..x7, then the outgoing stack slots), each null when unknown */
  argList(n, F, F0, usedLocal) {
    const out = [];
    for (let k = 0; k < n; k++) {
      let fe, nm;
      if (k < 8) { nm = 'x' + k; fe = F[nm]; if (fe && fe.k === 'rt' && fe.alias) nm = fe.alias; }
      else { const sp = F0.sp; if (!sp || sp.k !== 'sp') { out.push(null); continue; } nm = spSlot(sp.off + 8 * (k - 8)); fe = F0['@' + nm]; }
      out.push(fe && fe.k === 'c' ? this.constAs(fe.v, 'v', nm) : fe && fe.k === 'rt' ? usedLocal(nm) : null);
    }
    return out;
  }
  readsMatchVector(call) {
    const layout = this.desc.regexpMatch;
    if (!layout || !Number.isInteger(call) || call + 12 > this.img.codeSize) return false;
    if (decode(this.img.word(call), call).mnemonic !== 'bl') return false;
    const test = decode(this.img.word(call + 4), call + 4);
    const load = decode(this.img.word(call + 8), call + 8);
    return test.mnemonic === 'tbz' && rk(test.ops[0]) === 'x0' && Number(test.ops[1].v) === 0
      && /^ldu?r$/.test(load.mnemonic) && rk(load.ops[1].base) === 'x26' && load.ops[1].disp === layout.vm;
  }
  callStub(name, F0, st, usedLocal, fail, emitting, target) {
    name = refineStub(this, name, target);   // rules-stubs.mjs: family / body names -> the variant, from the code
    const fam = name.replace(/->.*$/, '');
    const F = this.thunkFacts(target, F0);   // read the arguments through the thunk; results go to F0
    const val = (r) => { const fe = F[r]; if (fe && fe.k === 'c') return this.constAs(fe.v, 'v', r); if (fe && fe.k === 'rt') return usedLocal(fe.alias || r); return null; };
    const set = (r, t, e) => { F0[r] = RT(t); if (emitting) { usedLocal(r); st(`${r} = ${e};`); } };
    if (stropsRule(this, name, { F, F0, val, set, fail, st, emitting, usedLocal, target, spSlot })) return;
    if (imageRule(this, name, target, { F, F0, val, set, fail, programTable, jsConst, numText })) return;
    if (moduleRule(this, name, { F, set, st, fail, emitting })) return;
    let m;
    // ---- a property read through an access site (name from x9's site), the object in x2 after the thunk
    if ((m = /^CallValue(Cell)?(WithoutThis)?(?:Lending)?(?:\.\w+?)*\.n(\d+)$/.exec(name))) {
      const callee = val('x10'), thisv = m[2] ? 'undefined' : val('x8'), args = this.argList(+m[3], F, F0, usedLocal);
      if (callee === null || thisv === null || args.includes(null)) return fail('stub:CallValue-args');
      return set('x0', 'v', `${callee}.call(${[thisv, ...args].join(', ')})`);
    }
    // ---- a call with a counted argument list (more than 8 arguments, or a count the name does not carry): x10 callee,
    // x8 this, x9 = the count, the first 8 in x0..x7, the rest in the caller's outgoing area [sp], [sp + 8], ...
    // (CallCellWithCount: the callee known to be a cell, the same registers; 2.1.339 f2064 passes 79 arguments)
    if (/^Call(Value(Cell)?|Cell|NotClosure)WithCount(\.Ordinary)?$/.test(name)) {
      const n = F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null;
      if (n === null || n > 1024) return fail('stub:CallValueWithCount-count');
      const args = this.argList(n, F, F0, usedLocal);
      const callee = val('x10'), thisv = val('x8');
      if (callee === null || thisv === null || args.includes(null)) return fail('stub:CallValueWithCount-args');
      return set('x0', 'v', `${callee}.call(${[thisv, ...args].join(', ')})`);
    }
    // ---- a call with its arguments in an array (Reflect.apply, f(...a), f.apply): x10 callee, x8 this, x0 the array
    if (/^CallWithArray(\.Ordinary)?$/.test(name)) {
      const callee = val('x10'), thisv = val('x8'), arr = val('x0');
      if (callee === null || thisv === null || arr === null) return fail('stub:CallWithArray-args');
      return set('x0', 'v', `Reflect.apply(${callee}, ${thisv}, ${arr})`);
    }
    // ---- a callable value resolved once for a loop of calls (Array.from(s, fn) inlined): x10 = the value; x11 =
    // the code to `blr` (x10 = callee, x8 = this, w9 = argument count, arguments x0..), other registers kept.
    // Raised as x11 = the callee (type 'ce'); the blr is a call of it
    if (name === 'ResolveCallValue') {
      const fe = F['x10'];
      if (!fe || fe.k !== 'rt') return fail('stub:ResolveCallValue-callee');
      F0.x11 = RT('ce'); if (emitting) { usedLocal('x11'); st(`x11 = ${usedLocal(fe.alias || 'x10')};`); }
      return;
    }
    // The out-of-line boxed store passes a SlotKey in w2. The key's high bit selects the extension.
    if (name === 'PutSlotOrAdd.OutOfLine.n0#N') {
      const key = F.x2?.k === 'c' ? Number(F.x2.v) : this.thunkImmOf(target, 'x2');
      const shape = F.x0?.shape, o = val('x0'), v = val('x1');
      const field = key >= 0x8000 && key <= 0xffff ? this.heap.extensionLayout(shape)?.fields.get(key & 0x7fff) : null;
      if (o === null || v === null || field?.rep !== 0 || (field.flags & 0x7840)) return fail('stub:PutSlotOrAdd-OutOfLine-args');
      if (emitting) st(`Object.defineProperty(${o}, ${JSON.stringify(field.name)}, { value: ${v}, writable: true, enumerable: true, configurable: true });`);
      return;
    }
    // ---- store a field that may not be there yet (PutSlotOrAdd.InCell.nK#N): the thunk moves the object and the
    // value into place and jumps to a body for one slot offset, `ldur x11, [xO, #off]; cbz x11, add; stur xV,
    // [xO, #off]` (2.1.339 0x7ecbd0c: x0 = object, x1 = value). Raised as a store of the layout's field there
    if (/^PutSlotOrAdd\.InCell\.n\d+#N$/.test(name)) {
      let a = target, body = null;
      for (let n = 0; n < 6 && body === null; n++, a += 4) {
        const x = decode(this.img.word(a), a);
        if (/^ldu?r$/.test(x.mnemonic) && a === target) body = target;   // called at the body, the arguments in place
        else if (x.mnemonic === 'b' && x.sem.br) body = x.sem.br.target;
        else if (!/^mov[zn]?$/.test(x.mnemonic)) break;
      }
      const i0 = body !== null ? decode(this.img.word(body), body) : null, i1 = body !== null ? decode(this.img.word(body + 4), body + 4) : null;
      const i2 = body !== null ? decode(this.img.word(body + 8), body + 8) : null;
      // (ldur / stur below offset 0x100, the scaled ldr / str past it)
      if (!i0 || !/^ldu?r$/.test(i0.mnemonic) || !i1 || i1.mnemonic !== 'cbz' || !i2 || !/^stu?r$/.test(i2.mnemonic)) return fail('stub:PutSlotOrAdd-body');
      const ob = rk(i2.ops[1].base || i2.ops[1]), vr = rk(i2.ops[0]), off = Number(i2.ops[1].disp ?? i2.ops[1].off ?? 0);
      const o = val(ob), v = val(vr), sh = F[ob] && F[ob].shape, f = typeof sh === 'number' && !this.privateLayout(sh) ? this.fieldAt(off, sh) : null;
      if (o === null || v === null || !f || f === 'internal') return fail('stub:PutSlotOrAdd-field');
      if (emitting) st(`${this.prop(o, f.name)} = ${v};`);
      return;
    }
    // a host InternalFunction (Proxy, Boolean, Number, Object, ...): callee x10, this / new.target x8, arguments
    // x0.. (AOTStubsCallHost.cpp generateCallInternalFunction: the CallValue convention)
    if ((m = /^CallInternalFunction\.(Call|Construct)\.n(\d+)$/.exec(name)) || (name === 'CallInternalFunction' && (m = this.internalCallForm(target)) && (m = [null, m.kind, m.n]))) {
      const callee = val('x10'), thisv = val('x8'), args = this.argList(+m[2], F, F0, usedLocal);
      if (callee === null || thisv === null || args.includes(null)) return fail('stub:CallInternalFunction-args');
      return set('x0', 'v', m[1] === 'Call' ? `${callee}.call(${[thisv, ...args].join(', ')})` : `$construct(${callee}, [${args.join(', ')}], ${thisv})`);
    }
    // `new C(...)` / `super(...)`: callee x10, x0 = new.target, arguments x1.., w9 = 1 + argument count, x8 =
    // undefined (Fifo.ts `new X()`: x0 = x10, w9 = 1; a derived constructor: x0 = its own new.target)
    // (v5 also names the shared entry bare, `ConstructValue`: the same registers)
    if ((m = /^ConstructValue(?:\.(NewExpression|SuperCall))?$/.exec(name))) {
      const n = F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null;
      if (n === null || n < 1 || n > 8) return fail('stub:ConstructValue-argc');
      const callee = val('x10'), nt = val('x0'), args = ['x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7'].slice(0, n - 1).map(val);
      if (callee === null || nt === null || args.includes(null)) return fail('stub:ConstructValue-args');
      return set('x0', 'v', `Reflect.construct(${callee}, [${args.join(', ')}], ${nt})`);
    }
    // the [[Prototype]] of the running constructor (x0), the callee of its super(...) -> x10
    // a slot thunk passes its arguments from x1 (the Instance in x0): operations whose rule reads the
    // preserving-registers convention (x0 / x10 in, x10 out) do not apply to it
    if (/^CallOperation\.Slot->(GetSuperBase|IsCallable|NewArrayWithIndexingType|Catch|StringToNumber(8|16)|ToString|GetClassPrototype|AreHeldFieldsFilled)$/.test(name)) return fail('stub:slot-convention');
    // NewRuntimeError(errorKind) / NewRuntimeErrorWithName(errorKind, identifier): the error object the throw path throws
    if ((m = /->NewRuntimeError(WithName)?$/.exec(name))) {
      const k = F.x1 && F.x1.k === 'c' ? Number(F.x1.v & 0xffffffffn) : null, n = m[1] ? (F.x2 && F.x2.k === 'c' ? this.ident(Number(F.x2.v & 0xffffffffn)) : null) : undefined;
      if (k === null || n === null) return fail('stub:NewRuntimeError-args');
      return set('x0', 'v', `$rtError(${k}${n === undefined ? '' : ', ' + JSON.stringify(n)})`);
    }
    // TypedArraySetOfAnyValue(receiver, source, offset): %TypedArray%.prototype.set
    if (/->TypedArraySetOfAnyValue$/.test(name)) {
      const a = val('x1'), s = val('x2'), o = val('x3');
      if (a === null || s === null || o === null) return fail('stub:TypedArraySetOfAnyValue-args');
      return set('x0', 'v', `${a}.set(${s}, ${o})`);
    }
    if ((m = /->(Map|Set)Clear(Generic)?$/.exec(name))) {
      const c = val('x1'); if (c === null) return fail('stub:Clear-args');
      if (m[2]) return set('x0', 'v', `${c}.clear()`);
      if (emitting) st(`${c}.clear();`); return;
    }
    // the double -> double Math leaves (d0 in, d0 out)
    if ((m = /->Math(A?(?:Sin|Cos|Tan)h?)$/.exec(name))) { const x = F.d0 && F.d0.k === 'rt' ? usedLocal(F.d0.alias || 'd0') : null; if (x === null) return fail('stub:Math-args'); return set('d0', 'f', `Math.${m[1].toLowerCase()}(${x})`); }
    if (/->GetOwnPropertyDescriptor$/.test(name)) {
      const o = val('x1'), k = val('x2');
      if (o === null || k === null) return fail('stub:GetOwnPropertyDescriptor-args');
      return set('x0', 'v', `Object.getOwnPropertyDescriptor(${o}, ${k})`);
    }
    // IsPrototypeOf(prototype, value) -> size_t (nonzero when prototype is on value's chain)
    if (/->IsPrototypeOf$/.test(name)) {
      const p = val('x1'), v = val('x2');
      if (p === null || v === null) return fail('stub:IsPrototypeOf-args');
      return set('x0', 'i', `(Object.prototype.isPrototypeOf.call(${p}, ${v}) ? 1 : 0)`);
    }
    // ArrayJoinOfAnyReceiver(receiver, separator, the join function): the builtin applied to any receiver
    if (/->ArrayJoinOfAnyReceiver$/.test(name)) {
      const a = val('x1'), sep = val('x2');
      if (a === null || sep === null) return fail('stub:ArrayJoinOfAnyReceiver-args');
      return set('x0', 'v', `Array.prototype.join.call(${a}, ${sep})`);
    }
    // `new C(...array)` / `super(...array)`: the shared body takes x10 = callee, x0 = new.target, x1 = the
    // argument array; the .NewExpression / .SuperCall entries are register shuffles in front of it
    // (`mov x0, x1; mov x1, x19; b ConstructWithArray`; 2.1.339 f67147, a derived default constructor)
    if (/^ConstructWithArray(\.\w+)?$/.test(name)) {
      // (the entry's moves are raised in front of the call, as for every v5 argument thunk)
      const [c, nt, arr] = ['x10', 'x0', 'x1'].map((r) => val(r));
      if (c === null || nt === null || arr === null) return fail('stub:ConstructWithArray-args');
      return set('x0', 'v', `Reflect.construct(${c}, ${arr}, ${nt})`);
    }
    // v5 also names a per-register GetSuperBase thunk bare: `mov x1, xN; mov x2, #0; b BODY`, the body
    // `mov x10, x1; ...; ldur x10, [x10, #0x38]; ... ret` (the [[Prototype]] of xN -> x10; 2.1.339 f67147, a
    // derived class's default constructor)
    const home = preservedSuperBase(this, name, target, val);
    if (home !== undefined) return home === null ? fail('stub:GetSuperBase-args') : set('x10', 'v', `Object.getPrototypeOf(${home})`);
    if (/->GetSuperBase$/.test(name)) { const c = val('x0'); if (c === null) return fail('stub:GetSuperBase-args'); return set('x10', 'v', `Object.getPrototypeOf(${c})`); }
    // `new Set(iterable)` / `new Map(iterable)`: x1 = the iterable
    if ((m = /->New(Set|Map)From(?:Iterable|Entries)$/.exec(name))) {
      const it = val('x1');
      if (it === null) return fail('stub:NewFromIterable-args');
      return set('x0', 'v', `new ${m[1]}(${it})`);
    }
    // a fast path the caller tests with `cbz x0` (0 = not done, the caller's own slow path makes the call)
    if (name === 'InlineOrZero') { F0.x0 = { k: 'c', v: 0n }; return; }
    // ---- `switch (v)` over string cases: x11 = the value, x9 = the case table in the image; w0 = the case index
    if (name === 'ValueSwitchCase') {
      // an entry one word earlier moves the value in (`mov x11, xR`)
      const i0 = decode(this.img.word(target), target), vr = i0.mnemonic === 'mov' && i0.ops[0].t === 'reg' && rk(i0.ops[0]) === 'x11' && i0.ops[1].t === 'reg' ? rk(i0.ops[1]) : 'x11';
      const t = F.x9, v = val(vr), tab = t && t.k === 'pc' ? this.switchTable(t.v) : null;
      if (v === null || !tab) return fail('stub:ValueSwitchCase-args');
      return set('x0', 'i', `$swc(${JSON.stringify(tab.cases)}, ${v}, ${tab.def})`);
    }
    // `throw v`: x1 = the value (ToHandlerInFunction: a throw inside this function's own try, which its raised
    // try / catch takes)
    if (/->Throw(ToHandlerInFunction)?$/.test(name)) {
      const v = val('x1');
      if (v === null) return fail('stub:Throw-args');
      if (emitting) st(`throw ${v};`);
      return;
    }
    if ((m = /->Throw(NotIterable|RuntimeError|TypeError)$/.exec(name))) {
      if (emitting) st(m[1] === 'NotIterable' ? 'throw new TypeError("not iterable");' : `throw new ${m[1] === 'TypeError' ? 'TypeError' : 'Error'}("runtime error");`);
      return;
    }
    if ((m = /^CallCompiledMethodOfArray\.ById\.n(\d)$/.exec(name))) {
      const nm = F.x9 && F.x9.k === 'c' ? this.ident(Number(F.x9.v & 0xffffffffn)) : null, recv = val('x8'), args = Array.from({ length: +m[1] }, (_, k) => val('x' + k));
      if (nm === null || recv === null || args.includes(null)) return fail('stub:CallCompiledMethodOfArray-args');
      return set('x0', 'v', `${recv}[${JSON.stringify(nm)}](${args.join(', ')})`);
    }
    // a compiled Array.prototype method on receiver x8, its arguments in x0.. (Filter.n1 = rs.filter(cb))
    if ((m = /^CallCompiledMethodOfArray(?:Lending)?\.(\w+)\.n(\d)(?:\.\w+)?$/.exec(name))) {
      const recv = val('x8'), args = Array.from({ length: +m[2] }, (_, k) => val('x' + k));
      if (recv === null || args.includes(null)) return fail('stub:CallCompiledMethodOfArray-args');
      return set('x0', 'v', `${recv}.${m[1][0].toLowerCase() + m[1].slice(1)}(${args.join(', ')})`);
    }
    if ((m = /^ValueIsTruthy\((x\d+)\)$/.exec(name))) { const v = val(m[1]); if (v === null) return fail('stub:ValueIsTruthy-args'); this.stubFlags = { kind: 'bool', eqTrue: `!${v}` }; return; }
    if (name === 'ValueIsTruthy') { const v = val('x0'); if (v === null) return fail('stub:ValueIsTruthy-args'); this.stubFlags = { kind: 'bool', eqTrue: `!${v}` }; return; }
    if (/^DestructureIterable(\.|$)/.test(name)) {
      const it = val('x1'), n = F.x2 && F.x2.k === 'c' ? Number(F.x2.v) : null, at = F.x3;
      if (it === null || n === null || !at || at.k !== 'sp') return fail('stub:DestructureIterable-args');
      const slots = Array.from({ length: n }, (_, k) => { const off = at.off + 8 * k; return `s${off < 0 ? 'm' + -off : off}`; });
      for (const sl of slots) { usedLocal(sl); F0['@' + sl] = RT('v'); }
      if (emitting) st(`[${slots.join(', ')}] = ${it};`);
      return;
    }
    // ---- global bindings (AOTStubsConstants.cpp): a name the program does not declare. Each binding
    // number has its own entry (load the record's constant word, else `mov w9, #number` into the stub);
    // ProgramTables.globalBindings[number] = identifier | flags (bit 29 = asked by typeof, bit 31 = throws if missing)
    if (name === 'PutGlobalBinding.ByNumber') {
      const b = this.globalBinding(null, F.x1), v = val('x2');
      if (!b || v === null) return fail('stub:PutGlobalBinding-args');
      if (emitting) st(`globalThis[${JSON.stringify(b.name)}] = ${v};`);
      return;
    }
    if (/^GetGlobalBinding(\.|$)/.test(name)) {
      const b = this.globalBinding(target, F.x9);
      if (!b) return fail('stub:GetGlobalBinding-number');
      return set('x0', 'v', b.forTypeOf || !b.throws ? `globalThis[${JSON.stringify(b.name)}]` : `$gget(${JSON.stringify(b.name)})`);
    }
    if (/->SetGlobalBinding(Sloppy)?$|^SetGlobalBinding(\.|$)/.test(name)) {
      const b = this.globalBinding(null, F.x1), v = val('x2');
      if (!b || v === null) return fail('stub:SetGlobalBinding-args');
      if (emitting) st(`$gset(${JSON.stringify(b.name)}, ${v}, ${/Sloppy/.test(name) ? 'false' : 'true'});`);
      return;
    }
    // ---- a store into a field of a compiled layout: x0 = the object (shape known), x1 = the value, w9 = the
    // byte offset of the field's FieldData record in the LayoutData (layoutDataSize + 12 * field index)
    if ((m = /^PutKnownField(?:\.(Strict|Sloppy|Define))?(?:\.n\d+)?$/.exec(name))) {
      const sh = F.x0 && F.x0.k === 'rt' ? (F.x0.shape ?? F.x0.wantShape) : undefined, at = F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null;
      const k = at === null ? -1 : (at - this.desc.programTables.layoutDataSize) / 12, fs = typeof sh === 'number' ? [...(this.layoutFields(sh) || new Map()).values()] : [];
      const o = val('x0'), v = val('x1'), nm = Number.isInteger(k) && k >= 0 && k < fs.length ? fs[k].name : null;
      if (nm === null || o === null || v === null) return fail('stub:PutKnownField-args');
      if (emitting) st(`${this.prop(o, nm)} = ${v};`);
      return;
    }
    // ---- a store by identifier: x0 = object, x1 = value, x9 = the identifier number (no access site)
    if ((m = /^PutById(?:AtSite|Once)?(?:\.(Strict|Sloppy|Define))?(?:\.n\d+)?$/.exec(name))) {
      const nm = this.ident(F.x9 && F.x9.k === 'c' ? Number(F.x9.v) : null), o = val('x0'), v = val('x1');
      if (nm === null || o === null || v === null) return fail('stub:PutById-args');
      if (emitting) st(m[1] === 'Define' ? `Object.defineProperty(${o}, ${JSON.stringify(nm)}, { value: ${v}, writable: true, enumerable: true, configurable: true });` : `${this.prop(o, nm)} = ${v};`);
      return;
    }
    if ((m = /^ReadAtSite\w*\.Of(?:AnyValue|Cell)UnderName\w*$/.exec(name))) {
      const nm = this.siteName(F.x9 && F.x9.k === 'c' ? F.x9.v : null), o = val('x2');
      // a site named by a symbol identifier (`ns[Symbol.toStringTag]`): the key expression
      const sk = nm === null && o !== null && !this.idCheck ? this.siteKey(F.x9 && F.x9.k === 'c' ? F.x9.v : null) : null;
      if (sk !== null) return set('x0', 'v', `${o}[${sk}]`);
      if (nm === null || o === null) { if (ENV.RAISE_DEBUG) console.error("  readsite", JSON.stringify([F.x9, F.x2], (k, v) => typeof v === "bigint" ? v.toString(16) : v), this.siteName(F.x9 && F.x9.k === "c" ? F.x9.v : null)); return fail("stub:ReadAtSite-args"); }
      return set('x0', 'v', this.prop(o, nm));
    }
    // `name in o` (x2 = o, the name from site x9) -> w0 = 1 / 0 (the inline answer from the structure's cache,
    // else InById; 2.1.339 f1603)
    if (/^FindsNameAtSite(\.\w+)?$/.test(name)) {   // the canary's .InAskingStructureFirst: the same registers
      const nm = this.siteName(F.x9 && F.x9.k === 'c' ? F.x9.v : null), o = val('x2');
      if (nm === null || o === null) return fail('stub:FindsNameAtSite-args');
      return set('x0', 'w', `(${JSON.stringify(nm)} in ${o} ? 1 : 0)`);
    }
    // ToNumber of x1 -> x0 (an int32 passes through, undefined is NaN, a boolean / null 0 or 1, a cell the runtime's)
    if (name === 'NumberOfAnyValue') { const v = val('x1'); if (v === null) return fail('stub:NumberOfAnyValue-args'); return set('x0', 'v', `(+${v})`); }
    // list[d0] (the list in x1, moved there by the per-register thunk): the fast path's miss (a hole, an index out
    // of range or not an integer, a list not as made)
    // the index of v (x2) in array x1 (String.*: v a string; .Values, .ValuesAndHoles: the storage kind), -1 when absent; -2 = not decided here (NaN, undefined: holes and SameValueZero
    // differ from indexOf), the caller then runs Array.prototype.includes
    if (/^ArrayIndexOf(Value|String)(\.\w+)?$/.test(name)) { const a = val('x1'), v = val('x2'); if (a === null || v === null) return fail('stub:ArrayIndexOfValue-args'); return set('x0', 'i', `((${v}) !== (${v}) || (${v}) === undefined ? -2 : ${a}.indexOf(${v}))`); }
    // a.slice(start, end) called directly (x1 = the array, x2 / x3 = raw 64-bit start / end, negative = from the
    // end) -> the new array, 0 when not done here (the caller then calls slice by value); 2.1.339 f1810: slice(0, -1)
    // [...list] for an array (x1; x2 = slots kept free for what follows, 0 here) -> the copy, holes read as
    // undefined; 0 = not done here (not an array), the caller then appends the iterable (2.1.339 f1822)
    // re.test(s) for a regular expression literal (x1 = the RegExp, x2 = the string, x9 = its compiled matcher)
    // -> w0 bit 0 = matched (2.1.339 f1822); ObjectRecorded: the same for a RegExp held in a variable (2.1.339 f2422)
    if (/^RegExpTest\.(Literal|Object)Recorded$/.test(name)) {
      const re = val('x1'), sv = val('x2');
      if (re === null || sv === null) return fail('stub:RegExpTest-args');
      return set('x0', 'w', `(${re}.test(${sv}) ? 1 : 0)`);
    }
    if (/^NewArrayOfList(\.\w+)*$/.test(name)) {
      const a = val('x1');
      if (a === null || !F.x2 || F.x2.k !== 'c' || F.x2.v !== 0n) return fail('stub:NewArrayOfList-args');
      return set('x0', 'v', `(Array.isArray(${a}) ? Array.from(${a}) : 0)`);
    }
    // an inlined tslib __exportStar(m, exports) (x1 exports, x2 the module, x3 / w4 its site): w0 = 0 is "not done
    // here", and the code calls the helper itself (2.1.339 f1830)
    if (/^CallOperation(\.\w+)?->TryReExportFields$/.test(name)) return set('x0', 'w', '0');
    if (/^ArraySlice\.Whole(?:\.\w+)?$/.test(name)) {
      const a = val('x1');
      if (a === null) return fail('stub:ArraySlice-args');
      return set('x0', 'v', `(Array.isArray(${a}) ? Array.prototype.slice.call(${a}) : 0)`);
    }
    if (/^ArraySlice(\.\w+)*$/.test(name)) {   // canary: ArraySlice.Bounded.KeepsNoFPRs
      const a = val('x1'), b = this.intExpr({ t: 'reg', k: 'x', i: 2 }, F, usedLocal, false), e = this.intExpr({ t: 'reg', k: 'x', i: 3 }, F, usedLocal, false);
      if (a === null || !b || !e) return fail('stub:ArraySlice-args');
      return set('x0', 'v', `(Array.isArray(${a}) ? ${a}.slice(${b.e}, ${e.e}) : 0)`);
    }
    if (/^ArrayGetAtNumber(\.|$)/.test(name)) { const a = val('x1'), i = val('d0'); if (a === null || i === null) return fail('stub:ArrayGetAtNumber-args'); return set('x0', 'v', `${a}[${i}]`); }
    if (/^UnaryOperation\.ToString(\.|$)/.test(name)) { const v = val('x0'); if (v === null) return fail('stub:ToString-args'); return set('x0', 'v', `String(${v})`); }
    if ((m = /^CreateConstant\.String\((x\d+)\)$/.exec(name))) {
      const fe = F[m[1]];
      if (!fe || fe.k !== 'c') return fail('stub:CreateConstant.String-runtime-index');
      set(m[1], 'v', this.strConst(Number(fe.v))); F[m[1]].isStr = true; return;
    }
    // the canary's register-free form: x9 = the string constant's number, the string in x0 (an ESM module body)
    if (name === 'CreateConstant.String') {
      const n = F.x9 && F.x9.k === 'c' ? Number(F.x9.v) : null;
      if (n === null) return fail('stub:CreateConstant.String-runtime-index');
      set('x0', 'v', this.strConst(n)); F.x0.isStr = true; return;
    }
    // BigIntConstant(n): the canary's register-preserving call (x10 in and out) or v5's runtime-table entry (x1 = n, x0)
    if (/->BigIntConstant$/.test(name)) {
      const r = /^CallOperationPreservingRegisters/.test(name) ? 'x10' : 'x1', fe = F[r];
      const e = fe && fe.k === 'c' ? this.bigIntConst(Number(fe.v)) : null;
      if (e === null) return fail('stub:BigIntConstant-' + (fe && fe.k === 'c' ? 'unknown' : 'runtime-index'));
      set(r === 'x10' ? 'x10' : 'x0', 'v', e); F0[r === 'x10' ? 'x10' : 'x0'].big = true; return;
    }
    if ((m = /^CreateConstant\.Key\((x\d+)\)$/.exec(name))) {
      const fe = F[m[1]], e = fe && fe.k === 'c' ? this.keyConst(Number(fe.v)) : null;
      if (e === null) return fail('stub:CreateConstant.Key-' + (fe && fe.k === 'c' ? 'kind' : 'runtime-index'));
      return set(m[1], 'v', e);
    }
    // a SlowBody's check of its result against the type the compiler inferred for the function (x1 = the value,
    // x2 = a type word; w0 = 0 throws): the raised code computes the same value the fast Body would, so the
    // check holds (canary m17-protoof: a method entered with a `this` of another layout; 23 on the 2.1.339 reach)
    if (/->ValueHasType$/.test(name)) { F0.x0 = { k: 'c', v: 1n }; return; }
    // Object.defineProperty with a descriptor literal the compiler took apart: x1 = the object, x2 = the key, x3 = the
    // value or getter, x4 = the setter, w5 = which fields the literal had (1 value, 2|4 writable present|true,
    // 8|16 enumerable, 32|64 configurable, 128 get, 256 set; read off a canary build of every combination)
    // a rest parameter, made by a generic entry from its arguments: it saves x0..x7 below the caller's outgoing
    // words, x14 = the first word of the rest, w9 = how many (canary m21-classmethods `debug(...args)`)
    // The zero-count unmapped arguments form produces a fresh strict arguments object.
    if (name === 'CreateArguments' && F.x1?.k === 'c' && F.x1.v === 0n &&
        F.x4?.k === 'c' && F.x4.v === 0n && F.x3?.k === 'sp') {
      return set('x0', 'v', '(function () { return arguments; })()');
    }
    if (name === 'NewArrayFromBuffer') {
      const b = F.x14, n = F.x9 === undefined ? usedLocal('x9') : val('x9');   // (the entry's own w9: the argument count)
      if (!b || b.k !== 'sp' || n === null || b.off % 8 || b.off < -64) return fail('stub:NewArrayFromBuffer-args');
      const vals = [];
      for (let o = b.off; o < 0; o += 8) { const nm = spSlot(o), fe = F0['@' + nm]; vals.push(fe && fe.k === 'c' ? this.constAs(fe.v, 'v', nm) : fe && fe.k === 'rt' ? usedLocal(nm) : 'undefined'); }
      const rest = b.off >= 0 ? `(G.$sa || []).slice(${b.off / 8})` : '(G.$sa || [])';
      return set('x0', 'v', `[${vals.join(', ')}].concat(${rest}).slice(0, ${n})`);
    }
    // a concatenation of more parts than the register forms take (a long template literal): w1 = how many, x2 = a
    // buffer of that many values the caller stored on its stack, x3 = 0 (2.1.339 f1827: 17 parts); the string is
    // the parts in order, each as the register forms read it
    if (/->Concatenate$/.test(name)) {
      const b = F.x2, n = F.x1 && F.x1.k === 'c' ? Number(F.x1.v & 0xffffffffn) : null;
      if (!b || b.k !== 'sp' || n === null || n < 1 || n > 256 || b.off % 8 || !(F.x3 && F.x3.k === 'c' && F.x3.v === 0n)) return fail('stub:Concatenate-args');
      const parts = [];
      for (let q = 0; q < n; q++) {
        const nm = spSlot(b.off + 8 * q), fe = F0['@' + nm];
        const e = fe && fe.k === 'c' ? this.constAs(fe.v, 'v', nm) : fe && fe.k === 'rt' && fe.t !== 'f' ? usedLocal(nm) : null;
        if (e === null) return fail('stub:Concatenate-part');
        parts.push(`$str(${e})`);
      }
      return set('x0', 'v', parts.join(' + '));
    }
    // a class member the compiler defines one by one (methods that close over a function's locals): x1 = the
    // class, x2 = the key, x3 = the function, w4 = member index << 4 | 1 static | 2 getter | 4 setter (canary
    // m21-classmethods; 2.1.339 f1835)
    if (/->DefineMethod$/.test(name)) {
      const c = val('x1'), k = val('x2'), f = val('x3'), fl = F.x4 && F.x4.k === 'c' ? Number(F.x4.v & 0xfn) : null;
      if (c === null || k === null || f === null || fl === null) return fail('stub:DefineMethod-args');
      if (emitting) st(`$defMethod(${c}, ${k}, ${f}, ${fl});`);
      return;
    }
    // Object literal getter: object, key, and function in x1 through x3. The literal form uses
    // attributes 3 for the enumerable and configurable getter.
    if (/->DefineAccessor$/.test(name)) {
      const o = val('x1'), k = val('x2'), getter = val('x3');
      if (o === null || k === null || getter === null || F.x4?.k !== 'c' || F.x4.v !== 3n) return fail('stub:DefineAccessor-args');
      if (emitting) st(`Object.defineProperty(${o}, ${k}, { get: ${getter}, enumerable: true, configurable: true });`);
      return;
    }
    if (/->DefineOwnProperty$/.test(name)) {
      const o = val('x1'), k = val('x2'), fl = F.x5 && F.x5.k === 'c' ? Number(F.x5.v & 0xffffffffn) : null;
      if (o === null || k === null || fl === null) return fail('stub:DefineOwnProperty-args');
      const parts = [];
      if (fl & 1 || fl & 128) { const v = val('x3'); if (v === null) return fail('stub:DefineOwnProperty-args'); parts.push(`${fl & 128 ? 'get' : 'value'}: ${v}`); }
      if (fl & 256) { const v = val('x4'); if (v === null) return fail('stub:DefineOwnProperty-args'); parts.push(`set: ${v}`); }
      if (fl & 2) parts.push(`writable: ${!!(fl & 4)}`);
      if (fl & 8) parts.push(`enumerable: ${!!(fl & 16)}`);
      if (fl & 32) parts.push(`configurable: ${!!(fl & 64)}`);
      if (emitting) st(`Object.defineProperty(${o}, ${k}, { ${parts.join(', ')} });`);
      return;
    }
    // a computed key's property key (x0, through the per-site thunk's move): a symbol stays, anything else is its string
    if (name === 'ToPropertyKey') { const v = val('x0'); if (v === null) return fail('stub:ToPropertyKey-args'); return set('x0', 'v', `$toKey(${v})`); }
    // Object.setPrototypeOf's slow path (an inlined transition-cache miss): x10 = the object, x11 = the prototype
    if (/->SetLiteralPrototype$/.test(name)) {
      const o = val('x10'), p = val('x11');
      if (o === null || p === null) return fail('stub:SetLiteralPrototype-args');
      if (emitting) st(`Object.setPrototypeOf(${o}, ${p});`);
      return;
    }
    // the register-preserving form: x10 = the cell number, the cell back in x10 (a builtin compared against,
    // `p === Object.prototype`: canary m17-protoof; 905 functions on the 2.1.339 --help reach)
    if (/^CallOperationPreservingRegisters.*->BuiltinCell$/.test(name)) {
      const n = F.x10 && F.x10.k === 'c' ? Number(F.x10.v) : null, cell = n === null ? null : this.cellName(n);
      if (!cell) return fail('stub:BuiltinCell-unknown');
      if (cell.kind !== 0 && cell.kind !== 3) return fail('stub:BuiltinCell-kind' + cell.kind);
      return set('x10', 'v', `$B(${JSON.stringify(cell.name)})`);
    }
    if ((m = /^BuiltinCell#(\d+)$/.exec(name))) {
      const cell = this.cellName(+m[1]);
      if (!cell) return fail('stub:BuiltinCell-unknown');
      if (cell.kind !== 0 && cell.kind !== 3) return fail('stub:BuiltinCell-kind' + cell.kind);
      return set('x0', 'v', `$B(${JSON.stringify(cell.name)})`);
    }
    if (name === 'BoxNumber.Integer') {   // int64 in x10 -> the JS number in x10
      const fe = F.x10;
      if (fe && fe.k === 'c') return set('x10', 'v', String(Number(BigInt.asIntN(64, fe.v))));
      if (!fe || fe.k !== 'rt' || fe.t === 'v' || fe.t === 'f') return fail('stub:BoxNumber.Integer-operand');
      return set('x10', 'v', usedLocal(fe.alias || 'x10'));
    }
    if (name === 'BoxNumber.Double') { const fe = F.d0; return set('x10', 'v', fe && fe.k === 'c' ? numText(f64bits(fe.v)) : usedLocal('d0')); }
    if (name === 'CallDirectFunction.WithFrame') return framedDirectCall(this, { F, F0, val, set, fail });
    // a host builtin called through the direct-function table ([x26 + table][w9]; x0 = the global object, the
    // arguments from x1, 0 back on an exception): the code first makes sure the builtin's cell exists (`ldr xA,
    // [static]; cbz xA, L` where L calls BuiltinCell#n), and that cell is the function called (2.1.339 f144:
    // Object.entries, w9 = 0x608 at 216 of the 260 sites in the first 60,000 functions)
    if (name === 'CallDirectFunction.WithFrame' && this.curCallAt !== undefined) {
      const cell = directFunctionCell(this, this.curCallAt, refineStub);
      // the function is the builtin's fast form, not the builtin itself: Object.entries' (w9 = 0x608) answers the
      // pairs flattened, [k0, v0, k1, v1, ..], which the caller's destructuring loop walks two at a time (canary
      // m17-clone, the same index there); descriptor directFunctions: w9 -> form
      const DF = this.desc.directFunctions || {}, idx = F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null, form = idx === null ? null : DF[idx];
      if (!cell || (cell.kind !== 0 && cell.kind !== 3) || !form || form.builtin !== cell.name) return fail('stub:CallDirectFunction.WithFrame');
      const a = val('x1'); if (a === null) return fail('stub:CallDirectFunction.WithFrame');
      return set('x0', 'v', `$direct.${form.form}(${a})`);
    }
    if (name === 'CallDirectFunction.WithHostFrame') {
      const callee = val('x4'), thisv = val('x3'), argc = F.x2, args = F.x1;
      if (!callee || !thisv || !argc || argc.k !== 'c' || !args || args.k !== 'sp') return fail('stub:CallDirect-args');
      const list = [];
      for (let k = 0; k < Number(argc.v); k++) {
        const slot = `s${args.off + 8 * k < 0 ? 'm' + -(args.off + 8 * k) : args.off + 8 * k}`;
        const sf = F['@' + slot];
        if (sf && sf.k === 'c') list.push(this.constAs(sf.v, 'v', slot)); else list.push(usedLocal(slot));
      }
      if (emitting) st(`${callee}.call(${thisv}${list.map((a) => ', ' + a).join('')});`);
      F0.x0 = { k: 'stop' };
      return;
    }
    if ((m = /^CallHostFunction\w*(?:\.\w+)?\.n(\d+)$/.exec(name))) {
      const n = +m[1], callee = val('x10'), thisv = val('x8');
      const args = this.argList(n, F, F0, usedLocal);
      if (callee === null || thisv === null || args.includes(null)) return fail('stub:CallHost-args');
      return set('x0', 'v', `${callee}.call(${thisv}${args.map((a) => ', ' + a).join('')})`);
    }
    // an inlined parseInt(s, radix) of a flat string (v5, 2.1.339 f1680): x0 = its characters (type 'sch': the local
    // holds the string), w1 = the length, w2 = the radix; d0 = the number (NaN when nothing parses)
    if (/^TailCallOperation\.None->ParseInt(8|16)$/.test(name)) {
      const sc = F.x0, rx = F.x2 && F.x2.k === 'c' ? String(Number(F.x2.v & 0xffffffffn)) : F.x2 && F.x2.k === 'rt' ? usedLocal(F.x2.alias || 'x2') : null;
      if (!sc || sc.k !== 'rt' || sc.t !== 'sch' || rx === null) return fail('stub:ParseInt-args');
      return set('d0', 'f', `parseInt(${usedLocal(sc.alias || 'x0')}, ${rx})`);
    }
    if (name === 'TailCallOperation.Instance->EnterBodyThatRunsOnce') return;
    if (/^TailCallOperation\.Instance->StopAtNativeResult/.test(name) || /^ThrowAtSite|^ThrowAtFault|^ThrowStackOverflow|^PollAtPrologue/.test(name)) {
      if (emitting) st(`throw $stop(${JSON.stringify(fam)});`);
      return;
    }
    // ---- async functions: the body is an async function, an await is `await`
    if ((m = /^AwaitBySavingFrame\.(\w+)$/.exec(name))) {
      if (m[1] === 'ResultOfCallWithoutPromise') { const v = val('x0'); if (v === null) return fail('stub:Await-args'); return set('x0', 'v', `await ${v}`); }
      const v = val('x1'); if (v === null) return fail('stub:Await-args');
      // the resumed frame finds the result in x0 (p7: `(await f()).text()` reads x0); x1 keeps it too
      set('x0', 'v', `await ${v}`); return set('x1', 'v', usedLocal('x0'));
    }
    if (name === 'ReturnAsyncResult') {
      const p = val('x1'), v = val('x2');
      if (p === null || v === null) return fail('stub:ReturnAsyncResult-args');
      if (emitting) st(`$ret = ${v}; $settle(${p}, $ret);`);
      return;
    }
    // x10 = 1 when the value in x10 is surely no thenable (then the code fills a new promise's result itself), else
    // 0 (a new promise resolved through the runtime). Raised code settles a promise with the host's resolve, which
    // adopts a thenable itself, so the first path is right for every value (2.1.339 f1953: an async return)
    if (/^IsNotThenable(\.|$)/.test(name)) { F0.x10 = { k: 'c', v: 1n }; return; }
    // resolve a promise with a value through the runtime: the value at [sp], the promise at [sp + 8] (an async
    // function's return, m19-asyncret); the host's resolve adopts a thenable
    if (/^CallOperation\.\w+->ResolvePromise$/.test(name)) {
      const sp = F0.sp, w = (k) => { const slot = sp && sp.k === 'sp' ? spSlot(sp.off + 8 * k) : null, fe = slot && F0['@' + slot]; return fe && fe.k === 'c' ? this.constAs(fe.v, 'v', slot) : fe && fe.k === 'rt' ? usedLocal(slot) : null; };
      const v = w(0), p = w(1);
      if (v === null || p === null) return fail('stub:ResolvePromise-args');
      if (emitting) st(`$settle(${p}, ${v});`);
      return;
    }
    if (/^NewPromise(\.|$)/.test(name)) { this.inlinePromise = true; set('x0', 'v', '$newPromise()'); F0.x0.newPromise = true; return; }
    // the step of an inlined Map / Set iteration (collectionIdioms): x1 = the collection, x3 = the next index, x4 = the
    // out area ([x4] = key, [x4 + 8] = value); x0 = 0 when done, x1 = the index of the entry returned
    if ((m = /->(Map|Set)Next$/.exec(name))) {
      const c = val('x1'), i = F.x3 && F.x3.k === 'c' ? String(Number(F.x3.v & 0xffffffffn)) : F.x3 && F.x3.k === 'rt' ? `(${usedLocal(F.x3.alias || 'x3')} | 0)` : null, out = F.x4;
      if (c === null || i === null || !out || out.k !== 'sp') return fail('stub:CollectionNext-args');
      set('x0', 'w', `$collNext(${c}, ${i})`);
      set('x1', 'w', '$collAt');
      const ks = spSlot(out.off), vs = spSlot(out.off + 8);
      F0['@' + ks] = RT('v'); F0['@' + vs] = RT('v');
      if (emitting) { usedLocal(ks); usedLocal(vs); st(`${ks} = $collKey; ${vs} = $collValue;`); }
      return;
    }
    // a stack string builder (builderIdioms): x2 = the cursor (the string so far), x3 = the string appended; x0 = the
    // new cursor. Finish: the string
    if (/^StackStringBuilderAppendString(\.|$)/.test(name)) {
      const a = val('x2'), s = val('x3');
      if (a === null || s === null) return fail('stub:StackStringBuilderAppendString-args');
      return set('x0', 'v', `${a} + ${s}`);
    }
    if (/->StackStringBuilderFinish$/.test(name)) { const a = val('x2'); if (a === null) return fail('stub:StackStringBuilderFinish-args'); return set('x0', 'v', a); }
    // ---- keyed collections (receiver x8, key x0, value x1; result x0)
    // [...set] / [...map.keys()] / [...map.values()] (AOTMapSetBuiltinOperations.cpp operationAOTAppendMembers:
    // x1 = the array, x2 = the Set (its members) or Map (its keys); nothing returned, x1 still the array)
    if (name === 'AppendMembers' || name === 'AppendValuesOfMap') {
      const a = val('x1'), c = val('x2');
      if (a === null || c === null) return fail('stub:AppendMembers-args');
      st(`for (const $m of (${c} instanceof Map ? ${c}.${name === 'AppendMembers' ? 'keys' : 'values'}() : ${c})) ${a}.push($m);`);
      return;
    }
    if (/^New(Map|Set|WeakMap|WeakSet)$/.test(name)) { set('x0', 'v', `new ${name.slice(3)}()`); F0.x0.coll = true; return; }
    if (/^FindKeyIn(Map|Set)(\.\w+)?$/.test(name)) {
      const mp = val('x8'), k = val('x10'); if (mp === null || k === null) return fail('stub:FindKeyInMap-args');
      set('x0', 'i', `${mp}.has(${k}) ? 0 : -1`); F0.x0.mapOf = mp; F0.x0.keyOf = k; return;
    }
    if (/->ReserveTableCapacity$/.test(name)) return;
    // the operation form (v5, 2.1.339 f144): x1 = the target, x2 = the source, x3 / x4 / x5 = an excluded-keys
    // list and its bounds (all 0: none excluded); nothing back
    if (/->CopyDataProperties$/.test(name)) {
      const t = val('x1'), src = val('x2'), z = (r) => F[r] && F[r].k === 'c' && F[r].v === 0n;
      if (t === null || src === null || !z('x3') || !z('x5')) return fail('stub:CopyDataProperties-args');
      if (emitting) st(`$copyData(${t}, ${src});`);
      return;
    }
    // A spread followed by definitions: the frame buffer has a header word, the identifier words,
    // then the same number of JS values. The other operand selects the native copy cache.
    if (/->CopyObjectAndDefine$/.test(name)) {
      const source = val('x1'), count = F.x3?.k === 'c' ? Number(F.x3.v & 0xffffffffn) : null;
      const buffer = F.x4;
      if (source === null || count === null || count > 1024 || buffer?.k !== 'sp') return fail('stub:CopyObjectAndDefine-args');
      const entries = [];
      for (let k = 0; k < count; k++) {
        const keyWord = F['@' + spSlot(buffer.off + 8 * (k + 1))];
        const key = keyWord?.k === 'c' ? this.keyOfIdentifier(Number(keyWord.v & 0xffffffffn)) : null;
        const slot = spSlot(buffer.off + 8 * (count + k + 1)), fact = F['@' + slot];
        const value = fact?.k === 'c' ? this.constAs(fact.v, 'v', slot) : fact?.k === 'rt' ? usedLocal(slot) : null;
        if (key === null || value === null) return fail('stub:CopyObjectAndDefine-entries');
        entries.push(`[${key}]: ${value}`);
      }
      return set('x0', 'v', `({...${source}${entries.length ? ', ' + entries.join(', ') : ''}})`);
    }
    // object spread ({...src}): x1 = the target, x2 = the source -> x0 = the target
    if (/^CopyAllDataProperties(\.|$)/.test(name)) {
      const t = val('x1'), src = val('x2');
      if (t === null || src === null) return fail('stub:CopyAllDataProperties-args');
      if (emitting) st(`$copyData(${t}, ${src});`);
      return set('x0', 'v', t);
    }
    // a double's decimal string: d0 -> x0
    // (also the runtime's own entry through CallOperation: d0 -> the string in x0, after an inline int32 test)
    if (/^DoubleToString(\.|$)|^CallOperation\.\w+->DoubleToString$/.test(name)) { const v = val('d0'); if (v === null) return fail('stub:DoubleToString-args'); return set('x0', 'v', `String(${v})`); }
    // array.join(separator): x1 = the array, x2 = the separator string
    if (/->ArrayJoin$/.test(name)) {
      const a = val('x1'), sep = val('x2');
      if (a === null || sep === null) return fail('stub:ArrayJoin-args');
      return set('x0', 'v', `${a}.join(${sep})`);
    }
    // padEnd / padStart: x1 = string, w2 = target length, x3 = fill string, w4 = 1 for the start
    if (/->StringPad$/.test(name)) {
      const sv = val('x1'), n = val('x2'), fill = val('x3'), at = F.x4 && F.x4.k === 'c' ? Number(F.x4.v & 1n) : null;
      if (sv === null || n === null || fill === null || at === null) return fail('stub:StringPad-args');
      return set('x0', 'v', `$str(${sv}).${at ? 'padStart' : 'padEnd'}(${n}, ${fill})`);
    }
    // toLowerCase / toUpperCase: x1 = the string -> x0 (2.1.339's CLI flag parsing)
    if ((m = /->StringTo(Lower|Upper)Case$/.exec(name))) {
      const sv = val('x1');
      if (sv === null) return fail('stub:StringCase-args');
      return set('x0', 'v', `$str(${sv}).to${m[1]}Case()`);
    }
    if (/->StringRepeat$/.test(name)) {
      const sv = val('x1'), n = val('x2');
      if (sv === null || n === null) return fail('stub:StringRepeat-args');
      return set('x0', 'v', `$str(${sv}).repeat(${n})`);
    }
    // is the callee (a closure whose cell changed since the inline cache saw it) still the function number
    // x17? Answered "no": the caller then takes its generic call, which is what the inlined body does
    // x0 = a function whose structure is not the expected one, x17 = the closure number the code was
    // compiled against: eq = it still is that closure. Raised code has no closure numbers, and a host
    // object standing in for a Bun builtin (a Node-layer module's function) is taken as that closure
    // object standing in for a Bun builtin (a Node-layer module's function) is taken as that closure where
    // the mismatch throws; where it has a generic path (a call of whatever the function is) that path is taken
    // A raised closure carries its number ($n, the $CL key): the same closure is the inlined callee (v5 names the
    // function's register, `.Slim(x10)`; m20-concat: a call through an array element inlined, the miss throws)
    if ((m = /^ChangedClosureHasNumber(?:\.\w+)?(?:\((x\d+)\))?$/.exec(name))) {
      const v = val(m[1] || 'x0'), a = this.curCallAt + 4, nx = decode(this.img.word(a), a);
      const nePath = nx.mnemonic === 'b.ne' ? nx.sem.br.target : nx.mnemonic === 'b.eq' ? a + 4 : null;
      const conds = [];
      if (v !== null && nePath !== null && this.missCalls(nePath, /Throw/)) conds.push(`!$raisedFn(${v})`);
      if (v !== null && F.x17 && F.x17.k === 'c') conds.push(`${v}.$n === ${JSON.stringify(this.closureId(Number(F.x17.v)))}`);
      this.stubFlags = !conds.length ? { kind: 'const', eq: false } : { kind: 'bool', eqTrue: `(typeof ${v} === "function" && (${conds.join(' || ')}))` };
      return;
    }
    // v5 names the shared entry bare (`IsCallableCell`, the cell in x0; flags eq = callable)
    if ((m = /^IsCallableCell(?:\((x\d+)\))?$/.exec(name))) { const v = val(m[1] || 'x0'); if (v === null) return fail('stub:IsCallableCell-args'); this.stubFlags = { kind: 'bool', eqTrue: `typeof ${v} === "function"` }; return; }
    // v5 bare `ArrayLiteralWithInt32` (2.1.339 f1680): the element count is the length half of the butterfly header
    // it writes (`mov x16, #length; movk x16, #capacity, lsl #32`, or one `mov x16, #0x100000001`)
    if (name === 'ArrayLiteralWithInt32') { for (let a = target, k = 0; k < 16; k++, a += 4) { const i = decode(this.img.word(a), a); if ((i.mnemonic === 'mov' || i.mnemonic === 'movz') && rk(i.ops[0]) === 'x16' && i.ops[1].t === 'imm' && !immShift(i.ops[1])) { name = 'ArrayLiteralWithInt32.n' + Number(BigInt(i.ops[1].v) & 0xffffffffn); break; } } }
    // v5 bare `LengthIs` (2.1.339 f107547): the length it tests is the first `cmp w9, #N` of its body
    if (name === 'LengthIs') { for (let a = target, k = 0; k < 16; k++, a += 4) { const i = decode(this.img.word(a), a); if (i.mnemonic === 'cmp' && rk(i.ops[0]) === 'x9' && i.ops[1].t === 'imm') { name = 'LengthIs.n' + Number(i.ops[1].v); break; } } }
    if ((m = /^LengthIs\.n(\d+)$/.exec(name))) { const v = val('x0'); if (v === null) return fail('stub:LengthIs-args'); this.stubFlags = { kind: 'bool', eqTrue: `${v}.length === ${m[1]}` }; return; }   // a capacity hint
    // operationAOTStringReplaceString / ...ReplaceAllString (Instance, string x1, search x2, replacement x3): the
    // String.prototype.replace / replaceAll of a string pattern, `$` substitutions included -> x0
    if ((m = /->StringReplace(All)?String$/.exec(name))) {
      const s = val('x1'), q = val('x2'), r = val('x3');
      if (s === null || q === null || r === null) return fail('stub:StringReplaceString-args');
      return set('x0', 'v', `$str(${s}).${m[1] ? 'replaceAll' : 'replace'}($str(${q}), $str(${r}))`);
    }
    // operationAOTStringHasAt (Instance, string x1, other x2, w3 = position): other stands at that position of the
    // string (false for a negative position or one past the room left) -> x0 = 0 / 1
    if (/->StringHasAt$/.test(name)) {
      const s = val('x1'), o = val('x2'), p = val('x3');
      if (s === null || o === null || p === null) return fail('stub:StringHasAt-args');
      return set('x0', 'w', `((${p} | 0) >= 0 && $str(${s}).startsWith($str(${o}), ${p} | 0) ? 1 : 0)`);
    }
    if (/->StringSplitString$/.test(name)) {
      const sv = val('x1'), sep = val('x2'), lim = F.x3 && F.x3.k === 'c' ? Number(BigInt.asIntN(32, F.x3.v)) : null;
      if (sv === null || sep === null) return fail('stub:StringSplitString-args');
      return set('x0', 'v', `$str(${sv}).split(${sep}${lim !== null && lim >= 0 ? ', ' + lim : ''})`);
    }
    // an iterator over a Map, Set or Array the code proved (x1; w2 = JSC IterationKind: 0 keys, 1 values, 2 entries)
    // -> x0, which the code then spreads (AppendIterable) or steps (2.1.339 f2014: `[...s.keys()]` of a static Set)
    if (name === 'NewIterator') {
      const o = val('x1'), kd = F.x2 && F.x2.k === 'c' ? Number(F.x2.v & 0xffffffffn) : null;
      if (o === null || kd === null || kd > 2) return fail('stub:NewIterator-args');
      return set('x0', 'v', `${o}.${['keys', 'values', 'entries'][kd]}()`);
    }
    if (/^AppendIterable(\.|$)/.test(name)) {
      const a = val('x1'), it = val('x2'); if (a === null || it === null) return fail('stub:AppendIterable-args');
      if (emitting) st(`${a}.push(...${it});`);
      return;
    }
    // FindText8 (canary): the search under an inlined includes / indexOf: x0 = the text's characters (the
    // string, as the raiser models a string's data), x1 its length, x2 / x3 the pattern's; w0 = index or -1
    if (/^FindText(8|16)?$/.test(name)) { const t = val('x0'), tl = val('x1'), q = val('x2'), ql = val('x3'); if ([t, tl, q, ql].includes(null)) return fail('stub:FindText-args'); return set('x0', 'w', `String(${t}).slice(0, ${tl}).indexOf(String(${q}).slice(0, ${ql}))`); }
    // a search for a literal pattern (a string number): StringFindLiteral8(x1 = the characters, x2 = their
    // length, x3 = the literal, w4 = from) and StringIndexOfLiteral(x1 = the string, x2 = the literal, w3 = from);
    // w0 = index or -1 (canary: `s.includes("-")` with a constant needle)
    if ((m = /->String(FindLiteral8|IndexOfLiteral)$/.exec(name))) {
      const f8 = m[1] === 'FindLiteral8', idR = f8 ? 'x3' : 'x2', fe = F[idR], ls = fe && fe.k === 'c' && this.text ? this.text.string(Number(fe.v)) : null, lit = ls === null || ls === undefined ? null : JSON.stringify(ls);
      const t = val('x1'), tl = f8 ? val('x2') : '', from = val(f8 ? 'x4' : 'x3');
      if (lit === null || t === null || tl === null || from === null) return fail('stub:StringFindLiteral-args');
      return set('x0', 'w', `String(${t})${f8 ? `.slice(0, ${tl})` : ''}.indexOf(${lit}, ${from})`);
    }
    if (name === 'StringIncludes') { const r = val('x8'), q = val('x0'); if (r === null || q === null) return fail('stub:StringIncludes-args'); return set('x0', 'v', `${r}.includes(${q})`); }
    if ((m = /^(Map|Set|WeakMap|WeakSet)(Set|Get|Has|Add|Delete)\.\w+$/.exec(name))) {
      const r = val('x8'), k = val('x0'), v = m[2] === 'Set' ? val('x1') : '';
      if (r === null || k === null || v === null) return fail('stub:' + m[1] + m[2] + '-args');
      return set('x0', 'v', `${r}.${m[2].toLowerCase()}(${k}${m[2] === 'Set' ? ', ' + v : ''})`);
    }
    // ---- generic value operations through the runtime table (x0 = Instance; operands x1, x2 -> x0)
    if ((m = /^CallOperation\.(?:ValueWithInstance|Slot)->(?:Value(Add|Sub|Mul|Div|Mod|Pow|BitAnd|BitOr|BitXor|LShift|RShift|URShift|Negate|BitNot)|(Increment|Decrement))$/.exec(name))) {
      const a = val('x1'), b = m[1] && !/^(Negate|BitNot)$/.test(m[1]) ? val('x2') : '';
      if (a === null || b === null) return fail('stub:Value' + (m[1] || m[2]) + '-args');
      const big = F.x1 && F.x1.big && (b === '' || (F.x2 && F.x2.big));   // on BigInts: a BigInt
      if (m[2]) set('x0', 'v', `$step(${a}, ${m[2] === 'Increment' ? 1 : -1})`);
      else if (m[1] === 'Negate') set('x0', 'v', `-${a}`);
      else if (m[1] === 'BitNot') set('x0', 'v', `~${a}`);
      else set('x0', 'v', `${a} ${{ Add: '+', Sub: '-', Mul: '*', Div: '/', Mod: '%', Pow: '**', BitAnd: '&', BitOr: '|', BitXor: '^', LShift: '<<', RShift: '>>', URShift: '>>>' }[m[1]]} ${b}`);
      if (big) F0.x0.big = true;
      return;
    }
    // ---- BigInt fast paths: Try<Op>BigInts[InFrame](x0, x1) -> x0, 0 when the result does not fit the fast path
    // (the cbz to the generic operation is then never taken: the raised result is the operation itself)
    if ((m = /->Try(Add|Sub|Mul|Div|Mod)BigInts(?:InFrame)?$/.exec(name))) {
      const a = val('x0'), b = val('x1');
      if (a === null || b === null) return fail('stub:Try' + m[1] + 'BigInts-args');
      set('x0', 'v', `${a} ${{ Add: '+', Sub: '-', Mul: '*', Div: '/', Mod: '%' }[m[1]]} ${b}`); F0.x0.big = true; return;
    }
    if ((m = /->Try(Negate|Increment|Decrement)BigInt(?:InFrame)?$/.exec(name))) {
      const a = val('x0');
      if (a === null) return fail('stub:Try' + m[1] + 'BigInt-args');
      set('x0', 'v', m[1] === 'Negate' ? `-${a}` : `${a} ${m[1] === 'Increment' ? '+' : '-'} 1n`); F0.x0.big = true; return;
    }
    // ---- generic operators on JS values (x0 op x1 -> x0)
    if ((m = /^BinaryOperation\.(\w+?)(?:AfterInt32Check)?(?:\.C([0-9a-f]+))?$/.exec(name))) {
      const op = { Add: '+', Sub: '-', Mul: '*', Div: '/', Mod: '%', BitAnd: '&', BitOr: '|', BitXor: '^', LShift: '<<', RShift: '>>', URShift: '>>>', Less: '<', LessEq: '<=', Greater: '>', GreaterEq: '>=' }[m[1]];
      const a = val('x0'), b = m[2] ? this.constAs(BigInt('0x' + m[2]), 'v', 'x1') : val('x1');
      if (!op || a === null || b === null) return fail('stub:BinaryOperation-' + m[1]);
      // relational stubs also leave eq = the result in the flags (cset w0; cmp w0, #1)
      if (/^[<>]/.test(op)) this.stubFlags = { kind: 'bool', eqTrue: usedLocal('x0') };
      const big = F.x0 && F.x0.big && F.x1 && F.x1.big && !/^[<>]/.test(op);   // BigInt op BigInt: a BigInt
      set('x0', 'v', `${a} ${op} ${b}`); if (big) F0.x0.big = true; return;
    }
    // ---- regular expressions: literal records come from the image (RegExps section)
    const reLit = (rec, flags) => {
      const r = this.text && rec !== null ? this.text.regExp(rec) : null;
      if (!r) return null;
      const fl = flags === undefined ? r.flags : [...'dgimsuvy'].filter((_, k) => flags & (1 << k)).join('');
      return `new RegExp(${JSON.stringify(r.source)}, ${JSON.stringify(fl)})`;
    };
    const cnum = (r) => (F[r] && F[r].k === 'c' ? Number(F[r].v) : null);
    // The preserving thunk returns the template in x10. Its caller writes the per-site cache static.
    if (/^CallOperationPreservingRegisters\..*->NewTemplateObject$/.test(name)) {
      const offset = cnum('x10'), site = cnum('x13');
      const template = offset === null ? null : this.templateRequest(offset);
      if (!template || !Number.isSafeInteger(site)) return fail('stub:NewTemplateObject-request');
      return set('x10', 'v', `$template(${site}, [${template.cooked.join(', ')}], [${template.raw.join(', ')}])`);
    }
    if (name === 'RegExpMatchLiteral.PartsWithoutObject'
      || (name === 'RegExpMatchLiteral.TestOfX0' && this.readsMatchVector(this.curCallAt))) {
      const record = cnum('x9'), r = this.text && record !== null ? this.text.regExp(record) : null;
      const s = val(name === 'RegExpMatchLiteral.TestOfX0' ? 'x0' : 'x1');
      if (!r || s === null || /[gy]/.test(r.flags)) return fail('stub:RegExpMatchLiteral-parts');
      const flags = r.flags.includes('d') ? r.flags : r.flags + 'd';
      const re = `new RegExp(${JSON.stringify(r.source)}, ${JSON.stringify(flags)})`;
      set('$matchIndices', 'matchVector', `${re}.exec($str(${s}))?.indices`);
      return set('x0', 'v', '$matchIndices !== undefined');
    }
    if ((m = /^RegExpMatchLiteral\.(Test|Exec|Search|Match)WithoutObject$/.exec(name))) {
      const re = reLit(cnum('x9')), s = val('x1');
      if (!re || s === null) return fail('stub:RegExpMatchLiteral-args');
      return set('x0', 'v', m[1] === 'Test' || m[1] === 'Exec' ? `${re}.${m[1].toLowerCase()}(${s})` : `${s}.${m[1].toLowerCase()}(${re})`);
    }
    // v5: w9 = the literal's record, x1 = its RegExp (the cached one, so a /g or /y lastIndex carries over),
    // x0 = the string -> the JS boolean in x0 (rules-stubs.mjs regExpTestOfX0)
    if (name === 'RegExpMatchLiteral.TestOfX0') {
      const re = F.x1 && F.x1.k === 'rt' ? val('x1') : reLit(cnum('x9')), s = val('x0');
      if (!re || s === null) return fail('stub:RegExpMatchLiteral-args');
      return set('x0', 'v', `${re}.test(${s})`);
    }
    if (/->SharedRegExpLiteral$/.test(name)) {
      const re = reLit(cnum('x11'), cnum('x13') === null ? undefined : cnum('x13'));
      if (!re) return fail('stub:SharedRegExpLiteral-args');
      return set('x10', 'v', re);
    }
    if (/^StringReplaceRegExp\w*\.\w+$/.test(name)) {
      const s = val('x1'), re = val('x2'), rep = val('x3');
      if (s === null || re === null || rep === null) return fail('stub:StringReplaceRegExp-args');
      return set('x0', 'v', `${s}.replace(${re}, ${rep})`);
    }
    // ---- generic element read (the slow path of an inlined one): array x1, index x2
    if (/^ArrayGetAtIndex(\.|$)/.test(name)) {
      const a = val('x1'), ix = F.x2 && F.x2.k === 'c' ? String(Number(F.x2.v)) : F.x2 && F.x2.k === 'rt' ? usedLocal(F.x2.alias || 'x2') : null;
      if (a === null || ix === null) return fail('stub:ArrayGetAtIndex-args');
      return set('x0', 'v', `${a}[${ix}]`);
    }
    // ---- property reads by name: the per-site thunk loads the identifier number into w9; base and result in x0
    if (/^GetById(?:AtSite|OfObjectAtSite|CheckingColumn|Hashed|AfterFrontProbe)?$/.test(name)) {
      // the identifier in the thunk, or (a direct bl, canary m17-clone) set by the caller in w9
      const ti = this.thunkImm(target), nm = this.ident(ti !== null && ti !== undefined ? ti : F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null), base = val('x0');   // StubRegister::R0
      const id = ti !== null && ti !== undefined ? ti : F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null;
      // a symbol's identifier (a created symbol folded to a constant) names no text: its key
      const sk = nm === null && id !== null && !this.idCheck ? this.keyOfIdentifier(id) : null;
      if ((nm === null && sk === null) || base === null) return fail('stub:GetById-name');
      return set('x0', 'v', `${base}[${nm !== null ? JSON.stringify(nm) : sk}]`);
    }
    // ---- `delete o.name` (x0 = object, x1 = identifier number; w0 = 1 / 0, the raw boolean). Strict: a delete
    // the object refuses throws a TypeError, Sloppy gives 0
    if ((m = /^DeleteByIdCached\.(Strict|Sloppy)$/.exec(name))) {
      const nm = this.ident(F.x1 && F.x1.k === 'c' ? Number(F.x1.v) : null), base = val('x0');
      if (nm === null || base === null) return fail('stub:DeleteById-args');
      return set('x0', 'i', `$delete(${base}, ${JSON.stringify(nm)}, ${m[1] === 'Strict'})`);
    }
    if ((m = /^DeleteByValCached\.(Strict|Sloppy)$/.exec(name))) {
      const base = val('x0'), key = val('x1');
      if (base === null || key === null) return fail('stub:DeleteByVal-args');
      return set('x0', 'i', `$delete(${base}, ${key}, ${m[1] === 'Strict'})`);
    }
    // ---- a method called by name: the per-site thunk loads the identifier into w9; receiver x8, arguments x0..
    // a method call by a site's name: this = x8, arguments x0..
    if ((m = /^CallMethodAtSite\w*\.\w*Under(?:Any)?Name\w*\.n(\d+)$/.exec(name))) {   // AnyName: the same site name, no column fast path
      const nm = this.siteName(F.x9 && F.x9.k === 'c' ? F.x9.v : null), thisv = val('x8'), args = this.argList(+m[1], F, F0, usedLocal);
      if (nm === null || thisv === null || args.includes(null)) return fail('stub:CallMethodAtSite-args');
      return set('x0', 'v', `${thisv}[${JSON.stringify(nm)}](${args.join(', ')})`);
    }
    // a builtin class's method at a site (AOTStubsBoxedCalls.cpp: the callMethodAtSite signature, x8 = this,
    // x9 = site, arguments x0..): the same call by the site's name. v5 keys carry the count, not the name
    if (/^CallMethodOfBuiltinClassAtSite(WithSharedPattern)?(\.|$)/.test(name)) {
      // the key may sit past a per-site thunk (`mov w9, #site; b stub`): follow its jump
      let st0 = this.img.stubAt(target);
      for (let a = target, n = 0; !st0 && n < 4 && a + 4 <= this.img.codeSize; n++, a += 4) {
        const i = decode(this.img.word(a), a);
        if (i.sem.br && i.sem.br.kind === 'jump') { st0 = this.img.stubAt(i.sem.br.target); break; }
        if (i.sem.br) break;
      }
      const nm = this.siteName(F.x9 && F.x9.k === 'c' ? F.x9.v : null), thisv = val('x8');
      // a stub with no key (v5 0x7dd9910 in 2.1.339 f144, a WeakMap's set): the count of the collection method the
      // site names (Map / Set / WeakMap / WeakSet take a fixed count)
      const FIXED = { get: 1, has: 1, delete: 1, add: 1, set: 2, clear: 0 };
      // else the argument registers the call site sets just before the call (`mov x0, x28; add x1, x27, #1; mov x9,
      // #site; bl`: 2.1.339 f4 `argv.splice(2, 1)`), when they are x0.. with no gap
      const k = /\.n(\d+)/.exec(name), cnt = k ? +k[1] : st0 ? st0.count : nm !== null && FIXED[nm] !== undefined ? FIXED[nm] : this.argsSetBefore(this.curCallAt);
      if (cnt === null || cnt > 6) return fail('stub:CallMethodOfBuiltinClassAtSite-count');
      const args = this.argList(cnt, F, F0, usedLocal);
      if (nm === null || thisv === null || args.includes(null)) return fail('stub:CallMethodOfBuiltinClassAtSite-args');
      return set('x0', 'v', `${thisv}[${JSON.stringify(nm)}](${args.join(', ')})`);
    }
    // Object.keys: the fast path (ListOwnKeys, x1 = object) and the thunk that moves the object into x1 first
    if (name === 'ListOwnKeys' || /->OwnPropertyKeys$/.test(name)) {
      // the register-preserving operation copy takes its operand in x10 and leaves the result there
      const pres = /PreservingRegisters/.test(name), src = this.thunkMov(target, pres ? 'x10' : 'x1') || (pres ? 'x10' : 'x1'), o = val(src);
      if (o === null) return fail('stub:OwnKeys-args');
      // the operation's mode (x2, x11 when preserving): 0 Object.keys, 1 getOwnPropertyNames, 2 the symbols,
      // 3 every key (the canary's order of keys / names / symbols / Reflect.ownKeys; m21-ownkeys)
      const mr = pres ? 'x11' : 'x2', mi = name === 'ListOwnKeys' ? 0 : this.thunkImmOf(target, mr) ?? (F[mr] && F[mr].k === 'c' ? Number(F[mr].v) : null);
      const fnm = this.heap.off('ownkeys-mode') ? 'Object.keys' : ['Object.keys', 'Object.getOwnPropertyNames', 'Object.getOwnPropertySymbols', 'Reflect.ownKeys'][mi];
      if (!fnm) return fail('stub:OwnKeys-mode');
      return set(pres ? 'x10' : 'x0', 'v', `${fnm}(${o})`);
    }
    // x.toString() at a call site (x8 = the receiver, no arguments)
    if (name === 'CallToStringAtSite') { const t = val('x8'); if (t === null) return fail('stub:CallToStringAtSite-args'); return set('x0', 'v', `${t}.toString()`); }
    if ((m = /^CallMethodById\.n(\d+)$/.exec(name))) {
      const nm = this.ident(this.thunkImm(target)), thisv = val('x8'), args = this.argList(+m[1], F, F0, usedLocal);
      // the count comes with the identifier's shared thunk, not the site: a trailing register that holds a
      // non-value word (2.1.339 f1822: a type byte left in x0 before `s.toUpperCase()`) is not passed
      while (args.length && args[args.length - 1] === null && args.length <= 8 && F['x' + (args.length - 1)] && !['rt', 'c'].includes(F['x' + (args.length - 1)].k)) args.pop();
      if (nm === null || thisv === null || args.includes(null)) return fail('stub:CallMethodById-args');
      return set('x0', 'v', `${thisv}[${JSON.stringify(nm)}](${args.join(', ')})`);
    }
    // ---- a class instance (a base constructor's this): x0 = the prototype from new.target, x9 = allocation
    // number; x11 = a word the code tests before storing hole markers into fields (0: none to store)
    if (/^AllocateInstance(\.|$)/.test(name)) {
      // a register that holds GetConstructPrototype's answer is the prototype, whatever the .nK suffix says (canary
      // m17-protoof: AllocateInstance.n3 with the prototype in x2, the cache's register)
      const cp = ['x2', 'x0'].find((r) => F[r] && F[r].k === 'rt' && F[r].ctorProto);
      if (cp) {
        const n = F.x9 && F.x9.k === 'c' ? Number(F.x9.v) : null, sh = n === null ? null : this.allocationShape(n);
        if (sh === null) return fail('stub:AllocateInstance-args');
        (this.allocShapes ||= new Set()).add(sh);
        if (this.privateLayout(sh)) { set('x0', 'v', `$allocProto(${sh}, ${usedLocal(cp)}, 1)`); F0.x11 = { k: 'c', v: 0n }; return; }
        set('x0', 'v', `$allocProto(${sh}, ${usedLocal(cp)})`); F0.x0.shape = sh; F0.x11 = { k: 'c', v: 0n }; return;
      }
      const pr = /\.n(\d+)$/.exec(name), n = F.x9 && F.x9.k === 'c' ? Number(F.x9.v) : null, nt = val('x1'), proto = val(pr ? `x${pr[1]}` : 'x0') ?? (pr && nt !== null ? `$ctorProto(${nt})` : null);   // .nK: the prototype in xK (a load from the per-site prototype cache: new.target's, x1)
      if (n === null || this.allocationShape(n) === null || proto === null) return fail('stub:AllocateInstance-args');
      const sh = this.allocationShape(n);
      (this.allocShapes ||= new Set()).add(sh);
      if (this.privateLayout(sh)) { set('x0', 'v', `$allocProto(${sh}, ${proto}, 1)`); F0.x11 = { k: 'c', v: 0n }; return; }   // no shape: see privateLayout
      set('x0', 'v', `$allocProto(${sh}, ${proto})`); F0.x0.shape = sh; F0.x11 = { k: 'c', v: 0n }; return;
    }
    // the prototype a constructor called with new.target (x1) gives its instance
    // whether a constructed object's layout fields are all stored (x0 = the object after a shape test; w10 = 1 when
    // they are, else the code throws): the raised object holds each field as an own property once stored
    if (/^CallOperationPreservingRegisters\..*->AreHeldFieldsFilled$/.test(name)) {
      // the object: x0, or the register the thunk moves into x10 (`mov x10, x1; b BODY`, canary m22-fieldinit)
      const src = this.thunkMov(target, 'x10') || 'x0', o = val(src), sh = F[src] && F[src].shape, fs = typeof sh === 'number' ? this.layoutFields(sh) : null;
      if (o === null || !fs) return fail('stub:AreHeldFieldsFilled-args');
      return set('x10', 'v', `(${JSON.stringify([...new Set([...fs.values()].map((f) => f.name))])}.every((k) => Object.prototype.hasOwnProperty.call(${o}, k)) ? 1 : 0)`);
    }
    if (/->GetConstructPrototype$/.test(name)) { const nt = val('x1'); if (nt === null) return fail('stub:GetConstructPrototype-args'); const r = /^CallOperationPreservingRegisters/.test(name) ? 'x10' : 'x0'; set(r, 'v', `$ctorProto(${nt})`); F0[r].ctorProto = true; return; }   // register-preserving: the result in x10, x0.. kept
    // ---- a new cell of an allocation (x9 = allocation number): its fields are stored next, by name.
    // AllocateCellFromTemplate.* is the same stub for a larger cell (2.1.339 0x7dac6bc: the same allocation
    // table at [x26 + 0x25a8], header words from the row, body zeroed; an object literal with accessors)
    if (/^AllocateCell(FromTemplate)?\./.test(name)) {
      const n = F.x9 && F.x9.k === 'c' ? Number(F.x9.v) : null;
      if (n === null || this.allocationShape(n) === null) return fail('stub:AllocateCell-allocation');
      (this.allocShapes ||= new Set()).add(this.allocationShape(n));
      if (this.privateLayout(this.allocationShape(n))) { set('x0', 'v', `$alloc(${this.allocationShape(n)}, 1)`); F0.x0.shape = this.allocationShape(n); F0.x0.priv = true; return; }
      set('x0', 'v', `$alloc(${this.allocationShape(n)})`); F0.x0.shape = this.allocationShape(n); return;
    }
    // ---- private names (#x): NewClassToken(w1) makes a class's token once per class evaluation; a private
    // member is (token, w3 index). PrivateDefine(x1 = object, x2 = token, w3 = index, x4 = value),
    // PrivateHas(x1, x2, w3) -> JS boolean, PrivateGet(x1, x2, w3) / PrivateSet(x1, x2, w3, x4); the inline
    // PrivateGet.nK fast path takes x0 = object, x1 = token, w9 = index. Index 0 of a class with private
    // methods is its brand (defined with the token as value). Raised: per (token, index) a WeakMap
    // NewRegExp(x1 = pattern, w2 = flag bits: d 1, g 2, i 4, m 8, s 0x10, u 0x20, v 0x40, y 0x80; checked on the
    // canary: "u" 0x20, "gim" 0xe, "sy" 0x90, "d" 1) -> a RegExp
    if (/->NewRegExp$/.test(name)) {
      const pat = val('x1'), fl = F.x2 && F.x2.k === 'c' ? Number(F.x2.v & 0xffn) : null;
      if (pat === null || fl === null) return fail('stub:NewRegExp-args');
      return set('x0', 'v', `new RegExp(${pat}, ${JSON.stringify([...'dgimsuvy'].filter((c, k) => fl & (1 << k)).join(''))})`);
    }
    if (/->RegExp(Flags|Source)$/.test(name)) { const re = val('x1'); if (re === null) return fail('stub:RegExpFlags-args'); return set('x0', 'v', `${re}.${/Flags$/.test(name) ? 'flags' : 'source'}`); }
    // RegExpMatch.Boolean: `re.test(s)` of a RegExp object (x1) on a string (x2) -> w0 0 / 1
    // RegExpMatch.Array: `re.exec(s)` of a RegExp object (x1) on a string (x2) -> x0 the match array or null
    if (/^RegExpMatch\.Array$/.test(name)) { const re = val('x1'), str = val('x2'); if (re === null || str === null) return fail('stub:RegExpMatch-args'); return set('x0', 'v', `${re}.exec(${str})`); }
    if (/^RegExpMatch\.Boolean$/.test(name)) { const re = val('x1'), str = val('x2'); if (re === null || str === null) return fail('stub:RegExpMatch-args'); return set('x0', 'w', `(${re}.test(${str}) ? 1 : 0)`); }
    // AppendElements(x1 = array, x2 = array): x2's elements pushed onto x1, holes as undefined (`[...a, ...b]`
    // of arrays; nothing in x0)
    if (/^AppendElements(\.|$)/.test(name)) { const t = val('x1'), sv = val('x2'); if (t === null || sv === null) return fail('stub:AppendElements-args');
      if (emitting) st(`$appendElements(${t}, ${sv});`); return; }
    if ((m = /^CallOperation\.(?:Slot|\w+)->New(Set)FromIterable$|^CallOperation\.(?:Slot|\w+)->New(Map)FromEntries$/.exec(name))) { const it = val('x1'); if (it === null) return fail('stub:NewCollection-args'); return set('x0', 'v', `new ${m[1] || m[2]}(${it})`); }
    // for (k in o): GetPropertyEnumerator(x1 = o) -> the enumerator; EnumeratorNext(x1 = enumerator, x2 = o, x3 = index)
    // -> x0 = the next name still there (0 at the end), x1 = its index. Raised enumerators read as 0 every word the
    // inlined loop tests except the name count (descriptor enumerator), so the loop takes these two calls
    if (/^CallOperation\.\w+->GetPropertyEnumerator$/.test(name)) { const o = val('x1'); if (o === null) return fail('stub:GetPropertyEnumerator-args'); return set('x0', 'en', `$forIn(${o})`); }
    if (/^CallOperation\.\w+->EnumeratorNext$/.test(name)) {
      const en = F.x1 && F.x1.k === 'rt' && F.x1.t === 'en' ? val('x1') : null, o = val('x2'), ix = this.intExpr({ t: 'reg', k: 'x', i: 3 }, F, usedLocal, false);
      if (en === null || o === null || !ix) return fail('stub:EnumeratorNext-args');
      set('x0', 'v', `$enumNext(${en}, ${o}, ${ix.e})`); F0.x0.orZero = true;
      return set('x1', 'i', '$enumAt');
    }
    // Object.defineProperty(x1, x2, x3) the compiler proved the callee of (the export helper's `__defProp`)
    if (/^CallOperation\.\w+->ObjectDefineProperty$/.test(name)) { const o = val('x1'), k2 = val('x2'), d2 = val('x3'); if (o === null || k2 === null || d2 === null) return fail('stub:ObjectDefineProperty-args'); return set('x0', 'v', `Object.defineProperty(${o}, ${k2}, ${d2})`); }
    if ((m = /^CallOperation\.(?:Slot|\w+)->Object(Values|Entries)$/.exec(name))) { const o = val('x1'); if (o === null) return fail('stub:ObjectValues-args'); return set('x0', 'v', `Object.${m[1].toLowerCase()}(${o})`); }
    // CopyObjectFrontEnd copies own enumerable properties, with an optional static exclusion list in w2.
    if (name === 'CopyObjectFrontEnd') {
      const o = val('x1'), w2 = F.x2?.k === 'c' ? Number(F.x2.v & 0xffffffffn) : null;
      if (o === null || w2 === null || F.x3?.k !== 'c' || (F.x3.v & 0xffffffffn) !== 0n || F.x4?.k !== 'c' || F.x4.v !== 0n) return fail('stub:CopyObjectFrontEnd-args');
      if (w2 === 0) return set('x0', 'v', `({ ...${o} })`);
      const keys = this.copyExclusions(w2);
      if (keys === null) return fail('stub:CopyObjectFrontEnd-exclusions');
      return set('x0', 'v', `$copyData({}, ${o}, [${keys.join(', ')}])`);
    }
    // ObjectCreate, register-preserving (the allocation slow path of `{}`; 2.1.339 f72: `mov x10, #0; mov x11, #0`
    // thunk, result read from x10): x10 = the prototype, 0 = the default (Object.prototype)
    if (/^CallOperationPreservingRegisters.*->ObjectCreate$/.test(name)) {
      const pr = F.x10 && F.x10.k === 'c' && F.x10.v === 0n ? null : val('x10');
      if (pr === null && !(F.x10 && F.x10.k === 'c')) return fail('stub:ObjectCreate-args');
      // the null-prototype arm of an inlined Object.create(p) (`cmp x0, #2; b.ne`) calls the same 0 form: x0 still
      // holds the null it tested (canary m17-protoof)
      const nullArm = pr === null && F.x0 && ((F.x0.k === 'c' && F.x0.v === 2n) || (F.x0.k === 'rt' && F.x0.isNull));
      return set('x10', 'v', nullArm ? 'Object.create(null)' : pr === null ? '{}' : `Object.create(${pr})`);
    }
    // Object.assign(x1 = target, x2 = source) when no getter / setter / proxy runs (else w0 = 0 and the code
    // takes its generic path): raised as the assign itself, always done
    if (/->ObjectAssignWithout(Code|Getters)$/.test(name)) {
      const t = val('x1'), src = val('x2');
      if (t === null || src === null) return fail('stub:ObjectAssign-args');
      if (emitting) st(`Object.assign(${t}, ${src});`);
      return set('x0', 'w', '1');
    }
    // TruncateNewArray (register-preserving: x10 = a fresh array, x11 = its length): the array cut to that length
    if (/^CallOperationPreservingRegisters.*->TruncateNewArray$/.test(name)) { const arr = val('x10'), n = F.x11 && F.x11.k === 'c' ? String(Number(F.x11.v)) : F.x11 && F.x11.k === 'rt' && F.x11.t !== 'v' ? usedLocal(F.x11.alias || 'x11') : null;   // a raw length if (arr === null || n === null) return fail('stub:TruncateNewArray-args');
      if (emitting) st(`${arr}.length = ${n};`); return; }
    if (/->NewClassToken$/.test(name)) return set('x0', 'v', '$privToken()');
    if ((m = /->Private(Define|Has|Get|Set)$/.exec(name)) || (m = /^Private(Get)\.n\d+$/.exec(name))) {
      const inl = !name.includes('->'), o = val(inl ? 'x0' : 'x1'), tk = val(inl ? 'x1' : 'x2'), ir = inl ? 'x9' : 'x3';
      const ix = F[ir] && F[ir].k === 'c' ? Number(F[ir].v & (inl ? 0xffffn : 0xffffffffn)) : null;   // w9: index in the low half
      if (o === null || tk === null || ix === null) return fail('stub:Private-args');
      if (m[1] === 'Define' || m[1] === 'Set') { const v = val('x4'); if (v === null) return fail('stub:Private-args');
        if (emitting) st(`$priv${m[1]}(${o}, ${tk}, ${ix}, ${v});`); return; }
      return set('x0', 'v', `$priv${m[1]}(${o}, ${tk}, ${ix})`);
    }
    // ---- a class object (x1 = NewClassRequest, x2 = the prototype cell made just before)
    if (/->NewClass$/.test(name)) {
      const req = F.x1 && F.x1.k === 'c' ? Number(F.x1.v) : null, proto = val('x2'), parent = F.x3 ? val('x3') : 'undefined', pproto = F.x4 ? val('x4') : 'undefined';
      if (req === null || proto === null || parent === null || pproto === null) return fail('stub:NewClass-args');
      const cls = this.classOfRequest(req);
      if (cls === null) return fail('stub:NewClass-request');
      (this.newClasses ||= new Set()).add(cls);
      return set('x0', 'v', `$newClass(${cls}, ${proto}, ${parent}, ${pproto})`);
    }
    // ---- a copy-on-write array literal: x11 = its storage, a static slot the loader fills from a
    // ProgramTables.requests entry (data node, slot offset from the statics base) -> a fresh array
    // v5 *InImage: x11 = byte offset in ProgramTables.data of the storage, a butterfly (u32 length at -8) of
    // 8-byte elements: Int32 = int32 JSValues (low word), Double = raw doubles, Contiguous = JSValues (numbers only here)
    if ((m = /^NewCopyOnWriteArray\.(Int32|Double|Contiguous)InImage(\.|$)/.exec(name)) && F.x11 && F.x11.k === 'c') {
      const d = programTable(this.img, this.desc.programTables && this.desc.programTables.dataIndex), off = Number(F.x11.v);
      const [pa, plen] = this.img.sections.ProgramTables, end = this.img.off + pa + plen;   // range n counts nodes, not bytes
      const n = d && off >= 8 && off % 8 === 0 && d.at + off <= end ? this.img.u32(d.at + off - 8) : null;
      if (n === null || n > 65536 || d.at + off + 8 * n > end) return fail('stub:NewCopyOnWriteArray-image');
      const els = [];
      for (let k = 0; k < n; k++) {
        const lo = this.img.u32(d.at + off + 8 * k), hi = this.img.u32(d.at + off + 8 * k + 4);
        if (m[1] === 'Int32' || (m[1] === 'Contiguous' && hi === 0xfffe0000)) els.push(String(lo | 0));
        else if (m[1] === 'Double') els.push(numText(this.img.dv.getFloat64(d.at + off + 8 * k, true)));
        else if (m[1] === 'Contiguous' && hi >= 0x20000 && hi < 0xfffe0000) els.push(numText(f64bits((BigInt(hi) << 32n | BigInt(lo)) - (1n << 49n))));
        else return fail('stub:NewCopyOnWriteArray-image-cell');
      }
      return set('x0', 'v', `[${els.join(', ')}]`);
    }
    if (/^NewCopyOnWriteArray\./.test(name)) {
      const els = F.x11 && F.x11.k === 'rt' && typeof F.x11.staticOff === 'number' ? this.staticData(F.x11.staticOff) : null;
      if (!els) return fail('stub:NewCopyOnWriteArray-storage');
      return set('x0', 'v', `[${els.join(', ')}]`);
    }
    // ---- a constant built from ProgramTables.data (operationAOTNewFromData): x1 = byte offset of its request,
    // a (data node, static or -1) pair. An array node is the array; another kind is an opaque non-null value
    // (2.1.339's first one is only null-tested), whose use is the fallback
    if (/->NewFromData$/.test(name)) {
      const r = programTable(this.img, this.desc.programTables && this.desc.programTables.requestsIndex), q = F.x1 && F.x1.k === 'c' ? Number(F.x1.v) : -1;
      if (!r || q < 0 || q % 4 || q / 4 + 2 > r.n) return fail('stub:NewFromData-request');
      // the node kind is the low 3 bits of the header's high word (dataNode): 0x48 = an array of indexing type 9,
      // kind 4 = an object of an allocation's layout (2.1.339: 0x2f254 = allocation 0x5e4a, 21 int32 fields)
      const d = programTable(this.img, this.desc.programTables.dataIndex), node = this.img.u32(r.at + q);
      const kind = d && node < d.n ? Number(this.img.dv.getBigUint64(d.at + 8 * node, true) >> 32n) : -1;
      // kinds 1/2 (an allocation's layout, 2 with extra properties) and 5 (an ordinary object) too
      const e = kind === 0x48 || [1, 2, 4, 5].includes(kind & 7) ? this.dataNode(node) : null;
      if (e) return set('x0', 'v', e);
      this.stats.opaqueData = (this.stats.opaqueData || 0) + 1;
      return set('x0', 'v', `$opaque("stub:NewFromData-node ${node}")`);
    }
    // ---- constant collections built from ProgramTables.data: x1 = request
    if ((m = /->New(Set|Map)FromData$/.exec(name))) {
      const els = F.x1 && F.x1.k === 'c' ? this.collectionData(Number(F.x1.v)) : null;
      if (!els) return fail('stub:NewFromData-request');
      set('x0', 'v', `new ${m[1]}([${els.join(', ')}])`); F0.x0.coll = true; return;
    }
    // IsCallable(cell) (runtime-operations.def): x10 in the preserving-registers convention; nonzero = callable
    if (/->IsCallable$/.test(name)) {
      const v = val('x10');
      if (v === null) return fail('stub:IsCallable-args');
      return set('x10', 'w', `(typeof ${v} === "function" ? 1 : 0)`);
    }
    // ---- errors: NewError(x1 = ErrorKind, x2 = message, x3 = options) -> x0
    if (/->NewError$/.test(name)) {
      const kind = F.x1 && F.x1.k === 'c' ? ['Error', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError'][Number(F.x1.v)] : null;
      const msg = val('x2'), opt = F.x3 ? val('x3') : 'undefined';
      if (!kind || msg === null || opt === null) return fail('stub:NewError-args');
      return set('x0', 'v', `new ${kind}(${msg}${opt === 'undefined' ? '' : ', ' + opt})`);
    }
    // Catch: the exception being handled (a landing pad saved it in $exc), returned in x0
    if (/->Catch$/.test(name)) return set('x0', 'v', '$exc');
    // ---- array allocation: an empty array (the fast path; its slow path is the same array)
    if (/^NewEmptyArray\./.test(name)) return set('x0', 'v', '[]');
    // NewArrayWithIndexingType(count, values, indexingType) (AOTBuiltinArrayAllocationOperations.cpp): the
    // preserving-registers convention passes them in x10, x11, x13 (x13 set by the per-type thunk), values = a
    // buffer of boxed elements in the frame; bit 8 of the type = raw doubles (not raised)
    if (/->NewArrayWithIndexingType$/.test(name)) {
      const n = F.x10 && F.x10.k === 'c' ? Number(F.x10.v) : null, buf = F.x11, ty = F.x13 && F.x13.k === 'c' ? Number(F.x13.v) : null;
      if (n === 0) return set('x10', 'v', '[]');
      if (n === null || !buf || buf.k !== 'sp' || ty === null || (ty & 0x100) || n > 100000) return fail('stub:NewArrayWithIndexingType-args');
      const els = [];
      for (let k = 0; k < n; k++) {
        const off = buf.off + 8 * k, sl = `s${off < 0 ? 'm' + -off : off}`, fe = F['@' + sl];
        if (fe && fe.k === 'c') { els.push(this.constAs(fe.v, 'v', sl)); continue; }
        if (!fe || fe.k !== 'rt') return fail('stub:NewArrayWithIndexingType-args');
        els.push(usedLocal(sl));
      }
      return set('x10', 'v', `[${els.join(', ')}]`);
    }
    // a native result checked to be an int32 as the code expects: the host's result already is
    if (/->StopUnlessNativeResult/.test(name)) return;
    // ---- a method of a builtin class called by name (#N = identifier): receiver x8, arguments x0..
    if ((m = /^CallMethodOf(?:Proven)?BuiltinClass\.(\w+)\.n(\d+)#(\d+|x9)$/.exec(name))) {
      const id = m[3] === 'x9' ? (F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null) : +m[3];
      const nm = id === null ? null : this.ident(id), thisv = val('x8'), args = this.argList(+m[2], F, F0, usedLocal);
      if (nm === null || thisv === null || args.includes(null)) return fail('stub:CallMethodOfBuiltinClass-args');
      return set('x0', 'v', `${thisv}[${JSON.stringify(nm)}](${args.join(', ')})`);
    }
    // ---- a call the compiler proved goes to one builtin (form = which one): receiver x8, arguments x0..
    if ((m = /^CallBoxedBuiltin\.(\w+)\.n(\d+)$/.exec(name))) {
      const b = boxedBuiltin(m[1]), thisv = val('x8'), args = this.argList(+m[2], F, F0, usedLocal);
      if (!b || thisv === null || args.includes(null)) return fail('stub:CallBoxedBuiltin-' + m[1]);
      return set('x0', 'v', b.getter ? `${thisv}.${b.getter}` : `$B(${JSON.stringify(b.path)}).call(${[thisv, ...args].join(', ')})`);
    }
    // ---- class heritage: x1 = the class after `extends` -> x0 = its prototype (null for `extends null`)
    if (/->ResolveHeritage$/.test(name)) { const c = val('x1'); if (c === null) return fail('stub:ResolveHeritage-args'); return set('x0', 'v', `$heritage(${c})`); }
    // ---- string concatenation: x11, x12 (, x13) -> x0
    // ---- promises: then(x1 = promise, x2 = on fulfilled [, x3 = on rejected], x4 = the derived promise)
    if ((m = /^PromiseThen\.(OnFulfilled|OnRejected|Both)$/.exec(name))) {
      const pr = val('x1'), h = val(m[1] === 'OnRejected' ? 'x3' : 'x2'), r = m[1] === 'Both' ? val('x3') : 'undefined', d = F.x4 ? val('x4') : 'undefined';
      if (pr === null || h === null || r === null || d === null) return fail('stub:PromiseThen-args');
      if (emitting) st(m[1] === 'OnRejected' ? `$then(${pr}, undefined, ${h}, ${d});` : `$then(${pr}, ${h}, ${r}, ${d});`);
      return set('x0', 'v', 'undefined');
    }
    if (/->RejectPromise$/.test(name)) {
      const pr = val('x1'), e = val('x2');
      if (pr === null || e === null) return fail('stub:RejectPromise-args');
      if (emitting) st(`$reject(${pr}, ${e});`);
      return;
    }
    // ---- string <-> number: StringToNumber(x0 = characters of a string), IntegerToString(x11), ToString(x10)
    if (/->StringToNumber(8|16)$/.test(name)) {
      const sv = val('x0'); if (sv === null) return fail('stub:StringToNumber-args');
      return set('d0', 'f', `Number(${sv})`);
    }
    if (name === 'RopeCharacters') { const sv = val('x0'); if (sv === null) return fail('stub:RopeCharacters-args'); return set('x0', 'sch', sv); }
    // (a constant x11 is the raw integer: 2 is "2", not the null word; canary m20-mapiter, an unrolled String(i))
    if (/^IntegerToString(\.|$)/.test(name)) { const v = F.x11 && F.x11.k === 'c' ? String(Number(BigInt.asIntN(32, F.x11.v & 0xffffffffn))) : val('x11'); if (v === null) return fail('stub:IntegerToString-args'); return set('x0', 'v', `String(${v})`); }
    // a plain operation call (x0 = the instance, x1 = the value; x0 = the string); the register-preserving one takes x10
    // ArraySpeciesCreate(original x2, length x1 = a JS number): the slow path of an inlined map / filter when
    // the receiver's species is not proven (operationAOTArraySpeciesCreate, profile build)
    if (/^CallOperation\.Value\w*->ArraySpeciesCreate$/.test(name)) {
      const n = val('x1'), o = val('x2');
      if (n === null || o === null) return fail('stub:ArraySpeciesCreate-args');
      return set('x0', 'v', `$speciesCreate(${o}, ${n})`);
    }
    // number.toString(radix) on a double: d0 = the number, w1 = the radix (2.1.339 f100)
    if (/^CallOperation\.(Value\w*|Slot)->NumberToStringWithRadix$/.test(name)) {
      const fd = F.d0, r = this.intExpr({ t: 'reg', k: 'w', i: 1 }, F, usedLocal, true);
      const v = fd && fd.k === 'c' ? numText(f64bits(fd.v)) : fd && fd.k === 'rt' ? usedLocal(fd.alias || 'd0') : null;
      if (v === null || !r) return fail('stub:NumberToStringWithRadix-args');
      return set('x0', 'v', `(${v}).toString(${r.c !== undefined ? String(r.c) : r.e})`);
    }
    // number.toString(radix) on an int32: x1 = the int, x2 = the radix (both raw ints)
    if (/^CallOperation\.(Value\w*|Slot)->Int32ToStringWithRadix$/.test(name)) {
      const v = this.intExpr({ t: 'reg', k: 'w', i: 1 }, F, usedLocal, true), r = this.intExpr({ t: 'reg', k: 'w', i: 2 }, F, usedLocal, true);
      if (!v || !r) return fail('stub:Int32ToStringWithRadix-args');
      return set('x0', 'v', `(${v.c !== undefined ? String(BigInt.asIntN(32, v.c)) : `${v.e} | 0`}).toString(${r.c !== undefined ? String(r.c) : r.e})`);
    }
    if (/^CallOperation\.Value\w*->ToString$/.test(name)) { const v = val('x1'); if (v === null) return fail('stub:ToString-args'); return set('x0', 'v', `$toStr(${v})`); }
    if (/->ToString$/.test(name)) { const v = val('x10'); if (v === null) return fail('stub:ToString-args'); return set('x10', 'v', `String(${v})`); }
    // a site constant (operand x11 = its number) joined with a value: FirstOfTwo = constant + x12, else x12 + constant
    // parts in x11, x12 (, x3); the parts the name lists are string constants (their numbers in those
    // registers): FirstOfTwo = c + v, SecondOfTwo = v + c, SecondOfThree = v + c + v, FirstAndThirdOfThree = c + v + c ...
    // ConvertAndConcatenate.* names the constants the same way (NoneOf: no constant), its other parts converted
    if ((m = /^(?:ConcatenateWithConstants|ConvertAndConcatenate)\.((?:First|Second|Third|None)(?:And(?:First|Second|Third))*)Of(Two|Three)(?:\.\w+)?$/.exec(name))) {
      const regs = m[2] === 'Two' ? ['x11', 'x12'] : ['x11', 'x12', 'x3'], cs = m[1].split('And').map((w) => ['First', 'Second', 'Third'].indexOf(w));
      const parts = regs.map((r, k) => cs.includes(k) ? (F[r] && F[r].k === 'c' ? this.strConst(Number(F[r].v)) : null) : val(r) === null ? null : `$str(${val(r)})`);
      if (parts.includes(null)) return fail('stub:ConcatenateWithConstants-args');
      return set('x0', 'v', parts.join(' + '));
    }
    // require() of a module compiled into the image: the thunk's x10 = its unit - 1; a Node-compat unit is
    // the host's module of that name (hostModules.modules), loaded through the host's require
    // a require() edge for the loader's books (AOTModuleEmitter.cpp generateRecordRequire: x1 = module, x2 =
    // referrer, x3 = fromCreatedRequire; void): module.children / require.cache bookkeeping, nothing a raised
    // program reads. The module itself is started by the module-state test and program call around it
    if (/->RecordRequire(WithRequirer)?$/.test(name)) return;
    // a short string from code units packed 16 bits each into x1, w2 = how many (2.1.339 f2099: three); past
    // three the word passes 2^53
    if (/->StringOfCodeUnits$/.test(name)) {
      const n = F.x2 && F.x2.k === 'c' ? Number(F.x2.v & 0xffffffffn) : null, w = val('x1');
      if (n === null || n < 1 || n > 3 || w === null) return fail('stub:StringOfCodeUnits-args');
      return set('x0', 'v', `$codeUnits(${w}, ${n})`);
    }
    if (/->RequireModule$/.test(name)) {
      // (the ModuleID in the thunk, or in x10 at the call: `mov x10, #id; bl RequireModule`, 2.1.339 f4)
      const u = this.thunkImmOf(target, 'x10') ?? (F.x10 && F.x10.k === 'c' ? Number(F.x10.v) : null), src = u === null ? null : this.unitSource(u + 1), hm = this.desc.hostModules;
      const mod = src && hm && hm.modules && hm.modules[src] ? hm.modules[src] : null;
      // a module of the program (it has a module program): run it if it has not run; its value (exports or
      // namespace) is not modelled yet, so a use of x10 falls back
      const mods = !mod && u !== null ? this.modulePrograms() : null;
      // (require() of an ES module gives its namespace: a unit with an export table hands out that namespace, the
      // rows reading its statics; 2.1.339 f2247 checks the value against a closure it expects)
      const nsOf = () => { (this.nsUsed || (this.nsUsed = new Set())).add(u); return set('x10', 'v', `$namespace(${u})`); };
      if (mods && u < mods.n && mods.prog(u).length) { st(`$startModule(${u});`); if (this.moduleExports(u)?.length && !this.heap.off('require-namespace')) return nsOf(); F0.x10 = { k: 'opaque', why: 'stub:RequireModule-value' }; return; }
      // a unit with no program whose record names a Node-compat module (2.1.339 f1933: `require("node:fs")`,
      // record u = its path): the host's module, as import() of it does
      if (mods && u < mods.n && !mods.prog(u).length) {
        const recs = this.moduleRecords(), p = recs && recs[u] ? recs[u].path : null;
        const hn = p && hm && hm.modules && hm.modules[p] ? hm.modules[p] : p && /^node:[\w/]+$/.test(p) ? p : null;
        if (hn) return set('x10', 'v', `$mod(${JSON.stringify(hn)})`);
      }
      // a chunk with no program of its own (2.1.339: export rows only): nothing to run
      if (mods && u < mods.n) { if (this.moduleExports(u)?.length && !this.heap.off('require-namespace')) return nsOf(); F0.x10 = { k: 'opaque', why: 'stub:RequireModule-value' }; return; }
      if (!mod) return fail('stub:RequireModule-unit' + (src ? ':' + src : ''));
      return set('x10', 'v', `$mod(${JSON.stringify(mod)})`);
    }
    // a module's namespace object (`import * as ns`; a call `ns.f(..)` passes it as this), made once and kept in
    // a static by the caller: the ModuleID is in x10 at the call (`mov x10, #id; bl ...`), the namespace comes
    // back in x10. A unit with no program whose record names a Node-compat module is the host's module, as
    // for RequireModule; a unit of the program is its import() namespace
    if (/->GetModuleNamespace$/.test(name)) {
      const u = this.thunkImmOf(target, 'x10') ?? (F.x10 && F.x10.k === 'c' ? Number(F.x10.v) : null), mods = this.modulePrograms();
      if (u === null) return fail('stub:GetModuleNamespace-args');
      const hasProg = !!(mods && u < mods.n && mods.prog(u).length);
      if (!hasProg) {
        const recs = this.moduleRecords(), p = recs && recs[u] ? recs[u].path : null, hm = this.desc.hostModules;
        const hn = p && hm && hm.modules && hm.modules[p] ? hm.modules[p] : p && /^node:[\w/]+$/.test(p) ? p : null;
        if (hn) return set('x10', 'v', `$mod(${JSON.stringify(hn)})`);
      }
      if (hasProg || this.moduleExports(u)?.length) { (this.nsUsed || (this.nsUsed = new Set())).add(u); return set('x10', 'v', `$namespace(${u})`); }
      return fail('stub:GetModuleNamespace-unit');
    }
    // `import(...)` of a module compiled into the image (operationAOTImportModule: x1 = the imported module,
    // x2 = the options (undefined), x3 = the importing module; x0 = the promise). The module runs (once) after
    // the current job; the promise gives its namespace, which the compiled code never reads by name (it reads
    // the module's statics directly), so the namespace is an opaque object
    if (/->ImportModule$/.test(name)) {
      // an image without module programs (the canary) runs every module body at the start: -1 = already run
      const u = F.x1 && F.x1.k === 'c' ? Number(F.x1.v) : null, mods = this.modulePrograms();
      if (!mods && u !== null) { if (this.moduleExports(u)) { (this.nsUsed || (this.nsUsed = new Set())).add(u); return set('x0', 'v', `$importRan(${u})`); } return set('x0', 'v', '$importModule(-1)'); }
      // a module with no program: a Node-compat module the host provides (`import("node:x")`), by its record's path
      if (u !== null && mods && u < mods.n && !mods.prog(u).length) {
        const recs = this.moduleRecords(), p = recs && recs[u] ? recs[u].path : null, hm = this.desc.hostModules;
        const hn = p && hm && hm.modules && hm.modules[p] ? hm.modules[p] : p && /^node:[\w/]+$/.test(p) ? p : null;
        if (hn) return set('x0', 'v', `$importHost(${JSON.stringify(hn)})`);
      }
      // a chunk with an export table and no program of its own (2.1.339: 130 records with flags 6): nothing to
      // run, its namespace reads the statics and closures its rows name
      if (u !== null && mods && u < mods.n && !mods.prog(u).length && this.moduleExports(u)?.length) { (this.nsUsed || (this.nsUsed = new Set())).add(u); return set('x0', 'v', `$importRan(${u})`); }
      if (u === null || !mods || u >= mods.n || !mods.prog(u).length) return fail('stub:ImportModule-unit');
      (this.nsUsed || (this.nsUsed = new Set())).add(u);
      return set('x0', 'v', `$importModule(${u})`);
    }
    // a builtin cell seen from a module (operationAOTModuleBuiltinCell -> Modules::builtinCell(BuiltinID x10,
    // ModuleID x11)): %ImportMeta% is that module's import.meta, any other builtin the host's
    if (/->ModuleBuiltinCell$/.test(name)) {
      const imm = (r) => { const v = this.thunkImmOf(target, r); return v !== null ? v : F[r] && F[r].k === 'c' ? Number(F[r].v) : null; };
      const id = imm('x10'), mod = imm('x11'), nm = id !== null && this.builtins ? this.builtins[id] : null;
      if (!nm || mod === null) return fail('stub:ModuleBuiltinCell-args');
      return set('x10', 'v', nm === '%ImportMeta%' ? `$importMeta(${mod})` : `$B(${JSON.stringify(nm)})`);
    }
    // `new Uint8Array([...])` (operationAOTTypedArrayOfPlainArray): x1 = the plain array, w2 = JSC TypedArrayType
    // (1 Int8, 2 Uint8, 3 Uint8Clamped, 4 Int16, 5 Uint16, 6 Int32, 7 Uint32, 8 Float16, 9 Float32, 10 Float64,
    // 11 BigInt64, 12 BigUint64); x0 = the typed array (0 = threw)
    // `new Int32Array(n)` with a whole-number length: w1 = TypedArrayType (as below), w2 = the length; x0 = the array
    if (/^NewTypedArray\.OfWholeNumber(\.|$)/.test(name)) {
      const T = [null, 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'];
      const k = F.x1 && F.x1.k === 'c' ? T[Number(F.x1.v & 0xffffffffn)] : null, n = this.intExpr({ t: 'reg', k: 'w', i: 2 }, F, usedLocal, true);
      if (!k || !n) return fail('stub:NewTypedArray-args');
      set('x0', 'v', `new ${k}(${n.e} >>> 0)`); F0.x0.typedArray = k; return;
    }
    // (v5 names the stub `NewTypedArrayOfArray`: the same x1 / w2, and x1 may be any constructor argument, e.g. a
    // buffer: `new Int32Array(new SharedArrayBuffer(4))`, 2.1.339 f1609)
    if (/->TypedArrayOfPlainArray$/.test(name) || name === 'NewTypedArrayOfArray') {
      const T = [null, 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'];
      const k = F.x2 && F.x2.k === 'c' ? T[Number(F.x2.v & 0xffffffffn)] : null, a = val('x1');
      if (!k || a === null) return fail('stub:TypedArrayOfPlainArray-args');
      set('x0', 'v', `new ${k}(${a})`); F0.x0.typedArray = k; return;
    }
    // a typed array's length (operationAOTTypedArrayLength, the slow path of an inline .length): x0 = the view
    if (/->TypedArrayLength$/.test(name)) { const v = val('x0'); if (v === null) return fail('stub:TypedArrayLength-args'); return set('x0', 'v', `${v}.length`); }
    if (/->Fill(Watched)?BuiltinValue$/.test(name)) {
      const key = F.x10 && F.x10.k === 'c' ? Number(F.x10.v & 0xffffffn) : null, nm = key !== null && this.builtins ? this.builtins[key] : null;
      if (!nm) return fail('stub:FillBuiltinValue-key');
      return set('x10', 'v', `$B(${JSON.stringify(nm)})`);
    }
    // a class's prototype (x0 = the class) -> x10, filled into the per-class cache the caller reads first
    // (the register-preserving form takes the class in x1, often reloaded from the frame by its per-site thunk)
    // (the TailCallOperation.Instance form looks the class's structure up in a cache first: x1 = the class;
    // 2.1.339 f1899, `new C()` in a lazy static getter)
    if (/->GetClassPrototype$/.test(name)) { const c = val(/^(CallOperationPreservingRegisters|TailCallOperation\.Instance)/.test(name) ? 'x1' : 'x0'); if (c === null) return fail('stub:GetClassPrototype-args'); return set('x10', 'v', `${/^-?\d/.test(c) ? `(${c})` : c}.prototype`); }
    // instanceof: x0 = the value, x1 = the class (Constructor: through its Symbol.hasInstance) or the prototype -> w0
    if (name === 'InstanceOf.GlobalBinding') {
      const v = val('x0'), b = this.globalBinding(null, F.x1);
      if (v === null || !b) return fail('stub:InstanceOf.GlobalBinding-args');
      return set('x0', 'w', `(${v} instanceof $gget(${JSON.stringify(b.name)}) ? 1 : 0)`);
    }
    if (/^InstanceOf\.Constructor(\.|$)/.test(name)) { const v = val('x0'), c = val('x1'); if (v === null || c === null) return fail('stub:InstanceOf-args'); return set('x0', 'w', `(${v} instanceof ${c} ? 1 : 0)`); }
    if (/^InstanceOf\.Prototype(\.|$)/.test(name)) { const v = val('x0'), p = val('x1'); if (v === null || p === null) return fail('stub:InstanceOf-args'); return set('x0', 'w', `($isObject(${p}) && Object.prototype.isPrototypeOf.call(${p}, ${v}) ? 1 : 0)`); }
    if (name === 'GetLengthAtSite') { const o = val(this.cellTestReg(target) || 'x0'); if (o === null) return fail('stub:GetLength-args'); return set('x0', 'v', `${o}.length`); }
    if (/^GetByValAtIndex(Expecting\.\w+)?$/.test(name)) { const o = val('x0'), k = F.x1 && F.x1.k === 'c' ? String(Number(BigInt.asIntN(64, F.x1.v))) : val('x1');   /* x1: a raw index, not a JSValue */ if (o === null || k === null) return fail('stub:GetByValAtIndex-args'); return set('x0', 'v', `${o}[${k}]`); }
    // an own data property defined by a computed key (an object or array literal's `[k]: v`): x0 = the object,
    // x1 = the key, x2 = the value
    if (/^DefineByVal(Cached)?(\.\w+)?$/.test(name)) {
      const o = val('x0'), k = val('x1'), v = val('x2');
      if (o === null || k === null || v === null) return fail('stub:DefineByVal-args');
      if (emitting) st(`Object.defineProperty(${o}, ${k}, { value: ${v}, writable: true, enumerable: true, configurable: true });`);
      return;
    }
    // o[K] = v for a constant index K: x0 = o, x2 = v (K from the .nK suffix or the body); PutByValAtConstantIndex
    // is the slow path the bodies branch to, with w1 = K
    if (/^PutByValAtKnownIndex(\.\w+)*$/.test(name) || name === 'PutByValAtConstantIndex') {
      const m = /\.n(\d+)$/.exec(name), k = name === 'PutByValAtConstantIndex' ? val('x1') : m ? m[1] : this.knownIndexOf(target);
      const o = val('x0'), v = val('x2');
      if (o === null || v === null || k === null || k === undefined) return fail('stub:PutByValAtKnownIndex-args');
      if (emitting) st(`${o}[${k}] = ${v};`);
      return;
    }
    if (/^PutByVal(Cached)?(\.\w+)?$/.test(name)) {
      const o = val('x0'), k = val('x1'), v = val('x2');
      if (o === null || k === null || v === null) return fail('stub:PutByVal-args');
      if (emitting) st(`${o}[${k}] = ${v};`);
      return;
    }
    // (v5 InByValCached carries no .In suffix: the same x0 = object, x1 = key, w0 = the answer; 2.1.339 f144)
    // v5 also names the hasOwnProperty form bare: it is the body with no prototype walk (2.1.339 f67100)
    if (/^InByValCached\.HasOwn$/.test(name) || (name === 'InByValCached' && this.inByValOwn(target))) {
      const o = val('x0'), k = val('x1');
      if (o === null || k === null) return fail('stub:InByVal-args');
      return set('x0', 'w', `(Object.prototype.hasOwnProperty.call(${o}, ${k}) ? 1 : 0)`);
    }
    if (/^InByVal(Cached)?(\.In)?$/.test(name)) {
      const o = val('x0'), k = val('x1');
      if (o === null || k === null) return fail('stub:InByVal-args');
      return set('x0', 'w', `(${k} in ${o} ? 1 : 0)`);
    }
    // `"name" in o` (x0 = object, w9 = the identifier set by the caller; w0 = the raw boolean)
    if (name === 'InById.In') {
      const o = val('x0'), nm = this.ident(F.x9 && F.x9.k === 'c' ? Number(F.x9.v & 0xffffffffn) : null);
      if (o === null || nm === null) return fail('stub:InById-args');
      return set('x0', 'w', `(${JSON.stringify(nm)} in ${o} ? 1 : 0)`);
    }
    if (name === 'ToBoolean') { const v = val('x0'); if (v === null) return fail('stub:ToBoolean-args'); return set('x0', 'w', `(${v} ? 1 : 0)`); }
    if (/^ToNumberAsDouble(\.|$)/.test(name)) { const v = val('x1'); if (v === null) return fail('stub:ToNumberAsDouble-args'); return set('d0', 'f', `Number(${v})`); }
    if (/->StringOfAnyValue$/.test(name)) { const v = val('x1'); if (v === null) return fail('stub:StringOfAnyValue-args'); return set('x0', 'v', `String(${v})`); }
    if (/->CharToString$/.test(name)) { const v = val('x1'); if (v === null) return fail('stub:CharToString-args'); return set('x0', 'v', `String.fromCharCode(${v})`); }
    if (/^NewEmptyArray(AtSite)?(\.|$)/.test(name)) return set('x0', 'v', '[]');
    // the first store into a laid-out field whose slot still holds the never-stored marker: the engine is told the
    // field now exists (a watchpoint); no JS effect, the store follows
    if (/^DidCreateFieldOfSlot(#(\d+|N))?$/.test(name)) return;   // v5 maps name the per-slot thunks `#N`
    // an empty object the code fills with computed keys (`var o = {}; o["k" + i] = i`): a plain object
    if (/^NewDictionary(\.|$)/.test(name)) return set('x0', 'v', '{}');
    // a computed key a + b used as a property name (`o["k" + i]`): x1 + x2, as JS adds them
    if (/^ConcatenateKeyOfPair(\.|$)/.test(name)) { const a = val('x1'), b = val('x2'); if (a === null || b === null) return fail('stub:ConcatenateKeyOfPair-args'); return set('x0', 'v', `(${a} + ${b})`); }
    if (name === 'ThrowUnlessCallable') { const v = val('x10'); if (v === null) return fail('stub:ThrowUnlessCallable-args'); if (emitting) st(`if (typeof ${v} !== "function") throw new TypeError("not a function");`); return; }
    // FindCharacter8/16: characters x0 (the local holds the string), char w2, from w3 -> index or -1
    if (/^FindCharacter(8|16)$/.test(name)) {
      const sv = val('x0'), ch = val('x2'), from = val('x3');
      if (sv === null || ch === null || from === null) return fail('stub:FindCharacter-args');
      return set('x0', 'w', `$str(${sv}).indexOf(String.fromCharCode(${ch}), ${from})`);
    }
    // x1.substring(x2, x3)
    if (/^Substring(\.|$)/.test(name)) {
      const sv = val('x1'), a = val('x2'), b = val('x3');
      if (sv === null || a === null || b === null) return fail('stub:Substring-args');
      return set('x0', 'v', `$str(${sv}).substring(${a}, ${b})`);
    }
    // x1 = regexp record, w2 = flags
    if (name === 'NewRegExpLiteral') {
      const re = reLit(cnum('x1'), cnum('x2') === null ? undefined : cnum('x2'));
      if (!re) return fail('stub:NewRegExpLiteral-args');
      return set('x0', 'v', re);
    }
    // The bare site form can read the property before the argument expressions run, including for a primitive receiver.
    if (name === 'ReadMethodAtSiteUnlessReceiverFindsIt') {
      const receiver = val('x2'), key = this.siteKey(cnum('x9'));
      if (receiver === null || key === null) return fail('stub:ReadMethodAtSiteUnless-args');
      return set('x0', 'v', `${receiver}[${key}]`);
    }
    // the builtin's own method when the receiver is a string (x0 = 0: the inlined builtin path), else its property
    if ((m = /^ReadMethodAtSiteUnlessReceiverFindsIt\.(\w+)\.n0$/.exec(name))) {
      const r = val('x2'), nm = this.builtinMethodName(m[1]);
      if (r === null || !nm) return fail('stub:ReadMethodAtSiteUnless-args');
      const own = /^Array/.test(m[1]) ? `Array.isArray(${r})` : `typeof ${r} === "string"`;
      return set('x0', '?', `(${own} ? 0 : ${r}[${JSON.stringify(nm)}])`);
    }
    // The bare site's eager read supplies the actual method, so the call uses the by-value path.
    if ((m = /^CallMethodOfAnyReceiverThatMayBeUnread\.ByValue\.n(\d+)$/.exec(name))) {
      const callee = F.x10?.t === 'v' ? val('x10') : null, receiver = val('x8'), args = this.argList(+m[1], F, F0, usedLocal);
      if (callee === null || receiver === null || args.includes(null)) return fail('stub:CallMethodOfAnyReceiverThatMayBeUnread-args');
      return set('x0', 'v', `Reflect.apply(${callee}, ${receiver}, [${args.join(', ')}])`);
    }
    // the method ReadMethodAtSiteUnlessReceiverFindsIt's named form left in x10 (0 = the builtin's own)
    if ((m = /^CallMethodOfAnyReceiverThatMayBeUnread\.(\w+)\.n(\d+)$/.exec(name))) {
      const nm = this.builtinMethodName(m[1]), thisv = val('x8'), fn = val('x10'), args = this.argList(+m[2], F, F0, usedLocal);
      if (!nm || thisv === null || fn === null || args.includes(null)) return fail('stub:CallMethodOfAnyReceiverThatMayBeUnread-args');
      return set('x0', 'v', `(${fn} === 0 ? ${thisv}[${JSON.stringify(nm)}](${args.join(', ')}) : ${fn}.call(${[thisv, ...args].join(', ')}))`);
    }
    // a method value the code read (x10, maybe not the builtin: user code can replace Function.prototype.bind)
    // called on x8 with x0.. in tail position (the caller's frame is gone; the generic tail-stub path returns x0)
    if ((m = /^CallMethodThatMayBeUnread(?:InTailPosition)?\.(\w+)\.n(\d+)$/.exec(name))) {
      const thisv = val('x8'), fn = val('x10'), args = this.argList(+m[2], F, F0, usedLocal);
      if (thisv === null || fn === null || args.includes(null)) return fail('stub:CallMethodThatMayBeUnread-args');
      // x10 = 0 (ReadMethodAtSiteUnlessReceiverFindsIt's "the builtin's own", a string's toUpperCase): the builtin
      const nm = this.builtinMethodName(m[1]), z = F.x10 && F.x10.k === 'c' && F.x10.v === 0n;
      if (nm && (z || (F.x10 && F.x10.k === 'rt' && F.x10.t === '?'))) return set('x0', 'v', z ? `${thisv}[${JSON.stringify(nm)}](${args.join(', ')})` : `(${fn} === 0 ? ${thisv}[${JSON.stringify(nm)}](${args.join(', ')}) : ${fn}.call(${[thisv, ...args].join(', ')}))`);
      return set('x0', 'v', `${fn}.call(${[thisv, ...args].join(', ')})`);
    }
    // a builtin class's method: this = x8 (ByValue: the method value in x10), arguments x0..
    // (a trailing #N: the thunk family whose call site sets w9; the form already names the method)
    if ((m = /^CallMethodOf(?:Proven)?BuiltinClass(?:AtSite)?(ByValue|WithSharedPattern)?\.(\w+)\.n(\d+)(?:#N)?$/.exec(name))) {
      const nm = this.builtinMethodName(m[2]), thisv = val('x8'), args = this.argList(+m[3], F, F0, usedLocal);
      if ((!nm && !(m[1] === 'ByValue' && m[2] === 'Any')) || thisv === null || args.includes(null)) return fail('stub:CallMethodOfBuiltinClass-args');
      if (m[1] === 'ByValue') { const fn = val('x10'); if (fn === null) return fail('stub:CallMethodOfBuiltinClass-args'); return set('x0', 'v', `${fn}.call(${[thisv, ...args].join(', ')})`); }
      return set('x0', 'v', `${thisv}[${JSON.stringify(nm)}](${args.join(', ')})`);
    }
    // a builtin constructor's own function (Promise.resolve()): the constructor in x8, arguments x0..
    // (2.1.339 f75: x8 = the global Promise)
    if ((m = /^CallFunctionOfBuiltinAtSite\.(\w+)\.n(\d+)$/.exec(name))) {
      const nm = this.builtinMethodName(m[1]), thisv = val('x8'), args = this.argList(+m[2], F, F0, usedLocal);
      if (!nm || thisv === null || args.includes(null)) return fail('stub:CallFunctionOfBuiltinAtSite-args');
      return set('x0', 'v', `${thisv}[${JSON.stringify(nm)}](${args.join(', ')})`);
    }
    // an accessor pair for an object literal's `get x() {}` / `set x(v) {}`: x1 = getter, x2 = setter (0 = none)
    // -> x0, which the code then stores into the literal's field slot (2.1.339 f75). Raised as {get, set}, marked
    // so that the field store defines the accessor
    if (/->NewGetterSetter$/.test(name)) {
      const g = F.x1 && F.x1.k === 'c' && F.x1.v === 0n ? 'undefined' : val('x1'), sv = F.x2 && F.x2.k === 'c' && F.x2.v === 0n ? 'undefined' : val('x2');
      if (g === null || sv === null) return fail('stub:NewGetterSetter-args');
      set('x0', 'v', `{ get: ${g}, set: ${sv} }`); F0.x0.gs = true; return;
    }
    // o[k] with x0 = o, x1 = k
    if (/^GetByVal(Cached)?(Cells)?$/.test(name)) {
      const o = val('x0'), k = val('x1');
      if (o === null || k === null) return fail('stub:GetByVal-args');
      return set('x0', 'v', `${o}[${k}]`);
    }
    // const(x11) + String(int32 x12), or the other way round ('thenable ' + n, m19-asyncret)
    if ((m = /^ConcatenateInteger\.(ConstantThenInteger|IntegerThenConstant)(\.|$)/.exec(name))) {
      const n = F.x11 && F.x11.k === 'c' ? Number(F.x11.v) : null, v = val('x12');
      if (n === null || v === null) return fail('stub:ConcatenateInteger-args');
      return set('x0', 'v', m[1] === 'ConstantThenInteger' ? `${this.strConst(n)} + String(${v})` : `String(${v}) + ${this.strConst(n)}`);
    }
    // three parts around an int32 (v5 names, read off the stub: x11, String(int32 x12), x3; Constant = a site string
    // constant's number, String = a string; 2.1.339 f1602 `${a}${n}${b}`)
    if ((m = /^ConcatenateInteger\.(Constant|String)Integer(Constant|String)(\.|$)/.exec(name))) {
      const part = (r, kind) => kind === 'Constant' ? (F[r] && F[r].k === 'c' ? this.strConst(Number(F[r].v)) : null) : val(r) === null ? null : `$str(${val(r)})`;
      const a = part('x11', m[1]), c = part('x3', m[2]), v = F.x12 && F.x12.k === 'c' ? String(Number(BigInt.asIntN(32, F.x12.v & 0xffffffffn))) : val('x12');
      if (a === null || c === null || v === null) return fail('stub:ConcatenateInteger-args');
      return set('x0', 'v', `${a} + String(${v} | 0) + ${c}`);
    }
    // const(x11) + String(x12) + x3
    if (/^ConvertAndConcatenate\.AddendBetweenConstantAndString(\.|$)/.test(name)) {
      const n = F.x11 && F.x11.k === 'c' ? Number(F.x11.v) : null, v = val('x12'), t = val('x3');
      if (n === null || v === null || t === null) return fail('stub:ConvertAndConcatenate-args');
      return set('x0', 'v', `${this.strConst(n)} + String(${v}) + $str(${t})`);
    }
    // x11 + x12 + String(int32 x3): the stub turns x3 into its string (a small-number cache) and continues in
    // Concatenate.n3 (canary m22-fieldinit, a template literal ending in an integer)
    if (/^ConcatenateInteger\.StringsThenInteger(\.|$)/.test(name)) {
      const a = val('x11'), b = val('x12'), v = F.x3 && F.x3.k === 'c' ? String(Number(BigInt.asIntN(32, F.x3.v & 0xffffffffn))) : val('x3');
      if (a === null || b === null || v === null) return fail('stub:ConcatenateInteger-args');
      return set('x0', 'v', `$str(${a}) + $str(${b}) + String(${v} | 0)`);
    }
    // the parts are x11, x12, then x3 (n3)
    if ((m = /^Concatenate\.n(\d)(?:\.\w+)?$/.exec(name))) {
      const parts = (+m[1] === 3 ? ['x11', 'x12', 'x3'] : ['x11', 'x12', 'x13', 'x14']).slice(0, +m[1]).map(val);
      if (parts.includes(null)) return fail('stub:Concatenate-args');
      return set('x0', 'v', parts.map((p) => `$str(${p})`).join(' + '));
    }
    // ---- a string constant (number x9) stored into word N of the new cell in x0
    if ((m = /^StoreStringConstant\.n(\d+)\(x0\)$/.exec(name))) {
      const n = cnum('x9'), o = F.x0;
      if (n === null || !o || o.k !== 'rt') return fail('stub:StoreStringConstant-args');
      const f = this.fieldAt(8 * +m[1], o.shape);
      if (!f || f === 'internal') return fail('stub:StoreStringConstant-field');
      if (emitting) st(`${this.prop(usedLocal('x0'), f.name)} = ${this.strConst(n)};`);
      return;
    }
    // ---- a constant made at a site: the operand word after the call is its number (BuiltinCell / string)
    if ((m = /^CreateConstantAtSite\.(BuiltinCell|String|Key)\((x\d+)\)$/.exec(name))) {
      const n = this.curOperand;
      if (n === undefined) return fail('stub:CreateConstantAtSite-operand');
      if (m[1] === 'String') return set(m[2], 'v', this.strConst(n));
      if (m[1] === 'Key') { const e = this.keyConst(n); if (e === null) return fail('stub:CreateConstantAtSite-key'); return set(m[2], 'v', e); }
      const cell = this.cellName(n);
      if (!cell || (cell.kind !== 0 && cell.kind !== 3)) return fail('stub:CreateConstantAtSite-cell');
      return set(m[2], 'v', `$B(${JSON.stringify(cell.name)})`);
    }
    // ---- array literal of int32 elements (AOTStubsArrayLiterals.cpp: areInt32): x1..xN are raw int32
    if ((m = /^ArrayLiteralWithInt32\.n(\d+)(?:\.\w+)?$/.exec(name))) {
      const els = Array.from({ length: +m[1] }, (_, k) => { const r = 'x' + (k + 1), fe = F[r];
        if (fe && fe.k === 'c') return String(Number(BigInt.asIntN(32, fe.v)));
        if (fe && fe.k === 'rt' && fe.t !== 'v' && fe.t !== 'f') return `(${usedLocal(fe.alias || r)} | 0)`;
        return null; });
      if (els.includes(null)) return fail('stub:ArrayLiteralWithInt32-args');
      return set('x0', 'v', `[${els.join(', ')}]`);
    }
    // ---- array literal of double elements (areDouble): d0..dN-1 are the numbers (n <= 8: past that they
    // would not fit the argument registers)
    if ((m = /^ArrayLiteralWithDouble\.n(\d+)(?:\.\w+)?$/.exec(name)) && +m[1] <= 8) {
      const els = Array.from({ length: +m[1] }, (_, k) => { const r = 'd' + k, fe = F[r];
        if (fe && fe.k === 'c') return numText(f64bits(fe.v));
        if (fe && fe.k === 'rt' && fe.t === 'f') return usedLocal(fe.alias || r);
        return null; });
      if (els.includes(null)) return fail('stub:ArrayLiteralWithDouble-args');
      return set('x0', 'v', `[${els.join(', ')}]`);
    }
    // ---- typeof (AOTStubsValues.cpp): x0 -> the type string in x0
    if (name === 'TypeOf') { const v = val('x0'); if (v === null) return fail('stub:TypeOf-args'); return set('x0', 'v', `typeof ${v}`); }
    // ---- a new array the caller fills itself (v5 NewArrayWithLength: x9 = capacity << 8 | length, zeroed words
    // = holes, x0 = the array or 0 when the inline allocation fails; the caller then stores through its butterfly)
    // The AtSite variant uses x12 for the allocation profile and the same packed x9 for all indexing types.
    if (/^NewArrayWithLength(?:AtSite)?(?:\.(?:Contiguous|Int32|Double)(?:\.KeepsNoFPRs)?)?$/.test(name) && F.x9 && F.x9.k === 'c') {
      const len = Number(F.x9.v & ((1n << BigInt(this.desc.newArrayWithLength ? this.desc.newArrayWithLength.lengthBits : 8)) - 1n));
      return set('x0', 'v', `new Array(${len})`);
    }
    // ---- v5 NewArrayOfLength: x9 = the length (int32), x0 = an array of that many holes the caller fills through
    // its butterfly (2.1.339 f2334, an array map)
    if (name === 'NewArrayOfLength') {
      const fe = F.x9, n = fe && fe.k === 'c' ? String(Number(fe.v & 0xffffffffn)) : fe && fe.k === 'rt' ? `(${usedLocal(fe.alias || 'x9')} >>> 0)` : null;
      if (n === null) return fail('stub:NewArrayOfLength-args');
      return set('x0', 'v', `new Array(${n})`);
    }
    // ---- array literal: elements x1..xN -> x0
    if ((m = /^ArrayLiteral\.n(\d+)(?:\.\w+)?$/.exec(name))) {
      const els = Array.from({ length: +m[1] }, (_, k) => val('x' + (k + 1)));
      if (els.includes(null)) return fail('stub:ArrayLiteral-args');
      return set('x0', 'v', `[${els.join(', ')}]`);
    }
    // The native miss path materializes a layout method. The raised scope store already installed
    // that closure, so read the same function from the receiver.
    if (name === 'MakeClosureOfField.Plain.n2') {
      const fe = F.x9, obj = val('x2');
      if (fe?.k !== 'c' || obj === null) return fail('stub:MakeClosureOfField-args');
      const off = Number(fe.v >> 32n & 0xffffn), cid = Number(fe.v & 0xffffffffn);
      const method = this.methodSlot(F.x2?.shape, off);
      if (method?.at !== 'word' || method.closure !== cid) return fail('stub:MakeClosureOfField-layout');
      set('x0', 'v', `$materializedMethod(${obj}, ${JSON.stringify(method.name)})`);
      F0.x0.deferredMethod = true;
      return;
    }
    if ((m = /^NewSlimClosure(?:InFrame)?\.\w+\.n(\d+)(?:\.\w+)?$/.exec(name)) && +m[1] > 0) {
      const fe = F.x9; if (!fe || fe.k !== 'c') return fail('stub:NewSlimClosure-runtime');
      const caps = Array.from({ length: +m[1] }, (_, k) => val('x' + (k + 2)));
      if (caps.includes(null)) return fail('stub:NewSlimClosure-captures');
      const cid = this.closureId(Number(fe.v));
      if (emitting) this.noteCapShapes(cid, Array.from({ length: caps.length }, (_, k) => F['x' + (k + 2)]));
      return set('x0', 'v', `$closure(${cid}, [${caps.join(', ')}])`);
    }
    // a builtin closure (not the program's): known by its ClosureWords entry (descriptor builtinClosures)
    if ((m = /^NewClosure\.n(\d+)(?:\.\w+)?$/.exec(name))) {
      const fe = F.x9; if (!fe || fe.k !== 'c') return fail('stub:NewClosure-runtime');
      const bc = this.builtinClosure(Number(fe.v & 0x3fffffn)), ck = Number(fe.v & 0x3fffffn);
      const caps = Array.from({ length: +m[1] }, (_, k) => val('x' + (k + 2)));
      if (caps.includes(null)) return fail('stub:NewClosure-captures');
      // v5 (no records): a program closure made by the generic stub (x9 low 22 bits = its ClosureWords entry).
      // Its cell keeps the captures from word 5 (0x28; a slim closure's from word 2), so they sit at $c[3..]
      if (!bc && this.noRecords && this.closureEntry.has(ck)) return set('x0', 'v', `$closure(${ck}, [undefined, undefined, undefined${caps.map((c) => ', ' + c).join('')}])`);
      if (!bc) return fail('stub:NewClosure-unknown');
      if (bc.settle !== undefined && caps.length === 1) return set('x0', 'v', `$settler(${caps[0]}, ${bc.settle})`);
      return fail('stub:NewClosure-' + bc.name);
    }
    if (/^NewSlimClosure/.test(name)) {
      const fe = F.x9; if (!fe || fe.k !== 'c') return fail('stub:NewSlimClosure-runtime');
      // v5 keeps one body per capture count with no count in its name: it stores the captures from word 2 of the
      // new cell (`stp x2, x3, [x0, #0x10]`, `stur x2, [x0, #0x10]`; 2.1.339 f144's proxy handler), read back by
      // the closure's code at x10 + 16.. ($c[0..])
      const caps = name === 'NewSlimClosure' || name === 'NewSlimClosureInFrame' ? this.slimCaptures(target) : [];   // a named canary variant stores no captures here
      const cv = caps.map((r) => val(r));
      if (cv.includes(null)) return fail('stub:NewSlimClosure-captures');
      if (emitting) this.noteCapShapes(this.closureId(Number(fe.v)), caps.map((r) => F[r]));
      return set('x0', 'v', `$closure(${this.closureId(Number(fe.v))}${cv.length ? `, [${cv.join(', ')}]` : ''})`);
    }
    if (stubRule(this, name, { F, F0, val, set, fail, st, emitting, usedLocal, target })) return;
    if (inlineStubRule(this, name, { val, set, fail, target })) return;
    if (this.heap.stub({ name, F, F0, val, set, st, usedLocal, emitting })) return;   // rules-heap.mjs: value arithmetic stubs
    if (rtlibRule(this, name, { F, F0, val, set, fail, st, emitting, usedLocal })) return;   // rules-rtlib.mjs: the JS runtime library
    fail('stub:' + name.replace(/#\d+$/, '#N'));
    for (const r of ['x0', 'x1', 'd0']) F0[r] = RT('?');
  }

  /** the functions the runtime starts the program with, in order. A v5 image names its entry code in the header
   *  (descriptor header.entry); a canary image's module bodies (FunctionID 0 of each raised unit, in unit order:
   *  an ESM program keeps its modules as units, dependencies first) are its first ClosureWords entries */
  entryFunctions() {
    const h = this.desc.header.entry;
    if (h) { const o = this.img.u32(this.img.off + h), f = this.startSet.get(o);
      if (o && f !== undefined) {
        // a v5 image with module programs: the program starts the module whose program calls the entry
        // function; the roots are the bodies of the modules it starts (statically: every dependency)
        const mods = this.modulePrograms();
        let sm = this.opts.startModule;
        if (mods && (sm === undefined || sm === null)) { const mm = this.mainModule(); if (mm) { sm = mm.module; this.stats.mainModule = mm; } }
        if (mods) {
          // --start-module N: the runtime starts the module of the standalone graph's entry point ([x26+0x25a0] - 1,
          // filled at run time; header.entry can be another entry point's body: 2.1.339 names a preloaded script's)
          for (let n = 0; n < mods.n; n++) if (sm !== undefined && sm !== null ? n === sm : mods.prog(n).some(([op, arg]) => op === 2 && arg === f)) {
            this.startModule = n;
            const seen = new Set(), fns = [], walk = (m) => { if (seen.has(m)) return; seen.add(m); for (const [op, arg] of mods.prog(m)) { if (op === 1) walk(arg); else if (op === 2) fns.push(arg); } };
            walk(n); this.modulesUsed = seen;
            return fns;
          }
        }
        return [f];
      } }
    if (this.map && this.map.functions.length) {
      // a unit's body: its lowest id (ids are numbered across units: m1-cliversion's second module body is id 2)
      const low = new Map();
      for (const r of this.map.functions) if (r && !this.hostFns.has(r.index) && !this.hostModuleFns.has(r.index) && (!low.has(r.unit) || r.id < low.get(r.unit).id)) low.set(r.unit, r);
      const b = [...low.values()].filter((r) => r.role === 0 && r.kind === 'Body').sort((a, c) => a.unit - c.unit).map((r) => r.index);
      if (b.length) return b;
    }
    return [0];
  }

  /** module records (descriptor programTables.moduleRecords): [{path, flags}] in ModuleID order, or null */
  moduleRecords() {
    const mr = this.desc.programTables && this.desc.programTables.moduleRecords;
    const R = mr && programTable(this.img, mr.index), D = mr && programTable(this.img, mr.dirIndex);
    if (!R || !D || R.n < 2 || !this.text) return null;
    const img = this.img, n24 = (o) => img.data[o] | img.data[o + 1] << 8 | img.data[o + 2] << 16, str = (id) => { try { return this.text.string(id); } catch { return null; } };
    const dirs = [];
    const dir = (d) => { if (d === 0xffffff || d >= D.n) return ''; if (dirs[d] !== undefined) return dirs[d];
      dirs[d] = ''; const p = n24(D.at + 6 * d), nm = str(n24(D.at + 6 * d + 3)) || ''; return (dirs[d] = (p === 0xffffff ? '' : dir(p)) + nm); };
    const out = [];
    for (let k = 0; k < R.n - 1; k++) { const o = R.at + mr.size * k, d = n24(o + 4), nm = str(img.u32(o));
      out.push({ path: nm === null ? null : (d === 0xffffff ? '' : dir(d)) + nm, flags: img.u16(o + mr.flagsAt), kindAndRequire: img.data[o + mr.flagsAt + 2] }); }
    return out;
  }

  /** a module's exports (descriptor programTables.moduleRecords.exports: range `index` of 8-byte rows, the record's
   *  u24 at `at` = its first row, the next record's = the end). A row: u32 StringID | kind << 24 (0 a local
   *  binding, 1 a namespace, 2 a re-export, 3 a field), u32 SlotData (top byte the slot representation, 0x12 = a
   *  closure: low 24 bits its FunctionID; else a statics offset). Read from the canary's
   *  JSC::AOT::ModuleTable::exports / Modules::readExport / ProgramStatics::readVariable. -> [{name, kind, rep, slot,
   *  closure (ClosureWords number of a 0x12 row), static (the raised static's name of a local row)}] */
  moduleExports(m) {
    const mr = this.desc.programTables && this.desc.programTables.moduleRecords, ex = mr && mr.exports;
    const R = ex && programTable(this.img, mr.index), E = ex && programTable(this.img, ex.index);
    if (!R || !E || m + 1 >= R.n) return null;
    const img = this.img, n24 = (o) => img.data[o] | img.data[o + 1] << 8 | img.data[o + 2] << 16;
    const s = n24(R.at + mr.size * m + ex.at), e = n24(R.at + mr.size * (m + 1) + ex.at), out = [];
    const fb = this.functionIdBase(), sb = this.staticsBase();
    for (let j = s; j < e && j < E.n; j++) { const a = img.u32(E.at + 8 * j), b = img.u32(E.at + 8 * j + 4), rep = b >>> 24, slot = b & 0xffffff, kind = (a >>> 24) & 7;
      const x = { name: this.exportName(a & 0xffffff), kind, rep, slot };
      if (kind === 0 && rep === 0x12 && fb !== null && slot >= fb) x.closure = slot - fb;
      else if (kind === 0 && rep === 0 && sb !== null && slot < sb) { x.static = 'Sm' + (sb - slot).toString(16); const lz = this.lazyFunction(slot); if (lz !== null) x.lazy = lz; else { const w = this.staticFiller(sb - slot); if (w !== null) x.init = w; } }
      out.push(x); }
    return out;
  }
  /** an export row's name: a StringID (an identifier below endOfIdentifiers, a string word or a coded text past it) */
  exportName(id) {
    if (!this.text) return null;
    if (id < this.text.numbers.endOfIdentifiers) return this.keyOfIdentifier(id);
    const t = this.text.string(id); return t === null ? null : JSON.stringify(t);
  }
  /** FunctionID -> ClosureWords number: FunctionIDs count from the ProgramTables header word at
   *  programTables.functionIdBaseAt (canary ClosureTable::closure: id - [tables + 0x38] indexes range 34, one u16
   *  per ClosureWords entry; 2.1.339: base 274,680, 168,125 entries) */
  functionIdBase() {
    const pt = this.desc.programTables; if (!pt || typeof pt.functionIdBaseAt !== 'number') return null;
    const [a] = this.img.sections.ProgramTables, base = this.img.off + a;
    return this.img.u32(base) === pt.magic ? this.img.u32(base + pt.functionIdBaseAt) : null;
  }
  /** x26 - statics base = static offset 0 (canary ProgramStatics::readVariable / Instance::create: the statics end
   *  programTables.staticsBelow below the instance, rounded down by the statics size, the ProgramTables header word
   *  at staticsSizeAt, rounded up to 64 KiB; 2.1.339: 0x10c000 + 0x1b0000 = 0x2bc000, the fitted base) */
  staticsBase() {
    if (this._sbase !== undefined) return this._sbase;
    const pt = this.desc.programTables; let b = null;
    if (pt && typeof pt.staticsBelow === 'number') { const [a] = this.img.sections.ProgramTables, base = this.img.off + a;
      if (this.img.u32(base) === pt.magic) b = pt.staticsBelow + Math.floor((Math.max(this.img.u32(base + pt.staticsSizeAt), 1) + 0xffff) / 0x10000) * 0x10000; }
    return (this._sbase = b);
  }
  /** the function that fills a static below x26 (`sub xT, x26, #hi, lsl #12; str xV, [xT, #lo]`) when it is the
   *  only one that does and nothing calls it directly (staticFiller): a chunk's initializer that the module that owns the chunk
   *  runs (2.1.339: module 4676 has an export table and no program; f2166 makes its exported Set, which the import()
   *  of the chunk reads from the namespace). Null otherwise. The whole code is scanned once */
  staticFiller(off) {
    if (!this._stw) {
      const M = new Map(), img = this.img, S = this.starts, called = new Set(); let fi = 0;
      for (let a = 0; a + 8 <= img.codeSize; a += 4) {
        const w = img.word(a);
        if ((w & 0xfc000000) >>> 0 === 0x94000000) { const t = a + (((w << 6) >> 6) * 4); if (this.startSet.has(t)) called.add(this.startSet.get(t)); continue; }
        if (((w & 0xffc003e0) >>> 0) !== 0xd1400340) continue;   // sub xT, x26, #imm, lsl #12
        const rt = w & 31, hi = ((w >>> 10) & 0xfff) * 4096;
        for (let k = 1; k <= 2; k++) {
          const n = img.word(a + 4 * k);
          if (((n & 0xffc00000) >>> 0) === 0xf9000000 && ((n >>> 5) & 31) === rt) {   // str xV, [xT, #lo]
            while (fi + 1 < S.length && S[fi + 1] <= a) fi++;
            const o = hi - ((n >>> 10) & 0xfff) * 8, e = M.get(o);
            if (e === undefined) M.set(o, fi); else if (e !== fi) M.set(o, -1);
            break;
          }
          if ((n & 31) === rt) break;
        }
      }
      this._stw = { M, called };
    }
    const g = this._stw.M.get(off);
    return g === undefined || g < 0 || this._stw.called.has(g) || this.hostFns.has(g) ? null : g;
  }
  /** a static holding a function declaration made on its first read (range programTables.lazyFunctions: sorted
   *  8-byte rows u32 SlotData, u32 FunctionID; ProgramStatics::readVariable on an empty slot) -> ClosureWords number */
  lazyFunction(slot) {
    const pt = this.desc.programTables, r = pt && programTable(this.img, pt.lazyFunctions), fb = this.functionIdBase();
    if (!r || fb === null) return null;
    for (let k = 0; k < r.n; k++) if ((this.img.u32(r.at + 8 * k) & 0xffffff) === slot) { const f = this.img.u32(r.at + 8 * k + 4); return f >= fb ? f - fb : null; }
    return null;
  }
  /** a static's value before any code runs (descriptor programTables.staticsInit: rows of u32 first slot index,
   *  u32 count, u64 value; a slot no row covers is 0): a module's `var x;` is a run of undefined (canary-built
   *  `var hook; hook?.()` compares the slot with 10, and no code stores it). JS text for the value; immediates as
   *  their JS values, any other word stays 0 (typed slots' empty words; their readers have not needed them) */
  staticStart(name) {
    const m = /^Sm([0-9a-f]+)$/.exec(name), sb = m && this.staticsBase();
    if (!m || sb === null || sb === undefined) return '0';
    if (!this._sinit) { const pt = this.desc.programTables, r = pt && pt.staticsInit !== undefined ? programTable(this.img, pt.staticsInit) : null, rows = [];
      if (r) for (let k = 0; k < r.n; k++) rows.push([this.img.u32(r.at + 16 * k), this.img.u32(r.at + 16 * k + 4), this.img.u32(r.at + 16 * k + 8), this.img.u32(r.at + 16 * k + 12)]);
      this._sinit = rows; }
    const slot = sb - parseInt(m[1], 16); if (slot % 8) return '0';
    const i = slot / 8;
    for (const [a, n, lo, hi] of this._sinit) if (i >= a && i < a + n) return hi ? '0' : lo === 10 ? 'undefined' : lo === 2 ? 'null' : lo === 6 ? 'false' : lo === 7 ? 'true' : '0';
    return '0';
  }
  /** the closures a module's namespace hands out (ClosureWords numbers) */
  namespaceClosures(m) { return (this.moduleExports(m) || []).flatMap((x) => [x.closure, x.lazy]).filter((k) => k !== undefined && this.closureEntry.has(k)); }
  /** the static initializers a module's namespace runs (staticFiller), function indices */
  namespaceInits(m) { return (this.moduleExports(m) || []).map((x) => x.init).filter((g) => g !== undefined); }
  /** a module's namespace as runtime rows [name, getter]: a closure export is its closure, a local binding its
   *  static (a lazily made function declaration made on the first read); anything else (a re-export, a namespace)
   *  is not modelled yet and falls back when read. Statics it names are added to this.statics */
  namespaceRows(m) {
    const ex = this.moduleExports(m); if (!ex) return null;
    const val = (x) => {
      if (x.closure !== undefined && this.closureEntry.has(x.closure)) return `$closure(${x.closure})`;
      if (x.static) {
        this.statics.add(x.static);
        const slot = '$S.' + x.static;
        if (x.init !== undefined && this.raisedSet && this.raisedSet.has(x.init)) return `(${slot} === 0 || ${slot} === undefined ? (f${x.init}(), ${slot}) : ${slot})`;
        if (x.lazy !== undefined && this.closureEntry.has(x.lazy)) return `(${slot} === 0 ? (${slot} = $closure(${x.lazy})) : ${slot})`;
        return slot;
      }
      return `$fb(${JSON.stringify(`namespace export ${x.name} of module ${m} (kind ${x.kind}, slot ${x.rep.toString(16)}:${x.slot.toString(16)})`)})`; };
    // [name, () => value]: a closure is made once, on the first read; a static is read each time (a live binding)
    return `[${ex.filter((x) => x.name !== null).map((x) => `[${x.name}, () => ${val(x)}, ${x.static ? 1 : 0}]`).join(', ')}]`;
  }

  /** the program's main module: the runtime starts the module of the standalone graph's entry record, which is
   *  named after the outfile (/$bunfs/root/<out>) while every other entry point keeps its source path. So the main
   *  module is the entry-point module whose path is no graph record; with no graph, the entry point that is also
   *  linked with the entry point (v5 flag). Returns {module, path, by} or null */
  mainModule() {
    const mr = this.desc.programTables && this.desc.programTables.moduleRecords, recs = mr && this.moduleRecords();
    if (!recs) return null;
    const eps = recs.map((r, k) => ({ ...r, module: k })).filter((r) => r.flags & (1 << mr.entryPointBit) && r.path && /\.[cm]?[jt]sx?$/.test(r.path));
    if (!eps.length) return null;
    if (eps.length === 1) return { module: eps[0].module, path: eps[0].path, by: 'only entry point' };
    let graph = null;
    try { graph = bunfsTable(Buffer.from(this.img.data.buffer, this.img.data.byteOffset, this.img.data.byteLength)); } catch { graph = null; }
    if (graph && graph.files.length) {
      const names = new Set(graph.files.map((f) => f.name));
      const left = eps.filter((r) => !names.has(r.path));
      if (left.length === 1) return { module: left[0].module, path: left[0].path, by: 'not a graph record' };
    }
    const linked = eps.filter((r) => r.flags & (1 << mr.linkedWithEntryBit));
    if (linked.length === 1) return { module: linked[0].module, path: linked[0].path, by: 'linked with the entry point' };
    return null;
  }

  /** v5 module programs (descriptor programTables.modules): {n, prog(m) -> [[op, arg, flag], ...]}, or null */
  modulePrograms() {
    const md = this.desc.programTables && this.desc.programTables.modules;
    const idx = md && programTable(this.img, md.indexIndex), ins = md && programTable(this.img, md.programIndex);
    if (!idx || !ins || !idx.n || !ins.n) return null;
    const img = this.img;
    return { n: idx.n, prog: (m) => { const out = []; let k = img.u32(idx.at + 4 * m);
      for (let j = 0; k < ins.n && j < 1 << 16; j++, k++) { const w = img.u32(ins.at + 4 * k), op = w & 15, arg = w >>> 5;
        if (op === 0 || (op === 4 && j > 0)) break;   // 0: no program; the next module's begin
        out.push([op, arg, (w >>> 4) & 1]); if (op === 9 || op === 8) break; }
      return out; } };
  }

  program(entries = this.entryFunctions()) {
    const entry = entries[0];
    this.summaries();
    if (this.opts.sample) {   // statistics only: every k-th function, nothing emitted
      // RAISE_FNS=a,b,c: only those function indices (with --sample; debugging)
      const only = ENV.RAISE_FNS ? new Set(ENV.RAISE_FNS.split(',').map(Number)) : null;
      for (let f = 0; f < this.starts.length; f += this.opts.sample) { if (only && !only.has(f)) continue;
        if (this.hostFns.has(f)) { this.stats.hostBuiltins = (this.stats.hostBuiltins || 0) + 1; continue; } try { this.raiseFunction(f); } catch (e) { this.stats.functions++; const k = 'crash:' + String(e.message).slice(0, 40); this.stats.fallbacks[k] = (this.stats.fallbacks[k] || 0) + 1; } }
      this.stats.perFn = [...this.functionStats.values()];
      return '';
    }
    const srcOf = new Map();
    // the functions a raised body refers to: direct calls f<N>() and closures $closure(N[, captures])
    // a module a function requires ($startModule(N)): its program's bodies, and its dependencies', are raised
    // and the programs emitted ($MODS)
    const modFns = (n) => { const mods = this.modulePrograms(), out = []; if (!mods) return out;
      const seen = this.modulesUsed || (this.modulesUsed = new Set()), walk = (m) => { if (seen.has(m) || m >= mods.n) return; seen.add(m); for (const [op, arg] of mods.prog(m)) { if (op === 1) walk(arg); else if (op === 2) out.push(arg); } };
      walk(n); return out; };
    // a module started by import() runs only when that code runs: its bodies are raised after every function the
    // eager references reach (lazyRefsOf), so a --budget raise spends its time on the path that runs first
    const lazyRefsOf = (src) => [...src.matchAll(/\$import(?:Module|Ran)\((\d+)\)/g)].flatMap((m) => modFns(+m[1]).concat(this.namespaceClosures(+m[1]).map((k) => this.closureEntry.get(k)), this.namespaceInits(+m[1])));
    const refsOf = (src) => [...src.matchAll(/\$startModule\((\d+)\);/g)].flatMap((m) => modFns(+m[1])).concat([...src.matchAll(/\bf(\d+)\(\)/g)].map((m) => +m[1])).concat([...src.matchAll(/\$closureT?\((\d+)[,)]/g)].map((m) => this.closureEntry.get(+m[1])).filter((g) => g !== undefined))
      .concat([...src.matchAll(/\$namespace\((\d+)\)/g)].flatMap(([, id]) => this.namespaceClosures(+id).map((k) => this.closureEntry.get(k)).concat(this.namespaceInits(+id))))
      // a class's constructor and members ($MT: installed by $newClass)
      .concat([...src.matchAll(/\$newClass\((\d+),/g)].flatMap((m) => { const ci = this.classInfo(+m[1]); if (!ci) return [];
        for (const u of new Set([ci.unit, ...ci.members.map((q) => q.unit)])) if (u !== undefined) this.closureTable(u);
        return [ci.ctorId, ...ci.members.map((q) => q.id)].filter((id) => id !== undefined).map((id) => this.closureEntry.get(id)).filter((g) => g !== undefined); }));
    // Replacing a function's source keeps its position in the output. Reinserting
    // its statistics keeps the most recent raise order for subsequent analysis.
    const reraise = (f) => {
      const S = this.stats, old = this.functionStats.get(f);
      if (old) { this.functionStats.delete(f); S.functions--; S.insIn -= old.insIn; S.opsOut -= old.opsOut;
        if (!Object.keys(old.fallbacks).length) S.raised--;
        for (const k of Object.keys(old.fallbacks)) { const key = k.replace(/@.*$/, ''); if (!--S.fallbacks[key]) delete S.fallbacks[key]; } }
      let src; try { src = this.raiseFunction(f); } catch (e) { src = `  function f${f}() { $fb(${JSON.stringify('raiser crash in f' + f)}); }\n`; }
      srcOf.set(f, src);
    };
    const t0 = Date.now(), O = this.opts, progress = (msg) => { if (O.progress) process.stderr.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}\n`); };
    // a function past RAISE_MAX_INS instructions (default 100,000) is left to the runtime fallback: 2.1.339 f191478
    // (187,706 instructions) overflowed the raiser's stack after 180 s of a 300 s budget
    const maxIns = +(ENV.RAISE_MAX_INS || 100000);
    const raiseOne = (f) => {
      if ((this.img.functionEnd(f) - this.starts[f]) / 4 > maxIns) { progress(`f${f} too large (${(this.img.functionEnd(f) - this.starts[f]) / 4} instructions)`); this.stats.fallbacks['size:too-large'] = (this.stats.fallbacks['size:too-large'] || 0) + 1; return `  function f${f}() { $fb(${JSON.stringify('too large to raise: f' + f)}); }\n`; }
      const t1 = Date.now(), src = this.raiseFunction(f), p = this.functionStats.get(f);
      progress(`f${f} #${srcOf.size + 1} ins ${p.insIn} ${Date.now() - t1}ms${Object.keys(p.fallbacks).length ? ' fb ' + Object.keys(p.fallbacks).join(',') : ''}`);
      return src;
    };
    if (O.reach) {
      // reach-limited: breadth-first from the entry (and --reach extras) along direct calls and closures, up to
      // --reach-max functions or --budget seconds; every other function is left to the runtime fallback
      // (a body that throws "raise fallback: unraised fN": rerun with --reach N to add it)
      const roots = [...entries, ...O.reach.filter((g) => !entries.includes(g))], seenQ = new Set(roots), queue = [...roots], lazyQ = [];
      // --reach-hot FILE: the functions an earlier run of a raised program entered (BUNAOT_PROFILE=FILE, one
      // number per line; cN = a call of closure N that was not raised) are raised first, ahead of the breadth-first
      // order, so a short --budget covers the path the program takes; what they refer to follows in the usual order
      const hotQ = [];
      if (O.reachHot) { let txt = ''; try { txt = fs.readFileSync(O.reachHot, 'utf8'); } catch (e) { progress(`--reach-hot: ${e.message}`); }
        const listed = new Set();
        for (const t of txt.split(/\s+/)) { const g = t[0] === 'c' ? this.closureEntry.get(+t.slice(1)) ?? -1 : +t; if (t && Number.isInteger(g) && g >= 0 && g < this.starts.length) listed.add(g); if (t && Number.isInteger(g) && g >= 0 && g < this.starts.length && !seenQ.has(g)) { seenQ.add(g); hotQ.push(g); } }
        progress(`--reach-hot: ${hotQ.length} functions first`);
        // the entries themselves before them: a profiled entry was skipped above (already seen), and a budget
        // spent on the profile never reached it in the breadth-first queue (r21 j5 / j6 under load: unraised f6)
        // (not with --reach-max: a short list asks for its own functions)
        if (hotQ.length && !O.reachMax) hotQ.unshift(...roots);
        else if (O.reachMax) hotQ.unshift(...roots.filter((g) => listed.has(g)));   // a listed entry is raised too
      }
      const enqueue = (src) => { for (const g of refsOf(src)) if (!seenQ.has(g)) { seenQ.add(g); queue.push(g); }
        for (const g of lazyRefsOf(src)) if (!seenQ.has(g)) lazyQ.push(g); };
      const max = O.reachMax || Infinity, budget = O.budget ? O.budget * 1000 : Infinity;
      let stop = null;
      // what a hot function refers to, the modules it imports included (it ran, so its import() calls likely did
      // too), comes next: one step out from the path that ran, ahead of the rest of the breadth-first order
      const warmQ = [], hotSet = new Set(hotQ), warmSeen = new Set();
      // (the bodies of every module it starts or imports, also those an earlier function's walk already queued)
      const modFnsAll = (n) => { const mods = this.modulePrograms(), out = [], seen = new Set(); if (!mods) return out;
        const walk = (m) => { if (seen.has(m) || m >= mods.n) return; seen.add(m); for (const [op, arg] of mods.prog(m)) { if (op === 1) walk(arg); else if (op === 2) out.push(arg); } };
        walk(n); return out; };
      const warmRefs = (src) => [...refsOf(src), ...lazyRefsOf(src), ...[...src.matchAll(/\$(?:startModule|importModule)\((\d+)\)/g)].flatMap((m) => modFnsAll(+m[1]))];
      const bfs = () => { while (hotQ.length || warmQ.length || queue.length || lazyQ.length) {
        if (srcOf.size >= max) { stop = 'reach-max'; break; }
        if (Date.now() - t0 > budget) { stop = 'budget'; break; }
        if (!queue.length && !hotQ.length && !warmQ.length) { const g = lazyQ.shift(); if (!seenQ.has(g)) { seenQ.add(g); queue.push(g); } continue; }
        const f = hotQ.length ? hotQ.shift() : warmQ.length ? warmQ.shift() : queue.shift();
        if (srcOf.has(f)) continue;   // queued twice (warm, then in the breadth-first order)
        if (this.hostModuleFns.has(f) || this.hostFns.has(f)) continue;
        let src;
        try { src = raiseOne(f); } catch (e) { progress(`f${f} crash ${e.message}`); const k = 'crash:' + String(e.message).slice(0, 40); this.stats.fallbacks[k] = (this.stats.fallbacks[k] || 0) + 1; src = `  function f${f}() { $fb(${JSON.stringify('raiser crash in f' + f)}); }\n`; }
        srcOf.set(f, src);
        if (hotSet.has(f)) for (const g of warmRefs(src)) if (g !== undefined && !srcOf.has(g) && !warmSeen.has(g)) { seenQ.add(g); warmSeen.add(g); warmQ.push(g); }
        enqueue(src);
      } };
      bfs();
      // RAISE_MAX_PASSES=1: the cross-function passes also after a --reach-max stop (one function's body as it
      // comes out of a whole raise, from a short list)
      if (stop === 'reach-max' && ENV.RAISE_MAX_PASSES) for (let pass = 2; pass <= 4; pass++) { const dirty = [...srcOf.keys()].filter((f) => this.factsChanged(f)); if (!dirty.length) break; for (const f of dirty) reraise(f); }
      // again over the same functions: facts a later function supplied (return and static-slot shapes, captured
      // scope cells) reach the functions raised before it, as in a whole-image raise; what the new bodies refer
      // to that the first pass did not is raised next, until nothing new turns up
      // incremental (default): only the bodies whose recorded cross-function facts changed (RAISE_FULL_PASSES=1: all)
      for (let pass = 2; !stop && srcOf.size > 1 && O.reachPasses !== 1 && !ENV.RAISE_FULL_PASSES && pass <= 12; pass++) {
        const order = [...srcOf.keys()], dirty = order.filter((f) => this.factsChanged(f));
        for (const f of dirty) { reraise(f); enqueue(srcOf.get(f)); }
        progress(`pass ${pass}: ${dirty.length} of ${order.length} functions again, ${queue.length} new`);
        if (!dirty.length && !queue.length && !lazyQ.length) break;
        bfs();
      }
      for (let pass = 2; !stop && srcOf.size > 1 && O.reachPasses !== 1 && ENV.RAISE_FULL_PASSES && pass <= 6; pass++) {
        const order = [...srcOf.keys()];
        Object.assign(this.stats, { insIn: 0, opsOut: 0, functions: 0, raised: 0, fallbacks: {}, structured: 0 });
        this.functionStats.clear(); srcOf.clear();
        for (const f of order) { let src; try { src = this.raiseFunction(f); } catch (e) { src = `  function f${f}() { $fb(${JSON.stringify('raiser crash in f' + f)}); }\n`; } srcOf.set(f, src);
          enqueue(src); }
        progress(`pass ${pass}: ${order.length} functions, ${queue.length} new`);
        if (!queue.length && !lazyQ.length) break;
        bfs();
      }
      if (stop) progress(`stopped (${stop}): ${srcOf.size} raised, ${queue.length} queued`);
      this.stats.reachStop = stop; this.stats.reachQueued = queue.length;
      // a budget stop skips the passes above: raise once more the functions that fell back, which now see the
      // facts the functions raised after them supplied (a static's shape stored later in program order)
      if (stop === 'budget' && O.reachPasses !== 1) {
        const again = [...this.functionStats.values()].filter((p) => Object.keys(p.fallbacks).some((k) => /^mem:heap/.test(k)) && srcOf.has(p.f)).map((p) => p.f);
        // in raise order (nearest the entry first), for at most a third of the budget
        // first those whose recorded cross-function facts changed, then the rest (not every fact a body reads is
        // recorded); the profiled (hot) ones first in each
        const ch = new Set(again.filter((f) => this.factsChanged(f))), by = (p) => again.filter((f) => p(f));
        const order = [...by((f) => ch.has(f) && hotSet.has(f)), ...by((f) => ch.has(f) && !hotSet.has(f)), ...by((f) => !ch.has(f) && hotSet.has(f)), ...by((f) => !ch.has(f) && !hotSet.has(f))];
        again.length = 0; again.push(...order);
        const until = Date.now() + 1000 * (O.budget || 300) / 3;
        let n = 0;
        const fresh = [], freshSeen = new Set(), addFresh = (src, f) => { for (const g of [...refsOf(src), ...(hotSet.has(f) ? lazyRefsOf(src) : [])]) if (g !== undefined && !srcOf.has(g) && !freshSeen.has(g)) { freshSeen.add(g); fresh.push(g); } };
        for (const f of again) { if (Date.now() > until) break; reraise(f); n++; addFresh(srcOf.get(f), f); }
        progress(`budget pass: ${n} of ${again.length} functions again`);
        // what a body raised again refers to that nothing raised yet (a closure made past a store that fell back
        // the first time): raise those, and what they refer to, for at most a tenth of the budget
        const until2 = Date.now() + 1000 * (O.budget || 300) / 10;
        let k = 0;
        while (fresh.length && Date.now() < until2) {
          const g = fresh.shift();
          if (srcOf.has(g) || this.hostModuleFns.has(g) || this.hostFns.has(g)) continue;
          let src; try { src = raiseOne(g); } catch (e) { src = `  function f${g}() { $fb(${JSON.stringify('raiser crash in f' + g)}); }\n`; }
          srcOf.set(g, src); seenQ.add(g); k++; addFresh(src);
        }
        progress(`budget pass: ${k} new functions it refers to (${fresh.length} left)`);
        // the profiled functions whose callees' facts the two steps above changed (a return shape from a callee
        // raised only now, 2.1.339 f1638 -> f1637): once more, for at most a tenth of the budget
        const until3 = Date.now() + 1000 * (O.budget || 300) / 10;
        let h = 0;
        for (let round = 0, more = true; more && round < 4 && Date.now() < until3; round++) {
          more = false;
          for (const f of srcOf.keys()) { if (Date.now() > until3) break; if (hotSet.has(f) && this.factsChanged(f)) { reraise(f); h++; more = true; } }
        }
        progress(`budget pass: ${h} profiled functions again`);
      }
    } else for (let f = 0; f < this.starts.length; f++) {
      if (this.hostModuleFns.has(f)) { this.stats.hostModules = (this.stats.hostModules || 0) + 1; continue; }   // the host's Node layer
      if (this.hostFns.has(f)) { this.stats.hostBuiltins = (this.stats.hostBuiltins || 0) + 1; continue; }   // runs as the host's builtin
      const src = raiseOne(f);
      srcOf.set(f, src);
    }
    // a closure raised before the function that makes it (its captured scope cell's shape was not known yet): again
    for (const f of [...this.capAsked]) {
      const pre = this.capKeyOf(f, '');
      if (!pre || ![...this.capShapes.keys()].some((k) => k.startsWith(pre))) continue;
      reraise(f);
    }
    // functions reachable from the entry (direct calls f<N>(), closures $closure(N) -> their generic entry)
    const seen = new Set(entries), work = [...entries];
    while (work.length) {
      const src = srcOf.get(work.pop()) || '';
      const next = refsOf(src).concat(lazyRefsOf(src));
      for (const g of next) if (!seen.has(g) && srcOf.has(g)) { seen.add(g); work.push(g); }
    }
    this.stats.reach = seen.size;
    this.reachSet = seen;
    this.stats.perFn = [...this.functionStats.values()];
    this.stats.reachOk = this.stats.perFn.filter((p) => seen.has(p.f) && !Object.keys(p.fallbacks).length).length;
    this.stats.reachFallbacks = {};
    for (const p of this.stats.perFn) if (seen.has(p.f)) for (const k of Object.keys(p.fallbacks)) { const key = k.replace(/@.*$/, ''); this.stats.reachFallbacks[key] = (this.stats.reachFallbacks[key] || 0) + 1; }
    // classes the program makes (NewClass): constructor entry and members, installed by $newClass
    const mt = [];
    for (const cls of this.newClasses || []) {
      const ci = this.classInfo(cls);
      if (!ci) continue;
      if (ci.unit !== undefined) this.closureTable(ci.unit);
      const ms = ci.members.filter((m) => m.id !== undefined).map((m) => { if (this.closureTable(m.unit)) { /* fills closureEntry */ } const k = this.keyExpr(m.nameId); return k === null ? null : `[${k}, ${m.flags & 3}, ${m.isStatic ? 1 : 0}, ${m.id}]`; }).filter((x) => x !== null);
      mt.push(`${cls}: [${ci.ctorId ?? -1}, [${ms.join(', ')}]]`);
    }
    if (O.reach) {   // referenced but not raised: a body that says so
      const want = new Set([...srcOf.values()].flatMap(refsOf));
      for (const [, g] of this.closureEntry) if (srcOf.has(g)) want.add(g);
      for (const g of want) if (!srcOf.has(g)) srcOf.set(g, `  function f${g}() { $fb("unraised f${g}"); }\n`);
    }
    const fns = [...srcOf.values()];
    const closures = [...this.closureEntry].filter(([, g]) => !O.reach || srcOf.has(g)).map(([n, g]) => `${n}: f${g}`).join(', ');
    // import() namespaces first: their rows name statics
    this.raisedSet = srcOf;   // namespaceRows: a static initializer is called only when it was raised
    const nsRows = this.nsUsed ? [...this.nsUsed].map((m) => [m, this.namespaceRows(m)]).filter(([, r]) => r !== null).map(([m, r]) => `${m}: () => ${r}`).join(', ') : '';
    // named imports of Node builtins: statics the loader fills (builtinImportStatics)
    const bis = this.statics.size ? this.builtinImports() : null;
    const statics = [...this.statics].map((s) => { const m = /^Sm([0-9a-f]+)$/.exec(s), b = m && bis ? bis.get(-parseInt(m[1], 16)) : null;
      return b ? `${s}: $imp(${JSON.stringify('node:' + b.module)}, ${JSON.stringify(b.name)})` : `${s}: ${this.staticStart(s)}`; });
    this.stats.staticSlots = statics.length;
    // The static store uses one binding. QuickJS still limits function declarations, so overflow functions
    // go into $O before the closure table reads them. Their call sites and table entries use the same array.
    const FN_SCOPE = +ENV.RAISE_FN_SCOPE || 60000;
    let srcs = O.reach ? fns.map((t) => t.replace(/^(  (?:async )?function f(\d+)\(\) \{)/, '$1 if ($PF) $PF($2);')) : fns;
    // keep-going (AOT_KEEP_GOING=1 at run time, a measuring mode): every body in a try whose catch takes a
    // fallback ($kgc records it and the function returns undefined); with the mode off the catch rethrows, so
    // the program behaves as without it (RAISE_KG=0: no wrapper)
    if (ENV.RAISE_KG !== '0') srcs = srcs.map((t) => { const m = /^  (?:async )?function f(\d+)\(\) \{(?: if \(\$PF\) \$PF\(\d+\);)?/.exec(t);
      return m ? m[0] + ' try {' + t.slice(m[0].length).replace(/\}\n?$/, `} catch ($e) { return $kgc(${m[1]}, $e); } }\n`) : t; });
    const ovSet = new Set();
    let overflow = [];
    if (srcs.length > FN_SCOPE) {
      overflow = srcs.slice(FN_SCOPE).map((t) => t.replace(/^  (async )?function f(\d+)\(/, (m, as, n) => { ovSet.add(n); return `  $O[${n}] = ${as || ''}function f${n}(`; }));
      srcs = srcs.slice(0, FN_SCOPE);
    }
    const ovFix = (t) => (ovSet.size ? t.replace(/(?<!function )\bf(\d+)\(\)/g, (m, n) => (ovSet.has(n) ? `$O[${n}]()` : m)).replace(/(\d+): f(\d+)\b/g, (m, k, n) => (ovSet.has(n) ? `${k}: $O[${n}]` : m)) : t);
    if (ovSet.size) { srcs = srcs.map(ovFix); overflow = overflow.map(ovFix); this.stats.fnArray = ovSet.size; }
    const cw = this.img.sections.ClosureWords;
    const codeWords = cw && fns.some((src) => src.includes('$codeIdentity(')) ?
      Array.from({ length: cw[1] / 8 }, (_, n) => this.img.u32(this.img.off + cw[0] + n * 8 + 4)) : [];
    return `"use strict";
// raised by tools/bun-aot/raise.mjs
${this.opts.lib ? '' : '('}function () {
${ovSet.size ? '  const $O = [];\n' : ''}${overflow.join('')}  const K = ${JSON.stringify(this.K)};
${this.heap.prelude()}${typedArrayPrelude}  const G = {};
  const $glob = globalThis;
  // host intrinsics with no global path, named as Bun's builtin table names them (%X%.prototype...)
  const $itp = (it) => ({ prototype: Object.getPrototypeOf(it) });
  // Bun's prelude/iterator-consumers.ts: open = the iterator (undefined when not iterable), way = undefined
  // (step with a generic next() call)
  const $iterc = { openIterator() { const f = this == null ? undefined : this[Symbol.iterator]; return typeof f === "function" ? f.call(this) : undefined; },
    wayToStepIterator() { return undefined; }, stepIteratorInWay() { $fb("stepIteratorInWay"); },
    stepIterator() { const r = this.next(); return r.done ? $VM.iterationDone : r.value; } };
  // Bun's prelude/written-lists.ts (x0 = this = the length): a checked array length (RangeError otherwise) and
  // a fresh array of that many copies of a value
  const $alen = (n) => { n = Number(n); if (!(n >= 0 && n <= 0xffffffff && Math.floor(n) === n)) throw new RangeError("Invalid array length"); return n; };
  const $wlists = { checkedArrayLength() { return $alen(this); }, filledArray(v) { return new Array($alen(this)).fill(v); } };
  const $VM = { iterationDone: Symbol("iteration done") };
  const $intr = { "%ArrayIterator%": () => $itp([][Symbol.iterator]()), "%StringIterator%": () => $itp(""[Symbol.iterator]()),
    "%MapIterator%": () => $itp(new Map()[Symbol.iterator]()), "%SetIterator%": () => $itp(new Set()[Symbol.iterator]()),
    "%RegExpStringIterator%": () => $itp("".matchAll(/a/g)), "%Generator%": () => Object.getPrototypeOf(function* () {}),
    "%AsyncGenerator%": () => Object.getPrototypeOf(async function* () {}), "%GeneratorFunction%": () => Object.getPrototypeOf(function* () {}).constructor,
    "%IteratorConsumers%": () => $iterc, "%WrittenLists%": () => $wlists,
    "%AsyncFunction%": () => Object.getPrototypeOf(async function () {}).constructor, "%TypedArray%": () => Object.getPrototypeOf(Uint8Array) };
  // @module.name: an export of the host's Node layer (claude-qjs: hosts/ios/ClaudeHost/js/node.js; node: its own modules)
  const $mod = (m) => { const r = typeof require === "function" ? require : $glob.require; if (!r) $fb("host module " + m + " (no require on this host)"); return r(m); };
  // a typed array's mode byte as the compiled code tests it: 0 = a fast, attached typed array
  const $taMode = (o) => (ArrayBuffer.isView(o) && !(o instanceof DataView) ? 0 : 7);
  // a named import of a Node builtin module (the loader fills its static before any code runs)
  // A standalone executable's embedded files sit under /$bunfs/: node:fs / node:fs/promises functions see such paths
  // under BUNAOT_BUNFS (tools/bun-aot/bunfs.mjs extracts them) when the host names that directory
  const $bunfs = (typeof process === "object" && process.env && process.env.BUNAOT_BUNFS) || $glob.__bunAotBunfs || null;
  const $bfp = (p) => (typeof p === "string" && p.startsWith("/$bunfs/") ? $bunfs + p.slice(7) : p);
  const $imp = (m, n) => { let v; try { v = $mod(m)[n]; } catch (e) { return undefined; }
    if (!($bunfs && typeof v === "function" && (m === "node:fs" || m === "node:fs/promises"))) return v;
    // (the wrapper keeps the function's own properties, wrapped the same way: fs.realpath.native)
    const w = function (...a) { return v.apply(this, a.map($bfp)); };
    for (const k of Object.keys(v)) { const q = v[k]; w[k] = typeof q === "function" ? function (...a) { return q.apply(this, a.map($bfp)); } : q; }
    return w; };
  // import.meta of module n (ModuleBuiltinCell %ImportMeta%): a compiled program's modules live under /$bunfs/root;
  // Bun's import.meta.require is the host's require
  // a v5 image names no module files, so the file is module-n.js unless the host supplies __bunAotImportMeta(n)
  const $metas = new Map(), $importMeta = (n) => { if ($metas.has(n)) return $metas.get(n);
    const hm = typeof $glob.__bunAotImportMeta === "function" ? $glob.__bunAotImportMeta(n) : null, dir = "/$bunfs/root", file = "module-" + n + ".js";
    const m = hm || { dir, dirname: dir, file, filename: dir + "/" + file, path: dir + "/" + file, url: "file://" + dir + "/" + file,
      main: n === ${this.startModule !== undefined ? this.startModule : 0}, env: typeof process === "object" ? process.env : {}, resolve: (s) => s,
      require: (s) => $mod(s) };
    $metas.set(n, m); return m; };
  // with a host runtime loaded (tools/bun-aot/runtime/bunhost.js) every builtin-table name goes through it
  const $H = $glob.__bunAotHost;
  const $symt = new Map(), $sym = (n, d) => { let v = $symt.get(n); if (v === undefined) $symt.set(n, v = Symbol(d)); return v; };
  const $B = (path) => { const ps = path.split("."); if ($H && !(ps[0] in $intr)) return $H.resolve(path); let v = ps[0][0] === "%" ? $intr[ps.shift()]() : ps[0][0] === "@" ? $mod(ps.shift().slice(1)) : $glob; for (const p of ps) v = v[p]; return v; };
  // a fallback is not a JS exception of the program: a raised catch must not take it ($inTry)
  const $swc = (M, v, d) => (typeof v === "string" && Object.prototype.hasOwnProperty.call(M, v) ? M[v] : d);
  // BUNAOT_PROFILE=FILE: the raised functions this run entered, one number per line, and cN for a call of closure
  // N that was not raised (raise.mjs --reach-hot FILE)
  const $PFfile = typeof process === "object" && process.env ? process.env.BUNAOT_PROFILE : undefined, $PFs = new Set();
  const $PFsave = () => { if ($PFfile) try { $mod("fs").writeFileSync($PFfile, [...$PFs].join("\\n") + "\\n"); } catch {} };
  const $PF = $PFfile ? (n) => { if (!$PFs.has(n)) { $PFs.add(n); if (($PFs.size & 1023) === 0) $PFsave(); } } : null;
  if ($PF) try { process.on("exit", $PFsave); } catch {}
  const $fb = (why) => { const e = new Error("raise fallback: " + why); e.$fb = true; if (!$KG) $PFsave(); throw e; };
  // AOT_KEEP_GOING=1: a measuring mode, results after the first fallback can be wrong. A fallback is recorded
  // (reason, the function it is in, the raised callers above it) and that function returns undefined; a module
  // body that throws is recorded and the next module goes on. AOT_KG_OUT=FILE: the records as JSON at exit
  // (stderr: a summary); AOT_KG_MAX (default 20000): fallbacks taken before the run stops
  const $KG = typeof process === "object" && process.env && process.env.AOT_KEEP_GOING === "1", $KGs = new Map();
  let $KGn = 0;
  const $kgSave = () => { const recs = [...$KGs.values()];
    const out = { mode: "keep-going (results after the first stop can be wrong)", fallbacks: $KGn, distinct: recs.length, stops: recs };
    try { if (process.env.AOT_KG_OUT) $mod("fs").writeFileSync(process.env.AOT_KG_OUT, JSON.stringify(out, null, 1)); } catch {}
    return out; };
  const $kgNote = (why, f, e) => { $KGn++; const k = why + "|" + f; let r = $KGs.get(k);
    if (!r) { const chain = String(e && e.stack || "").split("\\n").map((l) => (/at (f\\d+) /.exec(l) || [])[1]).filter(Boolean).slice(0, 8);
      $KGs.set(k, r = { why, f, n: 0, order: $KGs.size, chain }); if ((($KGs.size) & 31) === 0) $kgSave(); }
    r.n++;
    if ($KGn > (+process.env.AOT_KG_MAX || 20000)) { $kgSave(); $PFsave(); process.stderr.write("[kg] stopped after " + $KGn + " fallbacks\\n"); process.exit(3); } };
  const $kgc = (f, e) => { if (!$KG || !e || !e.$fb) throw e; $kgNote(String(e.message).replace(/^raise fallback: /, ""), f, e); G.x0 = undefined; return undefined; };
  if ($KG) try { process.on("exit", () => { const o = $kgSave(); $PFsave(); process.stderr.write("[kg] fallbacks " + o.fallbacks + ", distinct stops " + o.distinct + "\\n"); }); } catch {}
  // a value the raiser could not build (a data node of an unknown kind): it is not null, and any other use is the fallback
  const $opaque = (why) => new Proxy({}, { get(t, k) { if (k === Symbol.toPrimitive || k === "then") return undefined; $fb(why); }, set() { $fb(why); }, has() { $fb(why); }, ownKeys() { $fb(why); }, getPrototypeOf() { $fb(why); } });
  const $wide = (bits) => undefined;
${this.rtlibUsed ? rtlibPrelude() : ''}${this.stropsUsed ? stropsPrelude : ''}  // ++ / -- on any value: ToNumeric, then one step (a BigInt steps by 1n)
  const $bigLen = (v) => { if (v < 0n) v = -v; let n = 0; while (v) { v >>= 64n; n++; } return n; };
  const $templates = new Map();
  const $template = (site, cooked, raw) => {
    if (!$templates.has(site)) {
      Object.defineProperty(cooked, "raw", { value: Object.freeze(raw) });
      $templates.set(site, Object.freeze(cooked));
    }
    return $templates.get(site);
  };
  const $speciesCreate = (o, n) => { if (!Array.isArray(o)) return new Array(n); let C = o.constructor; if (C !== null && (typeof C === "object" || typeof C === "function")) { C = C[Symbol.species]; if (C === null) C = undefined; } if (C === undefined) return new Array(n); if (typeof C !== "function") throw new TypeError("species is not a constructor"); return new C(n); };
  const $step = (v, k) => { v = typeof v === "bigint" ? v : +v; return typeof v === "bigint" ? v + BigInt(k) : v + k; };
  // a class whose constructor the compiled code never calls (it builds instances itself)
  // instances of a class the compiled code lays out get the class's prototype (class ordinal by shape)
  const $ICLS = ${JSON.stringify(Object.fromEntries([...(this.allocShapes || [])].filter((sh) => this.instanceClasses().has(sh)).map((sh) => [sh, this.instanceClasses().get(sh)])))}, $classProto = [];
  // a class (NewClass): the constructor enters its generic entry (x10 = the class, x0 = new.target, x1.. the
  // arguments, w9 = 1 + count); prototype members and statics are the compiled closures ($MT[class number])
  const $MT = { ${mt.join(', ')} };
  // each class's own Instance layout (a derived class's lists the base fields first, at the same offsets):
  // a base constructor run for a subclass (new.target) allocates that one
  const $NOSH = new Set(${JSON.stringify([...this.instanceClasses()].filter(([sh, c]) => new Set(this.newClasses || []).has(c) && this.privateLayout(sh)).map(([sh]) => sh))});
  const $CSH = ${JSON.stringify(Object.fromEntries([...this.instanceClasses()].filter(([, c]) => new Set(this.newClasses || []).has(c)).map(([sh, c]) => [c, sh]).reverse()))}, $protoCls = new Map();
  const $newClass = (cls, proto, parent, pproto) => { const t = $MT[cls] || [-1, []];
    const c = function (...a) { if (new.target === undefined) throw new TypeError("Class constructor cannot be invoked without 'new'");
      const e = $CL[t[0]]; if (!e) $fb("constructor of class " + cls);
      G.x10 = c; G.x8 = undefined; G.x9 = a.length + 1; G.x0 = new.target; for (let i = 0; i < 7; i++) G["x" + (i + 1)] = a[i]; G.$sa = a.slice(7); e(); return G.x0; };
    if (proto !== null && typeof proto === "object" && Object.prototype.hasOwnProperty.call(proto, "$c")) { c.$c = proto.$c; delete proto.$c; }
    $markCode(c, t[0]);
    Object.defineProperty(c, "prototype", { value: proto, writable: false }); Object.defineProperty(proto, "constructor", { value: c, writable: true, configurable: true });
    $classProto[cls] = proto; $protoCls.set(proto, cls);
    if (typeof parent === "function" || parent === null) { if (parent !== null) Object.setPrototypeOf(c, parent); Object.setPrototypeOf(proto, parent === null ? null : parent.prototype); }
    for (const [k, kind, st, id] of t[1]) { const o = st ? c : proto, f = $closure(id), d = Object.getOwnPropertyDescriptor(o, k) || { configurable: true, enumerable: false };
      if (kind === 1) { delete d.value; delete d.writable; d.get = f; } else if (kind === 2) { delete d.value; delete d.writable; d.set = f; } else { delete d.get; delete d.set; d.value = f; d.writable = true; }
      Object.defineProperty(o, k, d); }
    return c; };
  // a capture word stored into a cell that becomes a class (see fieldAccess): kept as the cell's $c
  const $isent5 = (v) => (v === undefined ? -2147483646 : v === null ? -2147483645 : v);
  const $isent8 = (v) => (v === undefined ? 4611686018427387904 : v === null ? 4611967493404098560 : v);
  const $doubleBits = new DataView(new ArrayBuffer(8));
  const $atDoubleSentinel = (v, high) => {
    if (v === undefined) return true;
    if (!Number.isNaN(v)) return false;
    $doubleBits.setFloat64(0, v);
    return $doubleBits.getInt32(0) >= high;
  };
  const $capw = (o, k, v) => { if (!Object.prototype.hasOwnProperty.call(o, "$c")) Object.defineProperty(o, "$c", { value: [], writable: true, configurable: true }); o.$c[k] = v; };
  const $defMethod = (c, k, f, fl) => { const o = fl & 1 ? c : c.prototype, d = Object.getOwnPropertyDescriptor(o, k) || { configurable: true, enumerable: false };
    if (fl & 2) { delete d.value; delete d.writable; d.get = f; } else if (fl & 4) { delete d.value; delete d.writable; d.set = f; } else { delete d.get; delete d.set; d.value = f; d.writable = true; }
    Object.defineProperty(o, k, d); };
  const $copyData = (t, s, excluded) => { if (s == null) return t; const o = Object(s); for (const k of Reflect.ownKeys(o)) { if (excluded?.includes(k)) continue; const d = Object.getOwnPropertyDescriptor(o, k); if (d && d.enumerable) Object.defineProperty(t, k, { value: o[k], writable: true, enumerable: true, configurable: true }); } return t; };
  const $heritage = (c) => (c === null ? null : c.prototype);
  // NewRuntimeError(WithName): program-records.def enum RuntimeErrorKind -> the error the engine throws
  const $rtError = (k, n) => { const q = n === undefined ? '' : String(n); switch (k) {
    case 0: return new ReferenceError("Cannot access '" + q + "' before initialization"); case 1: return new TypeError('Assignment to constant variable.');
    case 2: return new ReferenceError("Must call super constructor in derived class before accessing 'this' or returning from derived constructor");
    case 3: return new ReferenceError('Super constructor may only be called once'); case 4: return new ReferenceError("Unsupported reference to 'super'");
    case 5: return new ReferenceError(q + ' is not defined'); case 6: return new TypeError("Cannot assign to import '" + q + "'");
    case 7: return new TypeError('Right side of assignment cannot be destructured'); default: return new TypeError(q || 'runtime error ' + k); } };
  // objects the compiled code lays out itself carry their shape; the shape word ([cell+12]) is -shape
  const $shapes = new WeakMap();
${this.methodScopeStores || this.methodScopeLoads ? '  const $methodScopes = new WeakMap();\n' : ''}${this.methodScopeStores ? `  const $setMethodScope = (o, at, scope) => {
    let slots = $methodScopes.get(o);
    if (scope === undefined) { if (slots) slots.delete(at); return; }
    if (!slots) $methodScopes.set(o, slots = new Map());
    slots.set(at, scope);
  };
` : ''}${this.methodScopeLoads ? `  const $methodScope = (o, at) => {
    const scope = $methodScopes.get(o)?.get(at);
    if (scope === undefined) $fb("uninitialized method scope");
    return scope;
  };
` : ''}
  const $allocProto = (sh, proto, np) => { const o = Object.create(proto), c = $protoCls.get(proto), s = c !== undefined && $CSH[c] !== undefined ? $CSH[c] : sh; if (!np && !$NOSH.has(s)) $shapes.set(o, s); return o; };
  const $ctorProto = (nt) => { const p = nt.prototype; return p !== null && (typeof p === "object" || typeof p === "function") ? p : Object.prototype; };
  const $alloc = (sh, np) => { const c = $ICLS[sh], o = c !== undefined && $classProto[c] ? Object.create($classProto[c]) : {}; if (!np) $shapes.set(o, sh); return o; };
  const $shape = (o) => { const s = $shapes.get(o); return s === undefined ? 0 : -s | 0; };
  // a shape test: an object raised code laid out has its own shape; a host object matches a plain layout
  // when most fields of it are own data properties (a Node-layer module against Bun's module shape)
  const $LKEYS = ${JSON.stringify(Object.fromEntries([...(this.duckShapes || new Map())].filter(([, v]) => v)))};
  const $isShape = (o, sh) => { const s = $shapes.get(o); if (s !== undefined) return s === sh; const ks = $LKEYS[sh];
    // (only where a mismatch throws: another host's module may lack a few of Bun's members, so most of
    // the fields, not all, have to be there)
    if (!ks || !$isObject(o)) return false; let n = 0; for (const k of ks) { const d = Object.getOwnPropertyDescriptor(o, k); if (d && "value" in d) n++; } return 2 * n >= ks.length; };
  const $toStr = (v) => \`\${v}\`;   // ToString (a template literal's conversion: a symbol throws)
  const $str = (v) => (typeof v === "string" ? v : String(v));   // a raw 64-bit word with no JS meaning (dead where emitted)
  const $stop = (why) => new Error("stop: " + why);
  const $isCell = (v) => (typeof v === "object" ? v !== null : typeof v === "string" || typeof v === "function" || typeof v === "symbol" || typeof v === "bigint");
  const $isObject = (v) => (typeof v === "object" ? v !== null : typeof v === "function");
  const $chars8 = (s, at) => { let v = 0n; for (let k = 7; k >= 0; k--) v = v * 256n + BigInt(s.charCodeAt(at + k) || 0); return v; };
  const $chars = (s, at, n) => { let v = 0; for (let k = n - 1; k >= 0; k--) v = v * 256 + (s.charCodeAt(at + k) || 0); return v; };
  // for (k in o) (GetPropertyEnumerator / EnumeratorNext): the names when the loop starts; a name deleted before
  // its turn is skipped. $enumAt = the index of the name EnumeratorNext returned (its second result)
  const $forIn = (o) => { const names = []; if (o != null) for (const k in o) names.push(k); return { names, n: names.length }; };
  let $enumAt = 0;
  const $enumNext = (en, o, i) => { const O = Object(o); for (; i < en.n; i++) if (en.names[i] in O) { $enumAt = i; return en.names[i]; } $enumAt = i; return 0; };
  const $isImm = (v) => v === undefined || v === null || v === true || v === false;
  const $or64 = (a, b) => (a >= 0 && b >= 0 && a < 9007199254740992 && b < 9007199254740992 ? (Math.floor(a / 4294967296) | Math.floor(b / 4294967296)) * 4294967296 + ((a | b) >>> 0) : Number(BigInt.asIntN(64, BigInt(a) | BigInt(b))));
  const $codeUnits = (w, n) => { let s = ""; for (let k = 0; k < n; k++) s += String.fromCharCode(Math.floor(w / 2 ** (16 * k)) % 65536); return s; };
  const $isInt32 = (v) => typeof v === "number" && (v | 0) === v && !Object.is(v, -0);
  const $toInt32 = (x) => (x !== x ? 0 : x >= 2147483647 ? 2147483647 : x <= -2147483648 ? -2147483648 : Math.trunc(x));
  const $toInt64 = (x) => (x !== x ? 0 : x >= 9223372036854775807 ? 9223372036854775807 : x <= -9223372036854775808 ? -9223372036854775808 : Math.trunc(x));
  // a closure is a host function that enters its generic call entry: x10 callee, x8 this, x9 count, x0.. arguments
  const $CL = { ${ovFix(closures)} };
  const $MF = { ${this.startModule !== undefined ? [...new Set([...entries, ...(this.modulesUsed ? [...this.modulesUsed].flatMap((m) => this.modulePrograms().prog(m).filter(([op]) => op === 2).map(([, a]) => a)) : [])])].filter((g) => srcOf.has(g)).map((g) => ovFix(`${g}: f${g}`)).join(', ') : ''} };
  const $codeWords = ${JSON.stringify(codeWords)}, $codeIDs = new WeakMap();
  const $markCode = (fn, n) => { const word = $codeWords[n]; if (word !== undefined) $codeIDs.set(fn, word); return fn; };
  const $codeIdentity = (fn) => $codeIDs.get(fn) ?? -1;
  const $closure = (n, caps) => { const e = $CL[n]; if (!e) return $markCode(function () { if ($PF) $PF("c" + n); $fb("generic call of closure " + n); }, n);
    const fn = function (...a) { G.x10 = fn; G.x8 = this; G.x9 = a.length; for (let i = 0; i < 8; i++) G["x" + i] = a[i]; G.$sa = a.slice(8); e(); return G.x0; }; fn.$c = caps; fn.$n = n; $raisedFns.add(fn); return $markCode(fn, n); };
  const $materializedMethod = (obj, key) => {
    const f = Object.getOwnPropertyDescriptor(obj, key)?.value;
    if (typeof f !== "function") $fb("missing materialized layout method");
    return f;
  };
  // a closure table word (a unit's function objects, made once on first use): the same function object every time
  // (canary m17-protoof: a hidden constructor whose .prototype is set once, then used by a later allocation)
  // a builtin's fast form from the direct-function table (descriptor directFunctions)
  const $direct = { entriesFlat: (o) => Object.entries(o).flat() };
  const $toKey = (v) => (typeof v === "symbol" ? v : String(v));
  const $CT = new Map(); const $closureT = (n) => { let f = $CT.get(n); if (f === undefined) $CT.set(n, f = $closure(n)); return f; };
  // module programs (v5): op 4 begin, 1 dependency, 2 call the body, 9 done, 5 mark done, 3 begin-if-needed, 8 return
  const $MODS = ${JSON.stringify(this.modulesUsed ? Object.fromEntries([...this.modulesUsed].map((m) => [m, this.modulePrograms().prog(m)])) : {})}, $modState = new Map();
  const $startModule = (n) => { if (($modState.get(n) || 0) > 2) return; if ($trace) $trace("start module " + n); const p = $MODS[n]; if (!p) $fb("module " + n + " not raised");
    for (const [op, a, fl] of p) switch (op) {
      case 1: if (($modState.get(a) || 0) <= 2 && !($modState.get(a) === 1)) $startModule(a); break;
      case 2: { const f = $MF[a]; if (!f) { if ($PF) $PF(a); if ($KG) { $kgNote("unraised f" + a, a, null); break; } $fb("unraised f" + a); } G.x0 = undefined;
        if ($KG) try { f(); } catch (e) { if (e && e.name === "ProcessExit") throw e; $kgNote("module body threw: " + String(e && e.message || e).slice(0, 120), a, e); } else f(); break; }
      case 4: if (($modState.get(a) || 0) > 2) return; $modState.set(a, 1); break;
      case 3: if (($modState.get(a) || 0) > 2) break; $modState.set(a, 1); break;
      case 5: $modState.set(a, 3); break;
      case 9: $modState.set(a, 3); return;
      case 8: return;
      default: $fb("module program op " + op); } };
  // import(): the module's namespace (null prototype, getters in export order; a row's value is made when read)
  const $NS = { ${ovFix(nsRows)} }, $nsMade = new Map();
  const $namespace = (n) => { if ($nsMade.has(n)) return $nsMade.get(n); const rows = $NS[n]; if (!rows) return $opaque("namespace of module " + n);
    const ns = Object.create(null); for (const [k, make, live] of rows()) { let v, made = false; Object.defineProperty(ns, k, { get: live ? make : () => (made ? v : ((v = make()), (made = true), v)), enumerable: true }); }
    Object.defineProperty(ns, Symbol.toStringTag, { value: "Module" }); $nsMade.set(n, ns); return Object.preventExtensions(ns); };
  const $importRan = (n) => Promise.resolve().then(() => { if ($trace) $trace("import (no program) " + n); return $namespace(n); });
  const $importHost = (m) => Promise.resolve().then(() => { const x = $mod(m); return Object.assign(Object.create(null), x, { default: x }); });
  const $importModule = (n) => Promise.resolve().then(() => { if ($trace) $trace("import " + n); if (n >= 0) $startModule(n); return $namespace(n); });
  const $raisedFns = new WeakSet(), $raisedFn = (f) => $raisedFns.has(f);
  const $settlers = new WeakMap();
  const $appendElements = (t, s) => { for (let i = 0, n = s.length; i < n; i++) t.push(s[i]); };
  // an inlined Map / Set iteration step (collectionIdioms): entry i of the collection's own iterator (live: the
  // iterator sees deletes and adds made during the loop); 0 when done, else 1 with $collKey / $collValue / $collAt
  const $collIters = new WeakMap(); let $collKey, $collValue, $collAt = 0;
  const $collNext = (c, i) => {
    let s = $collIters.get(c);
    if (!s || s.pos !== i) { s = { it: c.entries(), pos: 0 }; while (s.pos < i && !s.it.next().done) s.pos++; $collIters.set(c, s); }
    const r = s.it.next();
    if (r.done) { $collIters.delete(c); return 0; }
    $collAt = s.pos++; $collKey = r.value[0]; $collValue = r.value[1]; return 1;
  };
  const $privToken = () => [];
  const $privMap = (t, i) => t[i] || (t[i] = new WeakMap());
  const $privDefine = (o, t, i, v) => { const w = $privMap(t, i); if (w.has(o)) throw new TypeError("Cannot initialize private field twice on the same object"); w.set(o, v); };
  const $privTok = new WeakMap(), $privPend = new WeakMap();
  const $vlow = (v) => v === true ? 7 : v === false ? 6 : v === null ? 2 : v === undefined ? 10 : $fb("low word of a JS value");
  const $privAt = (o, i, ...v) => {   // a private-field layout's slot i, the object's own token (slot 0) naming the class
    if (i === 0 && v.length) { $privTok.set(o, v[0]); $privMap(v[0], 0).set(o, v[0]); for (const [j, w] of $privPend.get(o) || []) $privMap(v[0], j).set(o, w); $privPend.delete(o); return; }
    const t = $privTok.get(o);
    if (t === undefined && v.length) { let q = $privPend.get(o); if (!q) $privPend.set(o, q = []); q.push([i, v[0]]); return; }   // a field set before the token: kept until it lands
    if (t === undefined) $fb("private slot " + i + " of an object with no token");
    if (v.length) $privMap(t, i).set(o, v[0]); else return $privGet(o, t, i);
  };
  const $privHas = (o, t, i) => (o !== null && (typeof o === "object" || typeof o === "function") && $privMap(t, i).has(o));
  const $privGet = (o, t, i) => { const w = $privMap(t, i); if (!w.has(o)) throw new TypeError("Cannot read private member from an object whose class did not declare it"); return w.get(o); };
  const $privSet = (o, t, i, v) => { const w = $privMap(t, i); if (!w.has(o)) throw new TypeError("Cannot write private member to an object whose class did not declare it"); w.set(o, v); };
  const $delete = (o, k, strict) => { if (o === null || o === undefined) throw new TypeError("Cannot convert undefined or null to object"); if (Reflect.deleteProperty(Object(o), k)) return 1; if (strict) throw new TypeError("Unable to delete property."); return 0; };
  const $gget = (n) => { if (!(n in globalThis)) throw new ReferenceError(n + " is not defined"); return globalThis[n]; };
const $gset = (n, v, strict) => { if (strict && !(n in globalThis)) throw new ReferenceError(n + " is not defined"); globalThis[n] = v; };
const $proxies = new WeakSet();   // proxies made by raised code (a JSType test asks for them)
  const $construct = (c, a, t) => { const o = Reflect.construct(c, a, t); if (c === Proxy) $proxies.add(o); return o; };
  const $newPromise = () => { let res, rej; const p = new Promise((r, j) => { res = r; rej = j; }); $settlers.set(p, [res, rej]); return p; };
  const $settle = (p, v) => { const r = p !== undefined && p !== null && $settlers.get(p); if (r) r[0](v); };
  // BUNAOT_TRACE=1: every exception a raised catch takes, and every module start, on stderr
  const $trace = typeof process === "object" && process.env && process.env.BUNAOT_TRACE ? (m) => { try { (typeof console === "object" ? console.error : print)("[trace] " + m); } catch {} } : null;
  const $inTry = (pc, r, e) => { const t = r.includes(pc) && !(e && e.$fb); if (t && $trace) $trace("caught at pc " + pc + ": " + (e && e.stack ? String(e.message) + "\\n" + String(e.stack).split("\\n").slice(0, 30).join("\\n") : String(e))); return t; };
  const $settler = (p, k) => (v) => { const r = $settlers.get(p); if (r) r[k](v); };
  const $reject = (p, e) => { const r = p !== undefined && p !== null && $settlers.get(p); if (r) r[1](e); };
  const $then = (p, f, r, d) => { const q = Promise.resolve(p).then(f, r); if (d) q.then((v) => $settle(d, v), (e) => $reject(d, e)); };
  const $S = { ${statics.join(', ')} };
${srcs.join('')}
  ${this.opts.lib ? `return ${ovSet.has(entry) ? `$O[${entry}]` : `f${entry}`};\n}` : `${this.startModule !== undefined ? `$startModule(${this.startModule});` : entries.map((e) => ovFix(`f${e}();`)).join(' ')}\n})();`}
`;
  }
}

export function raise(binPath, builtinsPath, opts = {}) {
  // --map: a map other than BIN.map, e.g. the stub names stubmatch.mjs recovered for a v5 image
  const img = Image.open(binPath, opts.map || binPath + '.map');
  const builtins = builtinsPath ? JSON.parse(fs.readFileSync(builtinsPath, 'utf8')) : null;
  const R = new Raiser(img, builtins, opts);
  const code = R.program();
  if (Object.keys(R.heap.counts).length) R.stats.heapRules = R.heap.counts;   // rules-heap.mjs hits (corpus coverage)
  return { code, stats: R.stats, reachSet: R.reachSet, hostSet: new Set([...R.hostFns.keys(), ...R.hostModuleFns]) };
}

if (process.argv[1] && process.argv[1].endsWith('raise.mjs')) {
  const args = process.argv.slice(2);
  const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const { code, stats, reachSet, hostSet } = raise(args[0], opt('--builtins', null), { count: args.includes('--count'), lib: args.includes('--lib'), sample: +opt('--sample', 0), map: opt('--map', null), structure: !args.includes('--no-structure'), reach: args.includes('--reach') ? (opt('--reach', '') || '').split(',').filter((x) => /^\d+$/.test(x)).map(Number) : null, reachMax: +opt('--reach-max', 0), startModule: opt('--start-module', null) === null ? null : +opt('--start-module', 0), reachHot: opt('--reach-hot', null), budget: +opt('--budget', 0), progress: args.includes('--progress'), noRecords: args.includes('--no-records'), fnames: opt('--fnames', null), letLocals: args.includes('--let'), alias: !args.includes('--no-alias'), ssa: args.includes('--ssa') });
  if (opt('--out', null)) fs.writeFileSync(opt('--out'), code); else process.stdout.write(code);
  if (args.includes('--stats')) {
    const s = { ...stats }; delete s.perFn;
    console.error(JSON.stringify({ ...s, ratio: +(stats.opsOut / stats.insIn).toFixed(3) }));
    if (args.includes('--per-fn')) for (const p of stats.perFn) console.error(JSON.stringify({ ...p, sites: undefined }));
  }
  // --sites FILE: one line per fallback the raised bodies hold, "f reason pc" (pc in hex, image offset), and
  // "f -" for a raised function with none (fbsites.mjs matches them with the real binary's executed blocks)
  if (opt('--sites', null)) fs.writeFileSync(opt('--sites'), stats.perFn.map((p) => p.sites && p.sites.length ? p.sites.map(([r, pc]) => `${p.f} ${r.replace(/\s+/g, '_')} ${pc.toString(16)}`).join('\n') : `${p.f} -`).join('\n') + '\n');
  // --sites FILE also writes FILE.reach: the raised functions reachable from the entry (the rest run as host code)
  if (opt('--sites', null) && reachSet) fs.writeFileSync(opt('--sites') + '.reach', [...reachSet].sort((a, b) => a - b).join('\n') + '\n');
  // and FILE.host: the functions the raised program leaves to the host runtime (Bun builtins, Node-compat modules)
  if (opt('--sites', null) && hostSet) fs.writeFileSync(opt('--sites') + '.host', [...hostSet].sort((a, b) => a - b).join('\n') + '\n');
}
