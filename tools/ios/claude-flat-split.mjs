// Post-flatten passes over a format-2 flat Claude Code bundle
// (tools/ios/flatten-claude-bundle.mjs --bunfs-file / --split): cut what a
// cold start does not need out of the file JSC parses before the prompt.
//
// externalizeBunfs: the `globalThis.__ccBunfs={...}` literal (6.4 MB of
// skills, templates, READMEs) moves to <out>.bunfs.json. The bundle keeps
// {root, version} and a `files` getter that reads and parses the side file on
// first use, synchronously, then replaces itself with the value, so
// hosts/ios/ClaudeHost/js/bootstrap.js serves /$bunfs/root exactly as before.
//
// splitCold: the body is one CommonJS function whose ~64k top-level
// statements are function declarations and Bun's lazy ESM chunks
// (`var init_chunk_X=__esm({"path"(){BODY}})`, run once on first call). A
// chunk whose init did not run before the prompt (the hot list, from a
// profile) goes to <out>.cold.js:
//   - its init BODY becomes `__ccB_chunk_X=function(){BODY}` and the hot stub
//     is `__esm({"path"(){return __ccLC("X"),__ccB_chunk_X()}})`, so once-only
//     __esm semantics and the async result stay the same;
//   - its function declarations become `f=function f(){...}` assignments;
//   - every moved name stays declared in the hot file (`var f,...`), so the
//     bindings stay in the one wrapper scope; `var` statements and the
//     `__export` getter tables stay hot unchanged.
// __ccLC() reads the cold file once and runs it through a strict direct eval
// in the wrapper scope (strict: the eval cannot add bindings, so JSC keeps
// static scope resolution for hot code and the cold functions keep the strict
// semantics Bun's ESM chunks had). A cold function referenced by any hot code
// (the hoisting case: called without its chunk's init) is kept hot, to a
// fixpoint over a scope-aware free-identifier pass; `__export` getters of a
// cold chunk count only when some hot code reads its exports object without
// the `(init_chunk_X(), chunk_X_exports)` guard. For 2.1.310 one function (E) is
// kept; hot code otherwise reaches cold functions only through their chunk init.

