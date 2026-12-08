#!/usr/bin/env node
// Split the flattened Claude Code bundle (tools/ios/flatten-claude-bundle.mjs
// output, build/claude-ios/<v>/cli.js) into global-script chunks QuickJS can
// compile.
//
// Why: the flat bundle is one CommonJS body with 103,834 top-level bindings
// (2.1.310: 46,112 var + 57,722 function declarations; 2.1.337: 146,863 in
// 7 chunks). Flat format 1 (no wrapper) and 2 (CommonJS wrapper on line 2)
// both work. QuickJS keeps a
// function's locals and a script's global bindings in 16-bit indexes
// (JS_MAX_LOCAL_VARS 65534), so as one function it fails with "too many local
// variables" and as one global script with "too many closure variables".
// Several global scripts share one global scope (a later script's `var x`
// binds the same cell an earlier script's reference was waiting on), so the
// body is cut at top-level statement boundaries into scripts that each name
// fewer than LIMIT distinct identifiers:
//
//   1. every top-level function declaration (hoisted anyway, so moving them
//      first keeps the meaning),
//   2. `var a, b, ...;` for every top-level var name, so a read before the
//      original declaration runs gives undefined as before, not a
//      ReferenceError,
//   3. every other top-level statement, in source order.
//
// The CommonJS wrapper's parameters (exports, require, module, __filename,
// __dirname) become globals that the host sets before the first chunk.
//
//   node tools/baremetal/claude/split-bundle.mjs <cli.js> <out.chunks>
//
// Output: header line ("// berrry-claude-ios-flat 1 ... format=qjs-chunks"), one "#chunk OFFSET LENGTH" line per chunk (offsets are
// absolute in the file), a "#names" line listing top-level names (for the
// host's collision check), then the chunk sources. Needs acorn 8.15.0
// (installed into ~/.cache/berrry/acorn on first use; a Mac build tool,
// nothing of it ships). The output is user-local like cli.js: never commit it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [, , inFile, outFile] = process.argv;
if (!inFile || !outFile) {
  console.error('usage: split-bundle.mjs <cli.js> <out.chunks>');
  process.exit(2);
}
const LIMIT = +(process.env.SPLIT_LIMIT || 60000);
const ACORN_VERSION = '8.15.0';
const acornDir = process.env.ACORN_DIR || path.join(os.homedir(), '.cache/berrry/acorn');
const pkg = path.join(acornDir, 'node_modules/acorn/package.json');
if (!fs.existsSync(pkg) || JSON.parse(fs.readFileSync(pkg, 'utf8')).version !== ACORN_VERSION) {
  console.error(`installing acorn ${ACORN_VERSION} into ${acornDir}`);
  execFileSync('npm', ['install', '--no-save', '--no-audit', '--no-fund', '--prefix', acornDir, `acorn@${ACORN_VERSION}`], { stdio: 'inherit' });
}
const acorn = createRequire(pkg)('acorn');

const t0 = Date.now();
let src = fs.readFileSync(inFile, 'latin1'); // the flat bundle is pure ASCII
// Format 2 (flatten-claude-bundle.mjs since the iOS mmap work, so every
// bundle built with it, 2.1.337 included): line 1 is the marker, line 2 opens
// the CommonJS wrapper and the file ends in `\n})\n`. Blank the wrapper's
// open and close with spaces (offsets stay put) so the body parses as the
// same top-level statements format 1 had. Its last statement,
// `(globalThis.__ccDeferEntry||function(f){f()})(main)`, runs the entry
// directly on this host (nothing sets __ccDeferEntry). `program` bundles
// (--program) have no wrapper and parse as they are.
const WRAP = '(function (exports, require, module, __filename, __dirname) {';
let format = 1;
{
  const nl = src.indexOf('\n');
  const m = src.slice(0, nl).match(/^\/\/ berrry-claude-ios-flat (\d+) /);
  if (m && m[1] === '2' && !/ program$/.test(src.slice(0, nl))) {
    if (src.slice(nl + 1, nl + 1 + WRAP.length) !== WRAP) throw new Error('format 2 bundle without the CommonJS wrapper on line 2');
    const end = src.lastIndexOf('\n})');
    if (end < 0 || src.slice(end).trim() !== '})') throw new Error('format 2 bundle does not end in \\n})');
    src = src.slice(0, nl + 1) + ' '.repeat(WRAP.length) + src.slice(nl + 1 + WRAP.length, end) + '\n';
    format = 2;
  } else if (m) format = +m[1];
}
const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
console.error(`parsed ${src.length} bytes (flat format ${format}), ${ast.body.length} top-level statements in ${Date.now() - t0} ms`);

