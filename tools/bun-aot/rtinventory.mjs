#!/usr/bin/env node
// Runtime-operation signatures and the stub-family / operation inventory, from public oven-sh/WebKit source.
//
//   node rtinventory.mjs sigs WEBKIT_AOT_DIR [OUT.json]    the runtime operations' signatures (runtime/aotops-sigs.json)
//   node rtinventory.mjs table [WEBKIT_AOT_DIR]            inventory TSV on stdout: kind, name, signature / def file,
//                                                          raise rule?, runtime library?
//
// WEBKIT_AOT_DIR is Source/JavaScriptCore/aot of a WebKit checkout (or a copy of ir/schema/*.def, stubs/*.def and the
// runtime/ builtins/ *Operations.cpp files under the same relative paths). Only public source is read: the schema
// declarations (`runtime A, B : Ret (T name, ...) ; effects`), the stub family rows (`v(Name, ...)` in
// stubs/AOTStub*Families.def) and, for each operation, whether its C++ definition takes the Instance first
// (`JSC_DEFINE_*(operationAOTName, Ret, (Instance* instance, ...))`; the noexcept leaf operations do not, and their
// arguments start at x0).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = ['runtime-operations', 'runtime-property-operations', 'runtime-builtin-operations', 'runtime-straight-engine-intrinsics',
  'runtime-straight-iteration', 'runtime-straight-modules', 'runtime-straight-operators', 'runtime-straight-type-tests'];
const FAMILY_DEFS = ['AOTStubCoreFamilies', 'AOTStubsCallFamilies', 'AOTStubsPropertyFamilies', 'AOTStubsArrayFamilies', 'AOTStubsStringFamilies', 'AOTStubsCoroutineFamilies'];

function parseParam(p) {
  p = p.trim();
  const parts = p.split(/\s+/);
  const last = parts[parts.length - 1];
  const isType = /^(u?int\d+_t|size_t|double|float|bool|EncodedJSValue|SiteCache|UGPRPair)$/.test(last) || /\*$/.test(last);
  if (parts.length > 1 && !isType) { parts.pop(); return [parts.join(' '), last]; }
  return [p, ''];
}