// Free identifiers of a top-level statement that resolve to the top-level scope.
// Conservative: when unsure, an identifier counts as a top-level reference.
export function freeRefs(stmt, isTop, onExportsRef) {
  const refs = new Set();
  const guarded = new Set(); // Identifier nodes that are `(init_X(), X_exports)`-guarded
  // scope: {names:Set, parent}
  function bound(name, scope) {
    for (let s = scope; s; s = s.parent) if (s.names.has(name)) return true;
    return false;
  }
  function ref(id, scope) {
    const n = id.name;
    if (bound(n, scope)) return;
    if (!isTop(n)) return;
    refs.add(n);
    if (onExportsRef && n.endsWith('_exports')) onExportsRef(n, guarded.has(id));
  }
  function patNames(p, out) {
    if (!p) return;
    switch (p.type) {
      case 'Identifier': out.add(p.name); break;
      case 'ObjectPattern': for (const q of p.properties) patNames(q.type === 'RestElement' ? q.argument : q.value, out); break;
      case 'ArrayPattern': for (const q of p.elements) patNames(q, out); break;
      case 'RestElement': patNames(p.argument, out); break;
      case 'AssignmentPattern': patNames(p.left, out); break;
    }
  }
  // var + function-scoped names of a function body (not entering nested functions)
  function hoisted(node, out, top) {
    if (!node) return;
    switch (node.type) {
      case 'VariableDeclaration':
        if (node.kind === 'var') for (const d of node.declarations) patNames(d.id, out);
        return;
      case 'FunctionDeclaration': if (top) out.add(node.id.name); return;
      case 'BlockStatement': for (const s of node.body) hoisted(s, out, false); return;
      case 'IfStatement': hoisted(node.consequent, out, false); hoisted(node.alternate, out, false); return;
      case 'ForStatement': hoisted(node.init, out, false); hoisted(node.body, out, false); return;
      case 'ForInStatement': case 'ForOfStatement': hoisted(node.left, out, false); hoisted(node.body, out, false); return;
      case 'WhileStatement': case 'DoWhileStatement': hoisted(node.body, out, false); return;
      case 'LabeledStatement': hoisted(node.body, out, top); return;
      case 'TryStatement': hoisted(node.block, out, false); if (node.handler) hoisted(node.handler.body, out, false); hoisted(node.finalizer, out, false); return;
      case 'SwitchStatement': for (const c of node.cases) for (const s of c.consequent) hoisted(s, out, false); return;
      case 'WithStatement': hoisted(node.body, out, false); return;
    }
  }
  function lexical(stmts, out) {
    for (const s of stmts) {
      if (s.type === 'VariableDeclaration' && s.kind !== 'var') for (const d of s.declarations) patNames(d.id, out);
      else if (s.type === 'ClassDeclaration') out.add(s.id.name);
      else if (s.type === 'FunctionDeclaration') out.add(s.id.name);
    }
  }
  function fn(node, scope) {
    let outer = scope;
    if (node.type === 'FunctionExpression' && node.id) outer = { names: new Set([node.id.name]), parent: scope };
    const names = new Set();
    if (node.type !== 'ArrowFunctionExpression') names.add('arguments');
    for (const p of node.params) patNames(p, names);
    const inner = { names, parent: outer };
    for (const p of node.params) bindPat(p, inner);
    if (node.body.type === 'BlockStatement') {
      for (const s of node.body.body) hoisted(s, names, true);
      lexical(node.body.body, names);
      for (const s of node.body.body) visit(s, inner);
    } else visit(node.body, inner);
  }
  // binding pattern: identifiers are declarations; visit defaults and computed keys
  function bindPat(p, scope) {
    if (!p) return;
    switch (p.type) {
      case 'Identifier': return;
      case 'ObjectPattern':
        for (const q of p.properties) {
          if (q.type === 'RestElement') bindPat(q.argument, scope);
          else { if (q.computed) visit(q.key, scope); bindPat(q.value, scope); }
        }
        return;
      case 'ArrayPattern': for (const q of p.elements) bindPat(q, scope); return;
      case 'RestElement': bindPat(p.argument, scope); return;
      case 'AssignmentPattern': bindPat(p.left, scope); visit(p.right, scope); return;
      default: visit(p, scope);
    }
  }
  // assignment target: identifiers are references
  function assignPat(p, scope) {
    if (!p) return;
    switch (p.type) {
      case 'Identifier': ref(p, scope); return;
      case 'ObjectPattern':
        for (const q of p.properties) {
          if (q.type === 'RestElement') assignPat(q.argument, scope);
          else { if (q.computed) visit(q.key, scope); assignPat(q.value, scope); }
        }
        return;
      case 'ArrayPattern': for (const q of p.elements) assignPat(q, scope); return;
      case 'RestElement': assignPat(p.argument, scope); return;
      case 'AssignmentPattern': assignPat(p.left, scope); visit(p.right, scope); return;
      default: visit(p, scope);
    }
  }
  function block(stmts, scope) {
    const names = new Set();
    lexical(stmts, names);
    const inner = names.size ? { names, parent: scope } : scope;
    for (const s of stmts) visit(s, inner);
  }
  function cls(node, scope) {
    const inner = node.id ? { names: new Set([node.id.name]), parent: scope } : scope;
    if (node.superClass) visit(node.superClass, inner);
    for (const m of node.body.body) {
      if (m.type === 'StaticBlock') { block(m.body, { names: new Set(['arguments']), parent: inner }); continue; }
      if (m.computed || m.key.type !== 'Identifier' && m.key.type !== 'PrivateIdentifier' && m.key.type !== 'Literal') visit(m.key, inner);
      if (m.value) {
        if (m.type === 'PropertyDefinition') visit(m.value, { names: new Set(['arguments']), parent: inner });
        else visit(m.value, inner);
      }
    }
  }
  function visit(node, scope) {
    if (!node) return;
    switch (node.type) {
      case 'Identifier': ref(node, scope); return;
      case 'Literal': case 'ThisExpression': case 'Super': case 'MetaProperty': case 'PrivateIdentifier':
      case 'EmptyStatement': case 'DebuggerStatement': case 'BreakStatement': case 'ContinueStatement': case 'TemplateElement':
        return;
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': fn(node, scope); return;
      case 'ClassDeclaration': case 'ClassExpression': cls(node, scope); return;
      case 'VariableDeclaration': for (const d of node.declarations) { bindPat(d.id, scope); visit(d.init, scope); } return;
      case 'BlockStatement': block(node.body, scope); return;
      case 'StaticBlock': block(node.body, scope); return;
      case 'ForStatement': {
        let inner = scope;
        if (node.init && node.init.type === 'VariableDeclaration' && node.init.kind !== 'var') {
          const names = new Set(); for (const d of node.init.declarations) patNames(d.id, names);
          inner = { names, parent: scope };
        }
        visit(node.init, inner); visit(node.test, inner); visit(node.update, inner); visit(node.body, inner);
        return;
      }
      case 'ForInStatement': case 'ForOfStatement': {
        let inner = scope;
        if (node.left.type === 'VariableDeclaration') {
          if (node.left.kind !== 'var') { const names = new Set(); for (const d of node.left.declarations) patNames(d.id, names); inner = { names, parent: scope }; }
          for (const d of node.left.declarations) { bindPat(d.id, inner); visit(d.init, inner); }
        } else assignPat(node.left, scope);
        visit(node.right, inner); visit(node.body, inner);
        return;
      }
      case 'SwitchStatement': {
        visit(node.discriminant, scope);
        const all = []; for (const c of node.cases) all.push(...c.consequent);
        const names = new Set(); lexical(all, names);
        const inner = names.size ? { names, parent: scope } : scope;
        for (const c of node.cases) { visit(c.test, inner); for (const s of c.consequent) visit(s, inner); }
        return;
      }
      case 'TryStatement': {
        visit(node.block, scope);
        if (node.handler) {
          const names = new Set(); patNames(node.handler.param, names);
          const inner = { names, parent: scope };
          bindPat(node.handler.param, inner);
          visit(node.handler.body, inner);
        }
        visit(node.finalizer, scope);
        return;
      }
      case 'LabeledStatement': visit(node.body, scope); return;
      case 'MemberExpression': visit(node.object, scope); if (node.computed) visit(node.property, scope); return;
      case 'Property':
        if (node.computed) visit(node.key, scope);
        visit(node.value, scope);
        return;
      case 'AssignmentExpression':
        if (node.left.type === 'Identifier' || node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern') assignPat(node.left, scope);
        else visit(node.left, scope);
        visit(node.right, scope);
        return;
      case 'SequenceExpression': {
        const ex = node.expressions;
        for (let i = 1; i < ex.length; i++) {
          const prev = ex[i - 1];
          if (prev.type !== 'CallExpression' || prev.callee.type !== 'Identifier' || !prev.callee.name.startsWith('init_')) continue;
          const want = prev.callee.name.slice(5) + '_exports';
          let e = ex[i];
          if (e.type === 'CallExpression' && e.callee.type === 'Identifier' && e.arguments.length >= 1) e = e.arguments[0];
          if (e.type === 'Identifier' && e.name === want) guarded.add(e);
        }
        for (const e of ex) visit(e, scope);
        return;
      }
      case 'WithStatement': throw new Error('with statement');
    }
    // generic
    for (const k in node) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      const v = node[k];
      if (Array.isArray(v)) { for (const x of v) if (x && typeof x.type === 'string') visit(x, scope); }
      else if (v && typeof v.type === 'string') visit(v, scope);
    }
  }
  visit(stmt, null);
  return refs;
}

