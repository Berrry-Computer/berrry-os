// The generic rule for a runtime operation with no rule of its own: call the JS runtime library
// (runtime/aotops.js) with the operation's arguments read by its C++ signature (runtime/aotops-sigs.json,
// from the public WebKit aot sources by rtinventory.mjs).
//
// Registers (AOTStubAssemblerOperationCalls.cpp, bunops.mjs stubKind):
//   CallOperation.* / TailCallOperation.*   x0 = Instance when the operation takes one, the parameters
//                                           after it in x1.. (x0.. when it takes none); doubles in d0.. ;
//                                           the result in x0 (d0 for a double)
//   CallOperationPreservingRegisters.*      the trampoline passes x10, x11, x13, x14 as x1..x4 (x5.. as they are); doubles in
//                                           d0..; the result in x10
// Parameters: a JS value / cell -> its value; an integer -> its number; `key` / `name` (uint32) -> the
// identifier's text; `binding` -> the global's name; `const EncodedJSValue*` after a count -> the values in
// the caller's frame where the pointer points (a spill area of 8-byte words).
//
// RAISE_RTLIB=0 turns the rule off (A/B against the per-pattern rules); RTLIB_DEBUG=1 prints how a list argument
// was read.
import fs from 'fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const here = new URL('.', import.meta.url).pathname;
export const RTLIB_ON = process.env.RAISE_RTLIB !== '0';
let SIGS = null, LIB = null;
function load() {
  if (SIGS) return;
  SIGS = JSON.parse(fs.readFileSync(here + 'runtime/aotops-sigs.json', 'utf8')).ops;
  LIB = require('./runtime/aotops.js');
}
/** the library's source, inlined into the raised program's prelude as `$rt` when a raised call uses it */
export function rtlibPrelude() {
  const src = fs.readFileSync(here + 'runtime/aotops.js', 'utf8').replace(/^'use strict';\n/, '');
  return `  const $rt = (() => { const module = { exports: {} }; const exports = module.exports;\n${src}\n  return module.exports; })();\n`;
}
export function rtlibStatus(op) { load(); return LIB.$status(op); }

const OPNAME = /^(CallOperation|CallOperationPreservingRegisters|TailCallOperation)((?:\.\w+)*)->(\w+)$/;
const isValueType = (t) => /^(EncodedJSValue|JSCell\*|JSObject\*|JSString\*|JSArray\*)$/.test(t);
const isIntType = (t) => /^(u?int(8|16|32|64)_t|size_t|unsigned|int|bool)$/.test(t);
const spSlot = (off) => `s${off < 0 ? 'm' + -off : off}`;
const f64 = (bits) => { const b = new DataView(new ArrayBuffer(8)); b.setBigUint64(0, BigInt.asUintN(64, bits)); return b.getFloat64(0); };

