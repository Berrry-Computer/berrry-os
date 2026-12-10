#!/usr/bin/env node
// Flatten an unpacked Claude Code ESM bundle (scripts/unpack-claude.js output:
// bundle/cli + ~2500 bundle/chunk-*.js + assets) into ONE CommonJS script the
// iOS Claude host (hosts/ios/ClaudeHost) can load with a plain evaluateScript.
//
// System JavaScriptCore has no public ESM loader, and the host was built for
// the old single-file cli.js, so we let esbuild do the module linking on the
// Mac. The output is user-local (build/claude-ios/); Claude Code is not
// redistributable and this file must never be committed or bundled.
//
//   node tools/ios/flatten-claude-bundle.mjs [--bunfs-file] [--split HOT] <esbuild-dir> <bundle-dir> <out.js>
//   node tools/ios/flatten-claude-bundle.mjs --post [--bunfs-file] [--split HOT] <flat.js> <out.js>
//
// --bunfs-file: the embedded assets go to <out>.bunfs.json, read on first use.
// --split HOT: chunks whose init is not listed in HOT go to <out>.cold.js,
//   evaluated on the first call of any of their inits (tools/ios/claude-flat-split.mjs).
//   HOT: a text file of chunk names (chunk-xxxx.js), or a host profile JSON
//   (CLAUDE_HOST_PROFILE) of a run to the prompt: its `esm` list (a --trace
//   bundle) or its `coldInits` (a split bundle whose stubs ran). Implies --bunfs-file.
// --trace: profile hook for HOT: every __esm init records [name, ms] in
//   globalThis.__esmProf (written by js/profile.js).
// --post: apply those to an existing flat bundle (format 1 or 2), no esbuild.
// Default output (no flag) is unchanged.
//
// Rewrites:
//   import.meta.require("/$bunfs/root/chunk-X.js")  ->  require(...)   (bundled, ESM-in-CJS)
//   import.meta.require (as a value)                  ->  __ccRequire   (text assets, host modules)
//   import.meta.dirname / import.meta.dir             ->  "/$bunfs/root"
//   import.meta.url                                   ->  "file:///$bunfs/root/cli"
//   getEnvironmentOverrides ... process.execPath      ->  VIBE_CC_EXECPATH (same as launch.cjs)
// Absolute '/$bunfs/root/...' import specifiers resolve to the unpacked files.
//
// Non-JS files (skills, READMEs, templates; .zst ones decompressed here) are
// embedded as a virtual '/$bunfs/root/' tree in globalThis.__ccBunfs; the
// host's bootstrap serves fs reads under that prefix from it. Bun's own
// standalone binary does the same with its embedded module table.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

// Format 2: line 2 opens the CommonJS wrapper and the file ends with `\n})`, so
// the host evaluates it as-is from a memory-mapped file (JSScript; no read, no
// string copy: ~40 ms of an iPad cold start). The last statement, the CLI
// entry call, goes through globalThis.__ccDeferEntry when the host sets it
// (warm context: run the top level ahead, the entry when `claude` is typed).
const WRAP = '(function (exports, require, module, __filename, __dirname) {';
function wrap(version, headerRest, body) {
  const m = body.match(/([A-Za-z_$][\w$]*)\(\);\s*$/);
  if (!m) throw new Error('flatten: the bundle does not end in an entry call');
  body = body.slice(0, m.index) + `(globalThis.__ccDeferEntry||function(f){f()})(${m[1]});\n`;
  return `// berrry-claude-ios-flat 2 version=${version}\n` + WRAP + headerRest + body + '\n})\n';
}

// --rewrap <in> <out>: turn a format-1 flat bundle into format 2 (no esbuild,
// no download).
const argv = process.argv.slice(2), opts = { bunfsFile: false, split: null, post: false, trace: false, hoist: true, stubs: null, dropPlugins: null };
for (;;) {
  if (argv[0] === '--bunfs-file') { opts.bunfsFile = true; argv.shift(); }
  else if (argv[0] === '--no-hoist') { opts.hoist = false; argv.shift(); }
  else if (argv[0] === '--program') { opts.program = true; argv.shift(); }
  else if (argv[0] === '--stubs') { opts.stubs = argv[1]; argv.splice(0, 2); }
  else if (argv[0] === '--bench-drop-plugins') { opts.dropPlugins = argv[1]; argv.splice(0, 2); }
  else if (argv[0] === '--split') { opts.split = argv[1]; opts.bunfsFile = true; argv.splice(0, 2); }
  else if (argv[0] === '--post') { opts.post = true; argv.shift(); }
  else if (argv[0] === '--trace') { opts.trace = true; argv.shift(); }
  else break;
}