const WRAP = '(function (exports, require, module, __filename, __dirname) {';
export const COLD_PART = '//@berrry-cold-part\n';
const escapeNonAscii = (s) => s.replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

// -> {head, body, tail}: head = line 1 + wrapper, body = the script, tail = '\n})\n'.
function unwrap(src) {
  const nl = src.indexOf('\n');
  if (!/^\/\/ berrry-claude-ios-flat 2 /.test(src) || src.slice(nl + 1, nl + 1 + WRAP.length) !== WRAP)
    throw new Error('not a format-2 flat bundle (run flatten-claude-bundle.mjs --rewrap first)');
  const end = src.lastIndexOf('\n})');
  return { head: src.slice(0, nl + 1 + WRAP.length), body: src.slice(nl + 1 + WRAP.length, end), tail: src.slice(end) };
}

// -> {src, json}: the bundle with a lazy __ccBunfs, and the side file's text.
export function externalizeBunfs(src, sideName) {
  const start = src.indexOf('globalThis.__ccBunfs={');
  if (start < 0) throw new Error('no globalThis.__ccBunfs literal');
  const end = src.indexOf(';\n', start); // JSON.stringify output has no raw newline
  const lit = JSON.parse(src.slice(start + 'globalThis.__ccBunfs='.length, end));
  const json = escapeNonAscii(JSON.stringify(lit.files));
  const files = 'get files(){var p=__filename.slice(0,__filename.lastIndexOf("/")+1)+' + JSON.stringify(sideName) +
    ',t=globalThis.__ccReadText,v=JSON.parse(t?t(p):require("fs").readFileSync(p,"utf8"));' +
    'Object.defineProperty(this,"files",{value:v,writable:true,enumerable:true,configurable:true});return v}';
  const stub = 'globalThis.__ccBunfs={root:' + JSON.stringify(lit.root) + ',version:' + JSON.stringify(lit.version) + ',' + files + '}';
  return { src: src.slice(0, start) + stub + src.slice(end), json, count: Object.keys(lit.files).length };
}