// Identifier names a statement mentions (an over-approximation of the
// globals it binds or references: locals with the same name count too).
function names(node, out) {
  const stack = [node];
  while (stack.length) {
    const n = stack.pop();
    if (!n || typeof n.type !== 'string') continue;
    if (n.type === 'Identifier') { out.add(n.name); continue; }
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
      const v = n[k];
      if (n.type === 'MemberExpression' && k === 'property' && !n.computed) continue;
      if ((n.type === 'Property' || n.type === 'MethodDefinition' || n.type === 'PropertyDefinition') && k === 'key' && !n.computed) continue;
      if ((n.type === 'LabeledStatement' || n.type === 'BreakStatement' || n.type === 'ContinueStatement') && k === 'label') continue;
      if (Array.isArray(v)) { for (const x of v) if (x && typeof x === 'object') stack.push(x); }
      else if (v && typeof v === 'object' && typeof v.type === 'string') stack.push(v);
    }
  }
  return out;
}
function patternNames(p, out) {
  if (!p) return;
  if (p.type === 'Identifier') out.push(p.name);
  else if (p.type === 'ObjectPattern') p.properties.forEach((q) => patternNames(q.type === 'RestElement' ? q.argument : q.value, out));
  else if (p.type === 'ArrayPattern') p.elements.forEach((q) => patternNames(q, out));
  else if (p.type === 'RestElement') patternNames(p.argument, out);
  else if (p.type === 'AssignmentPattern') patternNames(p.left, out);
}

const funcs = [], rest = [], varNames = [], topNames = new Set();
for (const s of ast.body) {
  if (s.type === 'FunctionDeclaration') { funcs.push(s); topNames.add(s.id.name); continue; }
  if (s.type === 'VariableDeclaration') {
    if (s.kind !== 'var') throw new Error(`top-level ${s.kind} at ${s.start}: chunks would not share it`);
    for (const d of s.declarations) { const ns = []; patternNames(d.id, ns); ns.forEach((x) => { if (!topNames.has(x)) varNames.push(x); topNames.add(x); }); }
  }
  if (s.type === 'ReturnStatement') throw new Error('top-level return: cannot run as a global script');
  rest.push(s);
}

const chunks = []; // source strings
function group(stmts, text) {
  let cur = [], set = new Set();
  const flush = () => { if (cur.length) chunks.push(cur.join('\n') + '\n'); cur = []; set = new Set(); };
  for (const s of stmts) {
    const own = names(s, new Set());
    let added = 0;
    for (const x of own) if (!set.has(x)) added++;
    if (cur.length && set.size + added > LIMIT) flush();
    for (const x of own) set.add(x);
    cur.push(text(s));
  }
  flush();
}
const slice = (s) => src.slice(s.start, s.end);
group(funcs, slice);
const firstFuncChunks = chunks.length;
for (let i = 0; i < varNames.length; i += LIMIT) chunks.push('var ' + varNames.slice(i, i + LIMIT).join(',') + ';\n');
const varChunks = chunks.length - firstFuncChunks;
group(rest, slice);

// Header: everything before the first chunk, fixed-width offsets so the
// header length is known before they are filled in.
const version = (src.slice(0, 200).match(/version=(\S+)/) || [])[1] || 'unknown';
// Starts with the flat bundle's marker, so hosts/ios/ClaudeHost/js/bootstrap.js
// takes its H.compileFile path unchanged; format= tells the host the rest.
const head0 = `// berrry-claude-ios-flat 1 version=${version} format=qjs-chunks chunks=${chunks.length} limit=${LIMIT}\n`;
const namesLine = '#names ' + [...topNames].join(',') + '\n';
const idxLen = chunks.length * ('#chunk '.length + 12 + 1 + 12 + 1);
let off = head0.length + idxLen + namesLine.length;
let index = '';
for (const c of chunks) { index += `#chunk ${String(off).padStart(12, '0')} ${String(c.length).padStart(12, '0')}\n`; off += c.length; }
const out = fs.openSync(outFile, 'w');
fs.writeSync(out, head0 + index + namesLine, null, 'latin1');
for (const c of chunks) fs.writeSync(out, c, null, 'latin1');
fs.closeSync(out);
console.error(`${chunks.length} chunks (${firstFuncChunks} function, ${varChunks} var, ${chunks.length - firstFuncChunks - varChunks} statement), ` +
  `${funcs.length} functions, ${varNames.length} vars, ${topNames.size} top-level names, ${off} bytes, ${Date.now() - t0} ms`);
