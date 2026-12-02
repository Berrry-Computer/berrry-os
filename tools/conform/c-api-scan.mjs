#!/usr/bin/env node
// Static cross-check for tier 0 (docs/web-conformance.md): every native
// function the C sources install on a JS object, found by pattern, not by
// running anything. dev/apidump@full is the source of truth (it sees what a
// widget sees); this scan finds what the dump cannot: members installed only
// under a host hook (env.touches on Android/iOS, env.termExecute, ...).
//
//   node tools/conform/c-api-scan.mjs            JSON list on stdout
//   node tools/conform/c-api-scan.mjs --names    one name per line
//
// Patterns (QuickJS registration shapes used in the repo):
//   JS_SetPropertyStr(ctx, obj, "name", JS_NewCFunction{,Magic,2}(ctx, fn, "name", n ...))
//   JS_SetPropertyStr(ctx, obj, "name", JS_NewCFunctionData(ctx, fn, n, ...))
//   put_fn(ctx, obj, "name", fn, n)                           (layers_env.c)
//   { "name", js_fn, n }                                     (fns[] tables)
// Each entry: {name, obj, arity, fn, file, line, host}. host is the host
// file's tag (android, ios, kindle, mac) or null for engine/ (every host).
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const dirs = [
  ['engine', /\.c$/, null],
  ['hosts/kindle', /\.c$/, 'kindle'],
  ['hosts/android/jni', /\.c$/, 'android'],
  ['hosts/ios', /\.m$/, 'ios'],
  ['hosts/mac', /\.(c|m)$/, 'mac'],
];

const patterns = [
  /JS_SetPropertyStr\(\s*\w+\s*,\s*([\w.>-]+)\s*,\s*"(\w+)"\s*,\s*JS_NewCFunction(?:Magic|2)?\(\s*\w+\s*,\s*(\w+)\s*,\s*"?[\w]*"?\s*,\s*(\d+)/g,
  /JS_SetPropertyStr\(\s*\w+\s*,\s*([\w.>-]+)\s*,\s*"(\w+)"\s*,\s*JS_NewCFunctionData\(\s*\w+\s*,\s*(\w+)\s*,\s*(\d+)/g,
  /put_fn\(\s*\w+\s*,\s*(\w+)\s*,\s*"(\w+)"\s*,\s*(\w+)\s*,\s*(\d+)\s*\)/g,
  /\{\s*"(\w+)"\s*,\s*(js_\w+)\s*,\s*(\d+)\s*\}/g,
];

function lineOf(text, idx) {
  let n = 1;
  for (let i = 0; i < idx; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

const out = [];
for (const [dir, re, host] of dirs) {
  const abs = join(root, dir);
  if (!existsSync(abs)) continue;
  for (const f of readdirSync(abs).sort()) {
    if (!re.test(f)) continue;
    const file = join(abs, f);
    const text = readFileSync(file, 'utf8');
    const tag = host || (f.startsWith('host_') ? f.replace(/^host_|\.c$/g, '') : null);
    patterns.forEach((p, k) => {
      p.lastIndex = 0;
      let m;
      while ((m = p.exec(text))) {
        const e = k === 3
          ? { name: m[1], obj: 'table', fn: m[2], arity: +m[3] }
          : { name: m[2], obj: m[1], fn: m[3], arity: +m[4] };
        e.file = relative(root, file);
        e.line = lineOf(text, m.index);
        e.host = tag;
        out.push(e);
      }
    });
  }
}
out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);

if (process.argv.includes('--names')) {
  console.log([...new Set(out.map((e) => e.name))].sort().join('\n'));
} else {
  console.log(JSON.stringify(out, null, 1));
}
