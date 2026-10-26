#!/usr/bin/env node
// Flatten an unpacked Claude Code ESM bundle (scripts/unpack-claude.js output:
// bundle/cli + ~2500 bundle/chunk-*.js + assets) into ONE CommonJS script the
// iOS Claude host (app/ios/ClaudeHost) can load with a plain evaluateScript.
//
// System JavaScriptCore has no public ESM loader, and the host was built for
// the old single-file cli.js, so we let esbuild do the module linking on the
// Mac. The output is user-local (build/claude-ios/); Claude Code is not
// redistributable and this file must never be committed or bundled.
//
//   node tools/ios/flatten-claude-bundle.mjs <esbuild-dir> <bundle-dir> <out.js>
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

const [, , esbuildDir, bundleDir, outFile] = process.argv;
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
const EXECPATH_SUB = '$1(process.env.VIBE_CC_EXECPATH||"")';
let execpathHits = 0;

// Only token-safe rewrites here: everything else about import.meta goes
// through esbuild's AST-aware `define` below (the minified code also holds
// "import.meta" inside string literals, which a text replace would break).
function rewrite(src) {
  let out = src.replace(/^\/\/ @bun[^\n]*\n/, '');
  out = out.replace(/([^\w$."'`])import\.meta\.require\((?=["']\/\$bunfs\/root\/[^"']+\.js["']\))/g, '$1require(');
  out = out.replace(EXECPATH_RE, (...m) => { execpathHits++; return m[1] + '(process.env.VIBE_CC_EXECPATH||"")'; });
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
  `// berrry-claude-ios-flat 1 version=${version}\n` +
  '// Claude Code ' + version + ', flattened for the Berrry iOS host by tools/ios/flatten-claude-bundle.mjs.\n' +
  "// Claude Code is a Beta product per Anthropic's Commercial Terms of Service. (c) Anthropic PBC. All rights reserved.\n" +
  '// Not redistributable: user-local build output, never commit or bundle this file.\n';
// Pure ASCII output (esbuild's default charset is ascii too): the host then
// compiles the file as an 8-bit JSC string, half the memory of UTF-16.
const vfs = 'globalThis.__ccBunfs=' + JSON.stringify({ root: ROOT, version, files: assets })
  .replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + ';\n';
fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
const tmp = outFile + '.tmp';
const out = header + vfs + js;
if (/[^\x00-\x7f]/.test(out)) console.warn('warning: output is not pure ASCII; the host will hold it as UTF-16');
fs.writeFileSync(tmp, out);
fs.renameSync(tmp, outFile);
const inputs = Object.keys(result.metafile.inputs).length;
console.log(`flattened claude ${version}: ${inputs} modules, ${(js.length / 1048576).toFixed(1)} MB js, ` +
  `${assetCount} assets (${(assetBytes / 1048576).toFixed(1)} MB), execPath rewrites ${execpathHits}`);
console.log(`wrote ${outFile}`);