// Hot chunk names from a list or profile JSONs (comma-separated).
function hotSet(spec) {
  const hot = new Set();
  for (const f of spec.split(',')) {
    const text = fs.readFileSync(f, 'utf8');
    if (!/^\s*\{/.test(text)) { text.split(/\s+/).filter(Boolean).forEach((n) => hot.add(n)); continue; }
    const j = JSON.parse(text);
    for (const e of j.esm || []) if (/^chunk-/.test(e[0])) hot.add(e[0]);
    for (const n of j.coldInits || []) hot.add('chunk-' + n + '.js');
  }
  return hot;
}

// acorn, pinned, in a user cache (a Mac build tool; nothing of it ships).
let acornMod = null;
async function loadAcorn() {
  if (acornMod) return acornMod;
  const os = await import('node:os');
  const { execFileSync } = await import('node:child_process');
  const ACORN_VERSION = '8.15.0';
  const acornDir = process.env.ACORN_DIR || path.join(os.homedir(), '.cache/berrry/acorn');
  const pkg = path.join(acornDir, 'node_modules/acorn/package.json');
  if (!fs.existsSync(pkg) || JSON.parse(fs.readFileSync(pkg, 'utf8')).version !== ACORN_VERSION)
    execFileSync('npm', ['install', '--no-save', '--no-audit', '--no-fund', '--prefix', acornDir, `acorn@${ACORN_VERSION}`], { stdio: 'inherit' });
  return (acornMod = createRequire(pkg)('acorn'));
}

// The post-flatten passes, in this order: bench plugin drop, stubs, bunfs
// side file, split, hoist (hoisting after the split leaves the cold chunks'
// functions in the cold file). Writes out (+ side files), returns a summary line.
async function post(src, outPath) {
  const base = path.basename(outPath).replace(/\.js$/, '');
  const side = [];
  let note = '';
  if (opts.trace) {
    // the helper's parameter names are minified per release (fn92/res2 in 2.1.310, fn129/res3 in 2.1.337)
    const re = /var __esm=\(([\w$]+),([\w$]+)\)=>function __init\(\)\{return \1&&\(\2=\(0,\1\[__getOwnPropNames\(\1\)\[0\]\]\)\(\1=0\)\),\2\};/;
    const m = src.match(re);
    if (!m) throw new Error('--trace: __esm helper not found');
    const [fn, res] = [m[1], m[2]];
    src = src.replace(m[0], () => `var __esm=(${fn},${res})=>function __init(){if(!${fn})return ${res};var k=__getOwnPropNames(${fn})[0],f=${fn}[k],P=globalThis.__esmProf||(globalThis.__esmProf={list:[]}),t=globalThis.__host?globalThis.__host.now():0;` +
      `${fn}=0;P.list.push([k.replace(/^.*\\//,""),t,0,0,0]);return ${res}=f()};`);
    note += ' trace';
  }
  if (opts.bunfsFile) {
    const r = (await import('./claude-flat-split.mjs')).externalizeBunfs(src, base + '.bunfs.json');
    src = r.src; side.push([base + '.bunfs.json', r.json]);
    note += ` bunfs: ${r.count} files ${(r.json.length / 1048576).toFixed(2)} MB`;
  }
  const S = await import('./claude-flat-split.mjs');
  if (opts.dropPlugins) {
    const r = S.benchDropPlugins(src, opts.dropPlugins);
    src = r.src; note += ` BENCH ONLY, not for use: dropped ${r.dropped.join(',')}`;
  }
  if (opts.stubs) {
    const r = S.applyStubs(src, JSON.parse(fs.readFileSync(opts.stubs, 'utf8')), await loadAcorn());
    src = r.src;
    note += ` stubs: ${r.stats.applied}/${r.stats.items} applied (${r.stats.edits} edits)`;
    if (r.stats.refused) note += `, refused: ${r.report.filter((x) => x.refused).map((x) => x.id + ' (' + x.refused + ')').slice(0, 5).join(', ')}`;
  }
  if (opts.split) {
    const acorn = await loadAcorn();
    const r = S.splitCold(src, hotSet(opts.split), acorn, base + '.cold.js');
    src = r.src; side.push([base + '.cold.js', r.cold]);
    const st = r.stats;
    note += ` split: ${st.coldChunks}/${st.chunks} chunks + ${st.coldFns} functions cold (${(r.cold.length / 1048576).toFixed(2)} MB),` +
      ` ${st.kept} kept hot for hot references${st.kept ? ' (' + st.keptNames.slice(0, 8).join(' ') + ')' : ''}`;
  }
  if (opts.hoist) {
    const r = S.hoistInitFns(src, await loadAcorn());
    src = r.src;
    note += ` hoist: ${r.stats.hoisted} functions (${(r.stats.hoistedBytes / 1048576).toFixed(2)} MB) out of ${r.stats.chunks} init bodies`;
  }
  if (opts.program) {
    src = S.toProgram(src, await loadAcorn()).src;
    note += ' program';
  }
  const dir = path.dirname(path.resolve(outPath));
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of side) { fs.writeFileSync(path.join(dir, name) + '.tmp', text, 'latin1'); fs.renameSync(path.join(dir, name) + '.tmp', path.join(dir, name)); }
  fs.writeFileSync(outPath + '.tmp', src, 'latin1');
  fs.renameSync(outPath + '.tmp', outPath);
  return `${outPath}: ${(src.length / 1048576).toFixed(2)} MB${note}`;
}