// -> {src, cold, stats}. hot: Set of chunk file names ("chunk-xxxx.js") whose
// init ran before the prompt.
export function splitCold(src, hot, acorn, coldName) {
  const { head, body, tail } = unwrap(src);
  const ast = acorn.parse(body, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true });
  const top = new Set(), fnCount = new Map();
  for (const s of ast.body) {
    if (s.type === 'FunctionDeclaration') { top.add(s.id.name); fnCount.set(s.id.name, (fnCount.get(s.id.name) || 0) + 1); }
    else if (s.type === 'VariableDeclaration') {
      if (s.kind !== 'var') throw new Error(`top-level ${s.kind} at ${s.start}`);
      for (const d of s.declarations) { if (d.id.type !== 'Identifier') throw new Error(`top-level pattern at ${s.start}`); top.add(d.id.name); }
    } else if (s.type === 'ClassDeclaration') top.add(s.id.name);
  }
  for (const n of ['__ccLC', '__ccLCd', '__ccLP', '__ccLE', '__ccColdSrc']) if (top.has(n)) throw new Error(`name clash: ${n}`);
  const isTop = (n) => top.has(n);

  // Chunks: the statements since the previous init belong to the next init.
  const owner = new Array(ast.body.length), chunks = [];
  let pending = [];
  ast.body.forEach((s, i) => {
    pending.push(i);
    const d = s.type === 'VariableDeclaration' && s.declarations.length === 1 && s.declarations[0];
    const call = d && d.init;
    if (!call || call.type !== 'CallExpression' || call.callee.name !== '__esm') return;
    const obj = call.arguments[0], prop = obj && obj.type === 'ObjectExpression' && obj.properties.length === 1 && obj.properties[0];
    const ok = prop && prop.key.type === 'Literal' && prop.value.type === 'FunctionExpression' && !prop.value.generator && !prop.value.params.length;
    const key = ok ? prop.key.value : '';
    const c = { init: d.id.name, idx: i, prop, base: key.replace(/^.*\//, ''), hot: !ok || hot.has(key.replace(/^.*\//, '')) };
    chunks.push(c);
    for (const j of pending) owner[j] = c;
    pending = [];
  });
  const coldChunks = chunks.filter((c) => !c.hot);
  for (const c of coldChunks) if (top.has('__ccB_' + c.init.slice(5))) throw new Error(`name clash: __ccB_${c.init.slice(5)}`);

  // Top-level references of every statement; an `__export(X_exports, {...})`
  // getter table is lazy (read only through the exports object).
  const unguarded = new Set();
  const onEx = (n, guarded) => { if (!guarded) unguarded.add(n); };
  const refs = new Array(ast.body.length), lazy = new Array(ast.body.length);
  ast.body.forEach((s, i) => {
    const e = s.type === 'ExpressionStatement' && s.expression;
    if (e && e.type === 'CallExpression' && e.callee.name === '__export' && e.arguments.length === 2 && e.arguments[0].type === 'Identifier') {
      refs[i] = new Set([e.arguments[0].name]);
      lazy[i] = { exports: e.arguments[0].name, refs: freeRefs(e.arguments[1], isTop, onEx) };
    } else refs[i] = freeRefs(s, isTop, onEx);
  });

  // Cold candidates, then keep hot whatever hot code names, to a fixpoint.
  const coldFn = new Map();
  ast.body.forEach((s, i) => {
    const c = owner[i];
    if (s.type === 'FunctionDeclaration' && c && !c.hot && fnCount.get(s.id.name) === 1) coldFn.set(s.id.name, i);
  });
  const coldInit = new Set(coldChunks.map((c) => c.idx));
  const kept = [], work = [];
  const keep = (n) => { const i = coldFn.get(n); if (i === undefined) return; coldFn.delete(n); kept.push(n); work.push(i); };
  const scan = (i) => {
    for (const n of refs[i]) keep(n);
    if (!lazy[i]) return;
    const c = owner[i];
    const lazyOk = c && !c.hot && c.init.slice(5) + '_exports' === lazy[i].exports && !unguarded.has(lazy[i].exports);
    if (!lazyOk) for (const n of lazy[i].refs) keep(n);
  };
  ast.body.forEach((s, i) => {
    if (coldInit.has(i)) return;
    if (s.type === 'FunctionDeclaration' && coldFn.get(s.id.name) === i) return;
    scan(i);
  });
  while (work.length) scan(work.pop());

  // Emit.
  const edits = []; // [start, end, text] in body coordinates, ascending
  const coldParts = [], declared = [];
  let coldFnBytes = 0, coldInitBytes = 0;
  ast.body.forEach((s, i) => {
    if (s.type === 'FunctionDeclaration' && coldFn.get(s.id.name) === i) {
      coldParts.push(s.id.name + '=' + body.slice(s.start, s.end) + ';\n');
      declared.push(s.id.name);
      edits.push([s.start, s.end, '']);
      coldFnBytes += s.end - s.start;
    } else if (coldInit.has(i)) {
      const c = owner[i], fnv = c.prop.value, b = '__ccB_' + c.init.slice(5);
      coldParts.push(b + '=' + (fnv.async ? 'async ' : '') + 'function()' + body.slice(fnv.body.start, fnv.body.end) + ';\n');
      declared.push(b);
      const id = JSON.stringify(c.base.replace(/^chunk-|\.js$/g, ''));
      edits.push([fnv.body.start, fnv.body.end, `{return __ccLC(${id}),${b}()}`]);
      if (fnv.async) edits.push([c.prop.start, c.prop.start + 'async'.length, '']);
      coldInitBytes += fnv.body.end - fnv.body.start;
    }
  });
  edits.sort((a, b) => a[0] - b[0]);
  // The loader: the cold file sits next to this one. A host may supply
  // __ccLoadCold(path, evaluate, why) (8-bit read, timing; it may have
  // evaluated some or all of the parts ahead, see __ccColdReady); else fs.
  // __ccColdReady(path, evaluate) tells the host where the cold file is and
  // how to evaluate (a part of) it, so it can preload it while idle.
  const loader =
    'var __ccLCd' + declared.map((n) => ',' + n).join('') + ';\n' +
    'var __ccLP=__filename.slice(0,__filename.lastIndexOf("/")+1)+' + JSON.stringify(coldName) + ',' +
    '__ccLE=__ccColdSrc=>{"use strict";eval(__ccColdSrc)};\n' +
    'function __ccLC(w){(globalThis.__ccColdInits||(globalThis.__ccColdInits=[])).push(w);if(__ccLCd)return;' +
    'globalThis.__ccLoadCold?globalThis.__ccLoadCold(__ccLP,__ccLE,w):__ccLE(require("fs").readFileSync(__ccLP,"latin1"));__ccLCd=1}\n' +
    'if(globalThis.__ccColdReady)globalThis.__ccColdReady(__ccLP,__ccLE);\n';
  const out = [];
  let at = 0;
  // Insert the loader after the leading comments (hoisting makes the place moot).
  const firstStmt = ast.body.length ? ast.body[0].start : 0;
  out.push(body.slice(0, firstStmt), loader);
  at = firstStmt;
  for (const [s, e, t] of edits) { out.push(body.slice(at, s), t); at = e; }
  out.push(body.slice(at));
  const version = (head.match(/version=(\S+)/) || [])[1] || 'unknown';
  // COLD_PART lines cut the file into ~512 KB pieces a host may evaluate one
  // at a time (each piece is whole assignment statements).
  const joined = coldParts.join('');
  if (joined.includes(COLD_PART)) throw new Error('cold part marker found in the cold code');
  const pieces = [];
  let size = 0;
  for (const part of coldParts) {
    if (size >= 512 * 1024) { pieces.push(COLD_PART); size = 0; }
    pieces.push(part); size += part.length;
  }
  const cold = `// berrry-claude-ios-flat cold version=${version}: evaluated by ${'__ccLC'} in the hot file's scope\n` + pieces.join('');
  return {
    src: head + out.join('') + tail, cold,
    stats: { chunks: chunks.length, coldChunks: coldChunks.length, coldFns: declared.length - coldChunks.length, kept: kept.length,
      keptNames: kept, unguardedExports: [...unguarded], coldFnBytes, coldInitBytes },
  };
}

// hoistInitFns: JSC compiles a function lazily on its first call and, once a GC
// has dropped the SourceProviderCache (always, during Claude Code's startup),
// re-lexes every nested function body inside it. An __esm init body runs once
// and is mostly nested factories (__commonJS module bodies, helpers, schema
// callbacks), so each init call re-lexes about all its bytes. This pass moves
// each outermost function expression of an init body (>= min bytes) to a
// top-level `var __hiN=...` right before that chunk's
// `var init_chunk_X=__esm(...)`; the init body keeps a reference. An init body
// runs at most once, so the semantics stay:
//  - one function object, as before (skipped inside loops and class bodies,
//    where one would be made per iteration or per class evaluation);
//  - skipped if it closes over a binding of the init body, or (arrow) uses
//    this/arguments/super/new.target;
//  - skipped for object-literal methods/getters/setters and class members;
//  - Function.name kept: an inferred name is re-inferred with
//    ({"name": fn}).name, an anonymous function stays anonymous with (0, fn);
//  - skipped for an init body containing a direct eval.
// Patterns to re-check on an upgrade: the `__esm({"<path>"(){...}})` shape.
// -> {src, stats}
export function hoistInitFns(src, acorn, min = 200) {
  const { head, body, tail } = unwrap(src);
  if (/\b__hi\d+\b/.test(body)) throw new Error('hoist: name clash (__hiN already used)');
  const ast = acorn.parse(body, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true });
  const isFn = (n) => n && (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression' || n.type === 'FunctionDeclaration');
  const LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement']);
  const kids = (n, cb) => {
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end') continue;
      const v = n[k];
      if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') cb(c, k); }
      else if (v && typeof v.type === 'string') cb(v, k);
    }
  };
  const pat = (p, out) => {
    if (!p) return out;
    if (p.type === 'Identifier') out.push(p.name);
    else if (p.type === 'ObjectPattern') p.properties.forEach((q) => pat(q.type === 'RestElement' ? q.argument : q.value, out));
    else if (p.type === 'ArrayPattern') p.elements.forEach((q) => pat(q, out));
    else if (p.type === 'RestElement') pat(p.argument, out);
    else if (p.type === 'AssignmentPattern') pat(p.left, out);
    return out;
  };
  // bindings declared in the init body (any block depth, not in nested functions)
  const initLocals = (b) => {
    const s = new Set();
    (function rec(n) {
      if (isFn(n)) { if (n.type === 'FunctionDeclaration' && n.id) s.add(n.id.name); return; }
      if (n.type === 'VariableDeclaration') n.declarations.forEach((d) => pat(d.id, []).forEach((x) => s.add(x)));
      else if (n.type === 'ClassDeclaration' && n.id) s.add(n.id.name);
      else if (n.type === 'CatchClause' && n.param) pat(n.param, []).forEach((x) => s.add(x));
      if (n.type === 'ClassExpression' || n.type === 'ClassDeclaration') {
        if (n.superClass) rec(n.superClass);
        n.body.body.forEach((m) => { if (m.computed) rec(m.key); if (m.value && !isFn(m.value)) rec(m.value); });
        return;
      }
      kids(n, rec);
    })(b);
    return s;
  };
  // Does F name a binding in `locals` it does not declare itself? (Conservative:
  // a name declared anywhere in an enclosing function inside F shadows it in
  // all of F's subtree only when that function declares it.)
  const capturesLocal = (F, locals) => {
    if (!locals.size) return false;
    let hit = false;
    const declared = [];
    const declsOf = (fn) => {
      const set = new Set();
      fn.params.forEach((p) => pat(p, []).forEach((x) => set.add(x)));
      if (fn.id) set.add(fn.id.name);
      (function rec(n) {
        if (n !== fn.body && isFn(n)) { if (n.type === 'FunctionDeclaration' && n.id) set.add(n.id.name); return; }
        if (n.type === 'VariableDeclaration') n.declarations.forEach((d) => pat(d.id, []).forEach((x) => set.add(x)));
        else if ((n.type === 'ClassDeclaration' || n.type === 'ClassExpression') && n.id) set.add(n.id.name);
        else if (n.type === 'CatchClause' && n.param) pat(n.param, []).forEach((x) => set.add(x));
        kids(n, rec);
      })(fn.body);
      return set;
    };
    (function visit(n, parent, key) {
      if (hit) return;
      if (isFn(n)) { declared.push(declsOf(n)); kids(n, (c, k) => visit(c, n, k)); declared.pop(); return; }
      if (n.type === 'Identifier') {
        if (parent && ((parent.type === 'MemberExpression' && key === 'property' && !parent.computed) ||
          ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && key === 'key' && !parent.computed) ||
          parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement')) return;
        if (locals.has(n.name) && !declared.some((s) => s.has(n.name))) hit = true;
        return;
      }
      kids(n, (c, k) => visit(c, n, k));
    })(F, null, null);
    return hit;
  };
  const arrowLexical = (F) => {
    let hit = false;
    (function rec(n) {
      if (hit) return;
      if (n !== F && (n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration')) return;
      if (n.type === 'ThisExpression' || n.type === 'Super' || n.type === 'MetaProperty' || (n.type === 'Identifier' && n.name === 'arguments')) { hit = true; return; }
      if (n.type === 'ClassExpression' || n.type === 'ClassDeclaration') { if (n.superClass) rec(n.superClass); n.body.body.forEach((m) => { if (m.computed) rec(m.key); }); return; }
      kids(n, rec);
    })(F);
    return hit;
  };
  const inferredName = (F, parent, key) => {
    if (F.id) return null;
    if (!parent) return '';
    if (parent.type === 'AssignmentExpression' && key === 'right' && parent.operator === '=' && parent.left.type === 'Identifier') return parent.left.name;
    if (parent.type === 'VariableDeclarator' && key === 'init' && parent.id.type === 'Identifier') return parent.id.name;
    if (parent.type === 'AssignmentPattern' && key === 'right' && parent.left.type === 'Identifier') return parent.left.name;
    if (parent.type === 'Property' && key === 'value' && !parent.computed) return parent.key.type === 'Identifier' ? parent.key.name : String(parent.key.value);
    if (parent.type === 'PropertyDefinition' && key === 'value') return undefined;
    return '';
  };
  const edits = [];
  const st = { inits: 0, hoisted: 0, hoistedBytes: 0, chunks: 0, skipped: { loop: 0, capture: 0, lexical: 0, method: 0, small: 0, classField: 0, eval: 0 } };
  for (const stmt of ast.body) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const d of stmt.declarations) {
      const c = d.init;
      if (!(c && c.type === 'CallExpression' && c.callee.type === 'Identifier' && c.callee.name === '__esm')) continue;
      const prop = c.arguments[0] && c.arguments[0].properties && c.arguments[0].properties[0];
      if (!prop || !prop.value || prop.value.type !== 'FunctionExpression') continue;
      const fn = prop.value;
      st.inits++;
      if (/\beval\s*\(/.test(body.slice(fn.body.start, fn.body.end))) { st.skipped.eval++; continue; }
      // a directive prologue would make the moved functions change strictness
      if (fn.body.body.length && fn.body.body[0].directive) { st.skipped.directive = (st.skipped.directive || 0) + 1; continue; }
      const locals = initLocals(fn.body);
      const hoisted = [];
      (function walk(n, parent, key, inLoop) {
        if (isFn(n) && n.type !== 'FunctionDeclaration') {
          if (parent && ((parent.type === 'Property' && (parent.method || parent.kind !== 'init')) || parent.type === 'MethodDefinition')) { st.skipped.method++; return; }
          if (n.end - n.start < min) { st.skipped.small++; return; }
          if (inLoop) { st.skipped.loop++; return; }
          const nm = inferredName(n, parent, key);
          if (nm === undefined) { st.skipped.classField++; return; }
          if (n.type === 'ArrowFunctionExpression' && arrowLexical(n)) { st.skipped.lexical++; return; }
          if (capturesLocal(n, locals)) { st.skipped.capture++; return; }
          const id = '__hi' + st.hoisted++;
          const text = body.slice(n.start, n.end);
          hoisted.push(nm ? `${id}=({${JSON.stringify(nm)}:${text}})[${JSON.stringify(nm)}]` : `${id}=(0,${text})`);
          edits.push([n.start, n.end, id]);
          st.hoistedBytes += n.end - n.start;
          return;
        }
        if (n.type === 'FunctionDeclaration') return;
        if (n.type === 'ClassExpression' || n.type === 'ClassDeclaration' || n.type === 'ClassBody') { kids(n, (ch, k) => walk(ch, n, k, true)); return; }
        const loop = inLoop || LOOPS.has(n.type);
        kids(n, (ch, k) => walk(ch, n, k, loop));
      })(fn.body, null, null, false);
      if (hoisted.length) { edits.push([stmt.start, stmt.start, 'var ' + hoisted.join(',\n') + ';\n']); st.chunks++; }
    }
  }
  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  let at = 0;
  for (const [s, e, t] of edits) { out.push(body.slice(at, s), t); at = e; }
  out.push(body.slice(at));
  return { src: head + out.join('') + tail, stats: st };
}

// applyStubs (flatten-claude-bundle.mjs --stubs MANIFEST, opt-in): a stub
// manifest, {"version", "items": [...]}, two kinds of item:
//  {"id", "kind":"lazy", "chunk":"chunk-x.js" | "match":["substring of its init body", ...]}
//     The chunk's __esm init no longer runs when an importer's init runs; it
//     runs on first use: `init_X()` statements of other init bodies become
//     `void 0`, each top-level function of X named from another chunk starts
//     with `init_X();`, and each cross-chunk read of a name X's init assigns
//     becomes `(init_X(),name)`. Refused (bundle unchanged for that item) when
//     X's init is called from the program top level, another chunk writes or
//     names a class of X, or X's init body does more than declare, assign its
//     own names, call init_*() and the export helper.
//  {"id", "kind":"stub", "match":["substring", ...], "returns":"false"|"throw", "why"}
//     The one top-level function whose text has every substring becomes
//     `{__berrryStub("<id>",<throw?>);return <returns>}` (logs once to stderr;
//     "throw" throws "<id>: unavailable on this host"). 0 or >1 matches: refused.
// Chunk names are content hashes: a manifest is for one Claude Code version
// (its "version" must match the bundle's). -> {src, report, stats}
export function applyStubs(src, man, acorn) {
  const { head, body, tail } = unwrap(src);
  const version = (head.match(/version=(\S+)/) || [])[1];
  if (man.version && man.version !== version) throw new Error(`stubs: manifest is for ${man.version}, bundle is ${version}`);
  if (/\b__berrryStub\b/.test(body)) throw new Error('stubs: name clash (__berrryStub)');
  const ast = acorn.parse(body, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true });
  const isFn = (n) => n && (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression');
  const kids = (n, cb) => { for (const k in n) { if (k === 'type' || k === 'start' || k === 'end') continue; const v = n[k]; if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === 'string') cb(c, k); } else if (v && typeof v.type === 'string') cb(v, k); } };
  const pat = (p, out) => { if (!p) return out; if (p.type === 'Identifier') out.push(p.name); else if (p.type === 'ObjectPattern') p.properties.forEach((q) => pat(q.type === 'RestElement' ? q.argument : q.value, out)); else if (p.type === 'ArrayPattern') p.elements.forEach((q) => pat(q, out)); else if (p.type === 'RestElement') pat(p.argument, out); else if (p.type === 'AssignmentPattern') pat(p.left, out); return out; };
  const esmOf = (stmt) => { const res = []; if (stmt.type !== 'VariableDeclaration') return res; for (const d of stmt.declarations) { const c = d.init; if (c && c.type === 'CallExpression' && c.callee.type === 'Identifier' && c.callee.name === '__esm') { const prop = c.arguments[0].properties[0]; res.push({ name: d.id.name, key: String(prop.key.value || prop.key.name).replace(/^.*\//, ''), fn: prop.value }); } } return res; };
  const exportHelpers = new Set(['__export']);
  for (const m of body.matchAll(/(?:^|[;,\s])([\w$]+)=\(target,all\)=>\{for\(var name in all\)/gm)) exportHelpers.add(m[1]);
  const stmtChunk = new Array(ast.body.length);
  let cur = '(tail)';
  for (let i = ast.body.length - 1; i >= 0; i--) { const e = esmOf(ast.body[i]); if (e.length) cur = e[e.length - 1].key; stmtChunk[i] = cur; }
  const sym = Object.create(null), chunks = {};
  for (let i = 0; i < ast.body.length; i++) {
    const s = ast.body[i], c = stmtChunk[i];
    const ch = chunks[c] || (chunks[c] = { fns: [], init: null });
    if (s.type === 'FunctionDeclaration') { sym[s.id.name] = { chunk: c, kind: 'fn' }; ch.fns.push(s); }
    else if (s.type === 'ClassDeclaration') sym[s.id.name] = { chunk: c, kind: 'class' };
    else if (s.type === 'VariableDeclaration') for (const d of s.declarations) for (const nm of pat(d.id, [])) sym[nm] = { chunk: c, kind: 'var' };
    for (const e of esmOf(s)) { (chunks[e.key] || (chunks[e.key] = { fns: [], init: null })).init = e; sym[e.name] = { chunk: e.key, kind: 'init' }; }
  }
  const initByStart = {};
  for (const [c, ch] of Object.entries(chunks)) if (ch.init) initByStart[ch.init.fn.start] = c;
  // cross-chunk references: name -> [{node, parent, key, chunk, inInit, depth}]
  const refs = Object.create(null), scopes = [];
  let curChunk = null, curInit = null, depth = 0;
  const declsOf = (fnNode) => { const set = new Set(); for (const p of fnNode.params) pat(p, []).forEach((n) => set.add(n)); if (fnNode.type === 'FunctionExpression' && fnNode.id) set.add(fnNode.id.name);
    (function rec(n) { if (n !== fnNode.body && isFn(n)) { if (n.type === 'FunctionDeclaration' && n.id) set.add(n.id.name); return; } if (n.type === 'VariableDeclaration') for (const d of n.declarations) pat(d.id, []).forEach((x) => set.add(x)); else if (n.type === 'ClassDeclaration' && n.id) set.add(n.id.name); else if (n.type === 'CatchClause' && n.param) pat(n.param, []).forEach((x) => set.add(x)); kids(n, rec); })(fnNode.body); return set; };
  const isLocal = (name) => { for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].has(name)) return true; return false; };
  function visit(n, parent, key) {
    if (isFn(n)) { const w = curInit; curInit = initByStart[n.start] || null; depth++; scopes.push(declsOf(n)); for (const p of n.params) visit(p, n, 'params'); visit(n.body, n, 'body'); scopes.pop(); depth--; curInit = w; return; }
    if (n.type === 'Identifier') {
      if (parent && ((parent.type === 'MemberExpression' && key === 'property' && !parent.computed) || ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && key === 'key' && !parent.computed) || parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement')) return;
      const s = sym[n.name];
      if (s && s.chunk !== curChunk && !isLocal(n.name)) (refs[n.name] || (refs[n.name] = [])).push({ node: n, parent, key, chunk: curChunk, inInit: depth === 1 ? curInit : null, depth });
      return;
    }
    if (n.type === 'Property' && n.shorthand) { visit(n.value, n, 'value'); return; }
    kids(n, (c, k) => visit(c, n, k));
  }
  for (let i = 0; i < ast.body.length; i++) { curChunk = stmtChunk[i]; curInit = null; depth = 0; visit(ast.body[i], null, null); }
  const edits = [], report = [];
  const findChunk = (item) => {
    if (item.chunk) return chunks[item.chunk] ? [item.chunk] : [];
    return Object.entries(chunks).filter(([, ch]) => ch.init && item.match.every((m) => body.slice(ch.init.fn.start, ch.init.fn.end).includes(m))).map(([c]) => c);
  };
  function lazy(item) {
    const hits = findChunk(item);
    if (hits.length !== 1) return { refused: `chunk match count ${hits.length}` };
    const c = hits[0], ch = chunks[c], I = ch.init.name, assigned = new Set(), bad = [];
    for (const st of ch.init.fn.body.body) {
      if (st.type === 'VariableDeclaration') { st.declarations.forEach((d) => pat(d.id, []).forEach((x) => assigned.add(x))); continue; }
      const ex = st.type === 'ExpressionStatement' ? st.expression : null;
      const parts = ex ? (ex.type === 'SequenceExpression' ? ex.expressions : [ex]) : [];
      const ok = ex && parts.every((p) => (p.type === 'AssignmentExpression' && p.operator === '=' && p.left.type === 'Identifier' && sym[p.left.name] && sym[p.left.name].chunk === c) ||
        (p.type === 'CallExpression' && p.callee.type === 'Identifier' && (/^init_/.test(p.callee.name) || (exportHelpers.has(p.callee.name) && p.arguments[0] && p.arguments[0].type === 'Identifier' && sym[p.arguments[0].name] && sym[p.arguments[0].name].chunk === c))));
      if (!ok) { bad.push(body.slice(st.start, st.start + 80)); continue; }
      parts.forEach((p) => { if (p.type === 'AssignmentExpression') assigned.add(p.left.name); });
    }
    if (bad.length) return { refused: 'init side effects', chunk: c };
    const local = [];
    for (const r of refs[I] || []) {
      if (r.depth === 0) return { refused: 'init called from program top level', chunk: c };
      if (r.inInit && r.parent && r.parent.type === 'CallExpression' && r.parent.callee === r.node) local.push([r.parent.start, r.parent.end, 'void 0']);
    }
    for (const [name, list] of Object.entries(refs)) {
      const s = sym[name];
      if (s.chunk !== c || s.kind === 'init') continue;
      for (const r of list) {
        if (r.parent && ((r.parent.type === 'AssignmentExpression' && r.key === 'left') || r.parent.type === 'UpdateExpression')) return { refused: `cross-chunk write to ${name}`, chunk: c };
        if (s.kind === 'class') return { refused: `cross-chunk ref to class ${name}`, chunk: c };
        if (s.kind === 'var' && assigned.has(name)) {
          if (r.parent && r.parent.type === 'Property' && r.parent.shorthand) local.push([r.parent.start, r.parent.end, `${name}:(${I}(),${name})`]);
          else local.push([r.node.start, r.node.end, `(${I}(),${name})`]);
        }
      }
    }
    let guarded = 0;
    for (const f of ch.fns) if (refs[f.id.name]) { local.push([f.body.start + 1, f.body.start + 1, `${I}();`]); guarded++; }
    edits.push(...local);
    return { chunk: c, init: I, guardedFns: guarded, edits: local.length };
  }
  function stub(item) {
    const hits = [];
    for (const ch of Object.values(chunks)) for (const f of ch.fns) { const t = body.slice(f.start, f.end); if (item.match.every((m) => t.includes(m))) hits.push(f); }
    if (hits.length !== 1) return { refused: `function match count ${hits.length}` };
    const f = hits[0], thr = item.returns === 'throw';
    edits.push([f.body.start, f.body.end, `{__berrryStub(${JSON.stringify(item.id)},${thr});${thr ? '' : 'return ' + item.returns}}`]);
    return { fn: f.id.name };
  }
  for (const item of man.items) report.push({ id: item.id, kind: item.kind, ...(item.kind === 'lazy' ? lazy(item) : stub(item)) });
  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (let i = 1; i < edits.length; i++) if (edits[i][0] < edits[i - 1][1]) throw new Error('stubs: overlapping edits at ' + edits[i][0]);
  const prelude = 'var __berrryStubSeen={};function __berrryStub(id,thr){if(!__berrryStubSeen[id]){__berrryStubSeen[id]=1;try{process.stderr.write("[berrry-stub] reached "+id+"\\n")}catch(e){}}if(thr)throw Error(id+": unavailable on this host")}\n';
  const firstStmt = ast.body.length ? ast.body[0].start : 0;
  const out = [body.slice(0, firstStmt), prelude];
  let at = firstStmt;
  for (const [s, e, t] of edits) { out.push(body.slice(at, s), t); at = e; }
  out.push(body.slice(at));
  const applied = report.filter((r) => !r.refused).length;
  return { src: head + out.join('') + tail, report, stats: { items: report.length, applied, refused: report.length - applied, edits: edits.length } };
}

// benchDropPlugins (flatten-claude-bundle.mjs --bench-drop-plugins NAMES|all):
// BENCH ONLY, to price each built-in plugin's startup cost. Removes the
// `<reg>("cc-plugin-NAME",()=>(init_chunk_X(),__toCommonJS(...)))`
// registrations named (comma-separated, without the cc-plugin- prefix) and
// marks line 1 `bench-only`. Such a bundle is not Claude Code as shipped:
// never upload or stage it (prepare-claude-ios.sh never passes the flag).
// spec 'time': drop nothing; each plugin's load writes
// `[bench-plugin] NAME N.Nms` to stderr when Claude Code loads it.
export function benchDropPlugins(src, spec) {
  const time = spec === 'time';
  const want = spec === 'all' || time ? null : new Set(spec.split(',').map((s) => s.replace(/^cc-plugin-/, '')));
  const dropped = [];
  src = src.replace(/([\w$]+)\("cc-plugin-([\w-]+)",\(\)=>(\(init_chunk_\w+\(\),__toCommonJS\(chunk_\w+_exports\)\))\)/g, (m, fn, name, load) => {
    if (time) {
      dropped.push(name);
      return `${fn}("cc-plugin-${name}",()=>{var t=performance.now(),r=${load};process.stderr.write("[bench-plugin] ${name} "+(performance.now()-t).toFixed(1)+"ms\\n");return r})`;
    }
    if (want && !want.has(name)) return m;
    dropped.push(name);
    return 'void 0';
  });
  if (want) for (const n of want) if (!dropped.includes(n)) throw new Error(`bench-drop-plugins: no registration for cc-plugin-${n}`);
  const nl = src.indexOf('\n');
  return { src: src.slice(0, nl) + ' bench-only' + src.slice(nl), dropped };
}

// toProgram (flatten-claude-bundle.mjs --program): drop the CommonJS wrapper,
// so the host evaluates the file as a program (one parse of the body instead
// of a syntax check of the wrapper's body plus a full parse when it is
// called). Line 1 ends in ` program`; the host then provides exports,
// require, module, __filename and __dirname as globals, and the bundle's
// top-level names become global bindings. Refused when one of them would
// shadow a name the host or JS defines globally (GLOBALS: the names checked).
export const PROGRAM_GLOBALS = ['exports', 'require', 'module', '__filename', '__dirname', 'process', 'Buffer', 'global', 'globalThis',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'queueMicrotask', 'console', 'fetch',
  'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'Bun', 'navigator', 'performance', 'crypto', 'structuredClone', 'atob', 'btoa',
  'AbortController', 'AbortSignal', 'Event', 'EventTarget', 'Headers', 'Request', 'Response', 'FormData', 'Blob', 'File', 'WebSocket',
  'ReadableStream', 'WritableStream', 'TransformStream', 'MessageChannel', 'BroadcastChannel', 'Worker', 'Intl', 'WeakRef', 'Iterator'];
export function toProgram(src, acorn, extraGlobals = []) {
  const { head, body } = unwrap(src);
  const line1 = head.slice(0, head.indexOf('\n'));
  const ast = acorn.parse(body, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true });
  const reserved = new Set([...PROGRAM_GLOBALS, ...extraGlobals, ...Object.getOwnPropertyNames(globalThis)]);
  const clash = [];
  for (const s of ast.body) {
    if (s.type === 'ReturnStatement') throw new Error('program: top-level return');
    const names = s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration' ? [s.id.name]
      : s.type === 'VariableDeclaration' ? s.declarations.map((d) => d.id.name) : [];
    for (const n of names) if (reserved.has(n) || /^__host|^__berrry(?!Stub)/.test(n)) clash.push(n);
  }
  if (clash.length) throw new Error('program: top-level names would shadow globals: ' + clash.slice(0, 10).join(' '));
  // top-level this/arguments would change meaning
  let bad = null;
  (function rec(n) {
    if (bad || !n || typeof n.type !== 'string') return;
    if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'PropertyDefinition' || n.type === 'StaticBlock' || n.type === 'MethodDefinition') return;
    if (n.type === 'ThisExpression' || (n.type === 'Identifier' && n.name === 'arguments') || n.type === 'MetaProperty') { bad = n; return; }
    for (const k in n) { if (k === 'type' || k === 'start' || k === 'end') continue; const v = n[k]; if (Array.isArray(v)) v.forEach(rec); else if (v && typeof v.type === 'string') rec(v); }
  })(ast);
  if (bad) throw new Error(`program: top-level ${bad.type} at ${bad.start}`);
  return { src: line1 + ' program\n' + body + '\n', names: ast.body.length };
}
