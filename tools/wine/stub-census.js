#!/usr/bin/env node
// stub-census [ROOT]: the guest imports (build/wine/wine_bind.c's
// wine_import_names, generated from the pinned guest) that neither
// os/lib/_wine*.js defines nor tools/wine/gen-bind.py serves in C. Those
// fall to _wine.js's logging stub, which answers 0. Needs a built binding
// (tools/wine/build-wine.sh).
const fs = require('fs'), path = require('path');
const root = process.argv[2] || path.resolve(__dirname, '../..');
const bind = fs.readFileSync(path.join(root, 'build/wine/wine_bind.c'), 'utf8');
const m = bind.match(/wine_import_names\[\][^{]*\{([\s\S]*?)\};/);
if (!m) { console.error('stub-census: no wine_import_names in build/wine/wine_bind.c'); process.exit(1); }
const names = [...m[1].matchAll(/"([a-z0-9_]+)"/g)].map(x => x[1]);
const libdir = path.join(root, 'os/lib');
let js = '';
for (const f of fs.readdirSync(libdir)) if (/^_wine.*\.js$/.test(f)) js += fs.readFileSync(path.join(libdir, f), 'utf8');
// Served in C: gen-bind.py's THREAD_PRIMITIVES / NATIVE sets, voice_* and wave_out_*.
const gen = fs.readFileSync(path.join(root, 'tools/wine/gen-bind.py'), 'utf8');
const native = new Set([...gen.slice(gen.indexOf('THREAD_PRIMITIVES = ['), gen.indexOf('JS_ONLY'))
  .matchAll(/'([a-z0-9_]+)'/g)].map(x => x[1]));
const missing = names.filter(n => !native.has(n) && !/^(voice_|wave_out_)/.test(n))
  .filter(n => !new RegExp('(^|[\\s,{.\'"])' + n + '(\\s*:|[\'"]\\s*:|\\s*=)', 'm').test(js));
console.log(names.length + ' imports, ' + missing.length + ' without a JS definition:');
console.log(missing.join('\n'));