export function readSigs(dir) {
  const out = {};
  for (const f of SCHEMA) {
    const lines = fs.readFileSync(path.join(dir, 'ir/schema', f + '.def'), 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      let l = lines[i];
      if (!/^runtime\s/.test(l)) continue;
      while (!/\)\s*(;|$)/.test(l) && i + 1 < lines.length) l += ' ' + lines[++i].trim();
      const m = /^runtime\s+(.+?)\s*:\s*(.+?)\s*\((.*?)\)\s*(?:;\s*(.*))?$/.exec(l);
      if (!m) continue;
      const params = m[3].trim() ? m[3].split(',').map(parseParam) : [];
      for (const n of m[1].split(',').map((s) => s.trim())) out[n] = { group: f.replace(/^runtime-/, ''), ret: m[2], params, instance: true };
    }
  }
  // the C++ definition: does it take the Instance (or the global object / VM) before the schema's parameters?
  const src = [];
  for (const d of ['runtime', 'builtins']) {
    const D = path.join(dir, d);
    if (fs.existsSync(D)) for (const f of fs.readdirSync(D)) if (f.endsWith('.cpp')) src.push(fs.readFileSync(path.join(D, f), 'utf8'));
  }
  const re = /JSC_DEFINE_[A-Z_]*\(operationAOT(\w+),\s*[^,]+,\s*\(\s*([A-Za-z:]+)/g;
  for (const t of src) for (const m of t.matchAll(re)) if (out[m[1]]) { out[m[1]].instance = /^(Instance|JSGlobalObject|VM)$/.test(m[2]); out[m[1]].cpp = true; }
  return out;
}

export function readFamilies(dir) {
  const out = [];
  for (const f of FAMILY_DEFS) {
    const p = path.join(dir, 'stubs', f + '.def');
    if (!fs.existsSync(p)) continue;
    for (const m of fs.readFileSync(p, 'utf8').matchAll(/^v\((\w+),\s*(\w+),\s*\(([^)]*)\)/gm)) out.push({ name: m[1], def: f, forms: m[3].split(',').map((s) => s.trim()).filter(Boolean) });
  }
  return out;
}

// what a family or operation is about, for the inventory's grouping
export function kindOf(name) {
  if (/RegExp/.test(name)) return 'regexp';
  if (/Module|Require|Import|Namespace|Mock|Loader|Linked|Evaluation|LoadAfter|LoadingBehind/.test(name)) return 'module';
  if (/Promise|Await|Async|Generator|Coroutine|Reaction|Job|Yield|Suspend|Resume|SavedFrame|HeapFrame|Iterat|Iterable|Enumerat|NextSetElement|SetNext|MapNext|Settle|Thenable/.test(name)) return 'iterator/async';
  if (/String|Rope|Substring|Charact|Concat|Literal8|Literal16|Find|Text|CodeUnit|URI|UTF8|Separators|Trim|Pad|Repeat|Case$|Locale|Symbol|ToString|Narrow|Switch|Format|JSON/.test(name)) return 'string';
  if (/Array|Element|Holes|Splice|Unshift|Push|Slice|Sort|List|Appen|Fill|Length|TypedArray|Bytes|Byte|View/.test(name)) return 'array';
  if (/Math|Fmod|Pow|Number|Integer|Int32|Double|Binary|Unary|Arith|BigInt|Value(Add|Sub|Mul|Div|Mod|Pow|Bit|LShift|RShift|URShift|Negate)|Increment|Decrement|ToNumeric|Remainder|Sum|Compare|Equal|Truth|Boolean|ParseInt|Date/.test(name)) return 'number/math';
  if (/Class|Closure|Construct|Call|Apply|Function|Callable|Heritage|Super|Bound|Host|Builtin|Enter|Tail|Instance$|This$|Arguments|Argument/.test(name)) return 'class/function/call';
  if (/Throw|Catch|Exception|Error|Stop|Poll|Barrier|Remember|Allocate|Alloc|Structure|Guard|Prefetch|Header|Cell|Proof|Poison|Digest|Effects|Claim|Stores|Held|Birth|Granule|Extension|FPRs|MoveFew|Shift|Words|Fault|Overflow|Dictionary|Constant|Template|Address|Table|Group|Answer/.test(name)) return 'runtime internal';
  return 'object/property';
}

function main() {
  const [cmd, dir, out] = process.argv.slice(2);
  if (cmd === 'sigs') {
    const sigs = readSigs(dir);
    const text = JSON.stringify({ source: 'oven-sh/WebKit Source/JavaScriptCore/aot ir/schema/runtime-*.def (2a55c697); instance = the C++ definition takes Instance*', ops: sigs }, null, 0)
      .replace(/("[A-Za-z0-9]+":\{"group")/g, '\n$1');
    if (out) fs.writeFileSync(out, text + '\n'); else process.stdout.write(text + '\n');
    console.error(Object.keys(sigs).length + ' operations');
    return;
  }
  if (cmd === 'table') {
    const sigs = JSON.parse(fs.readFileSync(path.join(HERE, 'runtime/aotops-sigs.json'), 'utf8')).ops;
    const rules = ['raise.mjs', 'rules-stubs.mjs', 'rules-heap.mjs'].map((f) => fs.readFileSync(path.join(HERE, f), 'utf8')).join('\n');
    const lib = createRequire(import.meta.url)('./runtime/aotops.js');
    const fams = dir ? readFamilies(dir) : [];
    const famOf = new Map(fams.map((f) => [f.name, f]));
    const families = JSON.parse(fs.readFileSync(path.join(HERE, 'bun-1.4.6-canary-v6.json'), 'utf8')).stubFamilies;
    const ruled = (n) => new RegExp(`(->|\\^|\\b)\\(?(?:[\\w|]*\\|)?${n}(\\b|\\$)`).test(rules);
    const rows = [['kind', 'level', 'name', 'signature / def', 'rule', 'runtime library']];
    for (const f of families) {
      const viaOp = /^(CallOperation|TailCallOperation|CallOperationPreservingRegisters)$/.test(f);
      rows.push([kindOf(f), 'family', f, famOf.get(f)?.def || '', ruled(f) ? 'yes' : 'no', viaOp ? 'dispatches to the operations below' : (lib.$family && lib.$family[f]) || '-']);
    }
    for (const [n, s] of Object.entries(sigs)) {
      const st = lib.$status(n);
      rows.push([kindOf(n), 'operation', n, `${s.ret} (${s.params.map((p) => p.join(' ').trim()).join(', ')})${s.instance ? '' : ' [no instance]'}`, ruled(n) ? 'yes' : 'no', st]);
    }
    process.stdout.write(rows.map((r) => r.join('\t')).join('\n') + '\n');
    return;
  }
  console.error('usage: rtinventory.mjs sigs WEBKIT_AOT_DIR [OUT.json] | table [WEBKIT_AOT_DIR]');
  process.exit(2);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
