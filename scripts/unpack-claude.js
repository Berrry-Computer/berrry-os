#!/usr/bin/env bun
// Unpack a Bun-compiled `claude` binary into a runnable cli.js + launch.cjs.
//
// Works on both Mach-O (macOS) and ELF (linux-arm64) builds: the JS bundle is
// located by byte-pattern, not by parsing the executable container.
//
// Usage:
//   bun scripts/unpack-claude.js <path-to-claude-binary> [<output-dir>]
//
// Then:
//   bun <output-dir>/launch.cjs --version
const fs = require('fs');
const path = require('path');

const MARKER = '// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {';

function findBundle(buf) {
  // The marker appears multiple times: once as a literal in bun's cstring
  // section, once as the real source bundle, and several times as cached
  // bytecode copies. Pick the longest printable run starting with the marker.
  const n = buf.length;
  let best = { start: -1, end: -1 };
  let i = 0;
  while (true) {
    const hit = buf.indexOf(MARKER, i);
    if (hit < 0) break;
    let end = hit;
    while (end < n) {
      const b = buf[end];
      const printable = (b >= 32 && b < 127) || b === 9 || b === 10 || b === 13;
      if (!printable) break;
      end++;
    }
    if (end - hit > best.end - best.start) best = { start: hit, end };
    i = hit + 1;
  }
  if (best.start < 0) throw new Error('bundle marker not found — is this a Bun-compiled claude?');
  return best;
}

const [, , src, outArg] = process.argv;
if (!src) {
  console.error('usage: bun unpack-claude.js <path-to-claude-binary> [<output-dir>]');
  process.exit(1);
}
const out = outArg || path.join(path.dirname(src) || '.', 'claude-unpacked');
fs.mkdirSync(out, { recursive: true });

const data = fs.readFileSync(src);
const { start, end } = findBundle(data);
console.log(`bundle: offset=${start} size=${end - start}`);

const cliPath = path.join(out, 'cli.js');
fs.writeFileSync(cliPath, data.subarray(start, end));

const launcher = `#!/usr/bin/env bun
// Launcher for an unpacked Bun-compiled claude bundle.
// - stubs the bunfs-resident native .node addons that won't load outside the real binary
// - strips the bun wrapper from cli.js and writes the body as cli-body.cjs
// - require()s it (bun's CJS loader handles 14MB files fine; eval() chokes on Android arm64)
const path = require('path');
const fs = require('fs');
const Module = require('module');

const STUB_PATHS = new Set([
  '/\$bunfs/root/audio-capture.node',
  '/\$bunfs/root/computer-use-input.node',
  '/\$bunfs/root/computer-use-swift.node',
  '/\$bunfs/root/image-processor.node',
  '/\$bunfs/root/url-handler.node',
]);

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (STUB_PATHS.has(req)) return req;
  return origResolve.call(this, req, parent, ...rest);
};
const origLoad = Module._load;
Module._load = function (req, parent, ...rest) {
  if (STUB_PATHS.has(req)) {
    return new Proxy({}, {
      get: (_, k) => {
        if (k === Symbol.toPrimitive || k === 'then') return undefined;
        return () => null;
      },
    });
  }
  return origLoad.call(this, req, parent, ...rest);
};

// cli.js is "// @bun @bytecode @bun-cjs\\n(function(exports, require, module, __filename, __dirname) {BODY})".
// Strip the marker and the wrapper, then build a Function from BODY directly —
// avoids eval()'s parser quirks on Android arm64 and bun's CJS-loader insistence
// on a particular wrapper shape.
const src = fs.readFileSync(path.join(__dirname, 'cli.js'), 'utf8');
const prefix = '// @bun @bytecode @bun-cjs\\n(function(exports, require, module, __filename, __dirname) {';
if (!src.startsWith(prefix)) throw new Error('cli.js does not start with expected bun wrapper');
const trimmed = src.replace(/\\s+\$/, '');
if (!trimmed.endsWith('})')) throw new Error('cli.js does not end with expected closing })');
const body = trimmed.slice(prefix.length, trimmed.length - 2);

const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', body);
const m = new Module(__filename, module.parent);
m.filename = path.join(__dirname, 'cli.js');
m.paths = Module._nodeModulePaths(__dirname);
fn(m.exports, require, m, m.filename, __dirname);
`;

const launchPath = path.join(out, 'launch.cjs');
fs.writeFileSync(launchPath, launcher);

console.log(`wrote: ${cliPath}`);
console.log(`wrote: ${launchPath}`);
console.log(`\nRun:  bun ${launchPath} --version`);