/** the rule: true when it handled the stub (emitted the call, or failed with an `rtlib:` reason), else false */
export function rtlibRule(R, name, c) {
  if (!RTLIB_ON) return false;
  const m = OPNAME.exec(name);
  if (!m) return false;
  load();
  const op = m[3], sig = SIGS[op], { F, F0, val, set, fail, st, emitting, usedLocal } = c;
  if (!sig) return false;
  const status = LIB.$status(op);
  if (status !== 'supported') return false;   // the stop keeps its stub: reason
  const preserving = m[1] === 'CallOperationPreservingRegisters';
  const gprs = preserving ? ['x10', 'x11', 'x13', 'x14', 'x5', 'x6', 'x7'] : ['x0', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7'].slice(sig.instance ? 1 : 0);
  let gi = 0, di = 0;
  const args = [];
  let quiet = false;   // a global read that gives undefined when missing (GetGlobalBinding)
  const intOf = (r) => {
    const fe = F[r];
    if (fe && fe.k === 'c') return fe.v;
    return null;
  };
  for (let p = 0; p < sig.params.length; p++) {
    const [type, pname] = sig.params[p];
    if (type === 'double') {
      const r = 'd' + di++, fe = F[r];
      if (fe && fe.k === 'c') args.push(String(f64(fe.v)));
      else if (fe && fe.k === 'rt') args.push(usedLocal(fe.alias || r));
      else return fail('rtlib:args:' + op), true;
      continue;
    }
    const r = gprs[gi++];
    if (!r) return fail('rtlib:args:' + op), true;
    if (isValueType(type)) {
      const e = val(r);
      if (e === null) return fail('rtlib:args:' + op), true;
      args.push(e);
    } else if (isIntType(type) && /^(key|name)$/.test(pname)) {
      const v = intOf(r), s = v === null ? null : R.ident(Number(v & 0xffffffffn));
      if (s === null) return fail('rtlib:key:' + op), true;
      args.push(JSON.stringify(s));
    } else if (isIntType(type) && pname === 'binding') {
      const b = R.globalBinding(null, F[r]);
      if (!b) return fail('rtlib:binding:' + op), true;
      args.push(JSON.stringify(b.name));
      if (b.forTypeOf || !b.throws) quiet = true;
    } else if (isIntType(type) && pname === 'message') {
      args.push('undefined');   // a program string id: the library's default message
    } else if (isIntType(type)) {
      const fe = F[r];
      if (fe && fe.k === 'c') {
        const w = /^(u?int32_t|unsigned|int)$/.test(type);
        args.push(String(w ? (/^u/.test(type) || type === 'unsigned' ? Number(fe.v & 0xffffffffn) : Number(BigInt.asIntN(32, fe.v))) : Number(BigInt.asIntN(64, fe.v))));
      } else if (fe && fe.k === 'rt') args.push(usedLocal(fe.alias || r));
      else return fail('rtlib:args:' + op), true;
    } else if (type === 'const EncodedJSValue*') {
      // the list the count before it names, in the caller's frame (8-byte words from the pointer)
      const fe = F[r], n = args.length ? Number(args[args.length - 1]) : NaN;
      // DefineAccessors: `count` accessors of two words each (key, function); otherwise the count just before
      const ci = sig.params.findIndex(([, nm]) => nm === 'count');
      const cnt = op === 'DefineAccessors' && ci >= 0 ? 2 * Number(args[ci]) : n;
      if (process.env.RTLIB_DEBUG) console.error('rtlib list', op, r, JSON.stringify(fe, (k, v) => typeof v === 'bigint' ? v.toString(16) : v), cnt, args);
      if (!fe || fe.k !== 'sp' || !Number.isInteger(cnt) || cnt < 0 || cnt > 256) return fail('rtlib:list:' + op), true;
      const items = [];
      for (let k = 0; k < cnt; k++) {
        const nm = spSlot(fe.off + 8 * k), sf = F0['@' + nm];
        const e = sf && sf.k === 'c' ? R.constAs(sf.v, 'v', nm) : sf && sf.k === 'rt' ? usedLocal(nm) : null;
        if (e === null) { if (process.env.RTLIB_DEBUG) console.error('rtlib slot', nm, JSON.stringify(sf, (k, v) => typeof v === 'bigint' ? v.toString(16) : v)); return fail('rtlib:list:' + op), true; }
        items.push(e);
      }
      args.push(`[${items.join(', ')}]`);
    } else return fail('rtlib:param-' + type.replace(/\W+/g, '') + ':' + op), true;
  }
  R.rtlibUsed = true;
  R.stats.rtlib = (R.stats.rtlib || 0) + 1;
  if (quiet) args.push('true');
  const call = `$rt.${op}(${args.join(', ')})`;
  const ret = sig.ret, out = preserving ? 'x10' : 'x0';
  if (ret === 'void') { if (emitting) st(`${call};`); return true; }
  if (ret === 'double') { set('d0', 'f', call); return true; }
  if (isValueType(ret)) { set(out, 'v', call); return true; }
  if (isIntType(ret)) { set(out, 'i', call); return true; }
  fail('rtlib:ret-' + ret.replace(/\W+/g, '') + ':' + op);
  return true;
}