if (opts.post) {
  const [inFile, outPath] = argv;
  if (!inFile || !outPath) { console.error('usage: flatten-claude-bundle.mjs --post [--bunfs-file] [--split HOT] [--trace] <flat.js> <out.js>'); process.exit(2); }
  let src = fs.readFileSync(inFile, 'latin1');
  const m1 = src.match(/^\/\/ berrry-claude-ios-flat 1 version=(\S+)\n/);
  if (m1) src = wrap(m1[1], '', src.slice(m1[0].length));
  console.log(await post(src, outPath));
  process.exit(0);
}

if (argv[0] === '--rewrap') {
  const [, , , inFile, out2] = process.argv;
  const src = fs.readFileSync(inFile, 'latin1');
  const m = src.match(/^\/\/ berrry-claude-ios-flat 1 version=(\S+)\n/);
  if (!m) { console.error(`${inFile}: not a format-1 flat bundle`); process.exit(1); }
  if (/[^\x00-\x7f]/.test(src)) { console.error(`${inFile}: not pure ASCII`); process.exit(1); }
  fs.writeFileSync(out2 + '.tmp', wrap(m[1], '', src.slice(m[0].length)), 'latin1');
  fs.renameSync(out2 + '.tmp', out2);
  console.log(`rewrapped ${inFile} -> ${out2} (format 2)`);
  process.exit(0);
}

const [esbuildDir, bundleDir, outFile] = argv;
if (!esbuildDir || !bundleDir || !outFile) {
  console.error('usage: flatten-claude-bundle.mjs <esbuild-dir> <bundle-dir> <out.js>');
  process.exit(2);
}
const esbuild = createRequire(path.join(esbuildDir, 'package.json'))('esbuild');
const ROOT = '/$bunfs/root/';
const bundle = path.resolve(bundleDir);
const entry = path.join(bundle, 'cli');
if (!fs.existsSync(entry)) throw new Error(`no ${entry}: not an ESM code-split bundle`);

const head = fs.readFileSync(entry, 'latin1').slice(0, 4000);
const version = (head.match(/\/\/ Version: (\S+)/) || [])[1] || 'unknown';

