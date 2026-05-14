#!/usr/bin/env bun
// Launcher for an unpacked Bun-compiled claude bundle.
// - stubs the bunfs-resident native .node addons that won't load outside the real binary
// - strips the bun wrapper from cli.js and writes the body as cli-body.cjs
// - require()s it (bun's CJS loader handles 14MB files fine; eval() chokes on Android arm64)
const path = require('path');
const fs = require('fs');
const Module = require('module');

const STUB_PATHS = new Set([
  '/$bunfs/root/audio-capture.node',
  '/$bunfs/root/computer-use-input.node',
  '/$bunfs/root/computer-use-swift.node',
  '/$bunfs/root/image-processor.node',
  '/$bunfs/root/url-handler.node',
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

// cli.js is "// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {BODY})".
// Strip the marker and the wrapper, then build a Function from BODY directly —
// avoids eval()'s parser quirks on Android arm64 and bun's CJS-loader insistence
// on a particular wrapper shape.
const src = fs.readFileSync(path.join(__dirname, 'cli.js'), 'utf8');
const prefix = '// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {';
if (!src.startsWith(prefix)) throw new Error('cli.js does not start with expected bun wrapper');
const trimmed = src.replace(/\s+$/, '');
if (!trimmed.endsWith('})')) throw new Error('cli.js does not end with expected closing })');
const body = trimmed.slice(prefix.length, trimmed.length - 2);

const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', body);
const m = new Module(__filename, module.parent);
m.filename = path.join(__dirname, 'cli.js');
m.paths = Module._nodeModulePaths(__dirname);
fn(m.exports, require, m, m.filename, __dirname);