const EXECPATH_RE = /(getEnvironmentOverrides\([^)]*\)\{[^;]{0,60};if\([\w$]+\[[\w$]+\]=)process\.execPath/g;
// 2.1.33x moved it into a helper getEnvironmentOverrides calls:
//   function NNa(){let e={};return e[_M4]=process.execPath,e}  with _M4="CLAUDE_CODE_EXECPATH"
// (the key's variable is checked against its declaration in the same chunk).
const EXECPATH_FN_RE = /(function [\w$]+\(\)\{let ([\w$]+)=\{\};return \2\[([\w$]+)\]=)process\.execPath(?=,\2\})/g;
const EXECPATH_SUB = '$1(process.env.VIBE_CC_EXECPATH||"")';
let execpathHits = 0;

// Only token-safe rewrites here: everything else about import.meta goes
// through esbuild's AST-aware `define` below (the minified code also holds
// "import.meta" inside string literals, which a text replace would break).
function rewrite(src) {
  let out = src.replace(/^\/\/ @bun[^\n]*\n/, '');
  out = out.replace(/([^\w$."'`])import\.meta\.require\((?=["']\/\$bunfs\/root\/[^"']+\.js["']\))/g, '$1require(');
  out = out.replace(EXECPATH_RE, (...m) => { execpathHits++; return m[1] + '(process.env.VIBE_CC_EXECPATH||"")'; });
  out = out.replace(EXECPATH_FN_RE, (all, pre, obj, key) => {
    if (!new RegExp('(^|[^\\w$])' + key.replace(/\$/g, '\\$') + '="CLAUDE_CODE_EXECPATH"').test(out)) return all;
    execpathHits++;
    return pre + '(process.env.VIBE_CC_EXECPATH||"")';
  });
  return out;
}

const bunfsPlugin = {
  name: 'bunfs',
  setup(build) {
    build.onResolve({ filter: /^\/\$bunfs\/root\// }, (args) => {
      const rel = args.path.slice(ROOT.length);
      if (/\.(js|mjs|cjs)$/.test(rel) || rel === 'cli') {
        const file = path.join(bundle, rel);
        if (fs.existsSync(file) && !/\.mjs$/.test(rel)) return { path: file, namespace: 'file' };
      }
      // Assets and native addons stay runtime paths (served by __ccBunfs /
      // stubbed by the host).
      return { path: args.path, external: true };
    });
    build.onLoad({ filter: /.*/, namespace: 'file' }, (args) => {
      if (!args.path.startsWith(bundle + path.sep)) return undefined;
      return { contents: rewrite(fs.readFileSync(args.path, 'utf8')), loader: 'js', resolveDir: bundle };
    });
  },
};

const result = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  // iPadOS 16 is the oldest device we run on. esbuild lowers `using` /
  // `await using` (system JSC rejects them) and other syntax JSC lacks.
  target: ['safari16'],
  external: ['ws', 'bun:*', 'node-fetch', '*.node'],
  plugins: [bunfsPlugin],
  // JSC evaluates a classic script: no import(). Externals become require().
  supported: { 'dynamic-import': false },
  define: {
    'import.meta.require': '__ccRequire',
    'import.meta.dirname': JSON.stringify(ROOT.slice(0, -1)),
    'import.meta.dir': JSON.stringify(ROOT.slice(0, -1)),
    'import.meta.url': JSON.stringify('file://' + ROOT + 'cli'),
    'import.meta.path': JSON.stringify(ROOT + 'cli'),
    'import.meta.main': 'false',
  },
  minifyWhitespace: true,
  legalComments: 'none',
  logLevel: 'error',
  logOverride: { 'commonjs-variable-in-esm': 'silent', 'direct-eval': 'silent', 'empty-import-meta': 'silent' },
  metafile: true,
});
const js = result.outputFiles[0].text;

// ---- embedded /$bunfs/root assets
const assets = {};
let assetBytes = 0, assetCount = 0;
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) { walk(p); continue; }
    const rel = path.relative(bundle, p).split(path.sep).join('/');
    // JS modules are compiled in; native addons are stubbed by the host;
    // package.json / .rooted are launcher artifacts.
    if (/\.js$/.test(rel) && !rel.startsWith('src/')) continue;
    if (rel === 'cli' || rel === 'cli.mjs' || rel === 'package.json' || rel === '.rooted' || /\.node$/.test(rel)) continue;
    let data = fs.readFileSync(p);
    if (data.length >= 4 && data[0] === 0x28 && data[1] === 0xb5 && data[2] === 0x2f && data[3] === 0xfd) {
      // The bundle's asset reader decompresses only when it sees the zstd
      // magic, so storing plain bytes is transparent to it.
      data = zlib.zstdDecompressSync(data);
    }
    const text = data.toString('utf8');
    assets[rel] = Buffer.from(text, 'utf8').equals(data) ? { t: text } : { b: data.toString('base64') };
    assetBytes += data.length; assetCount++;
  }
}
walk(bundle);

const header =
  '// Claude Code ' + version + ', flattened for the Berrry iOS host by tools/ios/flatten-claude-bundle.mjs.\n' +
  "// Claude Code is a Beta product per Anthropic's Commercial Terms of Service. (c) Anthropic PBC. All rights reserved.\n" +
  '// Not redistributable: user-local build output, never commit or bundle this file.\n';
// Pure ASCII output (esbuild's default charset is ascii too): the host then
// compiles the file as an 8-bit JSC string, half the memory of UTF-16.
const vfs = 'globalThis.__ccBunfs=' + JSON.stringify({ root: ROOT, version, files: assets })
  .replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + ';\n';
fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
const tmp = outFile + '.tmp';
// Pure ASCII is required for the mmap path: JSScript maps ASCII files only.
let out = header + vfs + js;
if (/[^\x00-\x7f]/.test(out)) {
  console.warn('warning: escaping non-ASCII characters (the host maps ASCII files only)');
  out = out.replace(/[\u0080-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}
out = wrap(version, '', out);
if (opts.bunfsFile || opts.split || opts.trace || opts.hoist || opts.stubs || opts.dropPlugins || opts.program) console.log(await post(out, outFile));
else { fs.writeFileSync(tmp, out); fs.renameSync(tmp, outFile); }
const inputs = Object.keys(result.metafile.inputs).length;
console.log(`flattened claude ${version}: ${inputs} modules, ${(js.length / 1048576).toFixed(1)} MB js, ` +
  `${assetCount} assets (${(assetBytes / 1048576).toFixed(1)} MB), execPath rewrites ${execpathHits}`);
console.log(`wrote ${outFile}`);
