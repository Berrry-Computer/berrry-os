#!/usr/bin/env node
// Launcher for an unpacked Bun-compiled claude, run under bionic node with
// bun-shim.js preloaded (`node -r bun-shim.js launch.cjs ...`).
//
// Two bundle layouts, produced by scripts/unpack-claude.js:
//   bundle/cli + bundle/chunk-*.js   (2.1.26x+: ESM, code-split, ~2400 modules)
//   cli.js                           (older: one CJS function body)
// bundle/ wins when present.
//
// Both paths also neutralize the Bash tool's grep/find shadowing: the shell
// snapshot defines grep/find functions that re-exec $CLAUDE_CODE_EXECPATH as
// the embedded ugrep/bfs applets. In the real binary that path is the claude
// ELF; here it would be node, which rejects ugrep's flags, so every bare
// grep/find failed ("ugrep: bad option: -G"). We export an empty path instead;
// the functions see a non-executable _cc_bin and fall through to
// `command grep` / `command find` (the $PREFIX coreutils).
const path = require('path');
const fs = require('fs');
const Module = require('module');

const EXECPATH_RE = /(getEnvironmentOverrides\([^)]*\)\{[^;]{0,60};if\([\w$]+\[[\w$]+\]=)process\.execPath/g;
const EXECPATH_SUB = '$1(process.env.VIBE_CC_EXECPATH||"")';
// 2.1.337 sets it through a helper instead:
//   function NNa(){let e={};return e[_M]=process.execPath,e}  with _M="CLAUDE_CODE_EXECPATH"
// in the same chunk (same rule as tools/ios/flatten-claude-bundle.mjs).
const EXECPATH_FN_RE = /(function [\w$]+\(\)\{let ([\w$]+)=\{\};return \2\[([\w$]+)\]=)process\.execPath(?=,\2\})/g;
// 2.1.337 also has a flag-gated branch (tengu_playful_dusk) of the grep/find
// function builder that bakes the path into the snapshot text without the env:
//   V=Vo([process.execPath]);return[`function ${e} {`, ... `  if [[ -x ${V} ]]; then` ...
// An empty path fails -x and falls through to `command grep`.
const EXECPATH_SNAP_RE = /(=[\w$]+\(\[)process\.execPath(?=\]\);return\[`function \$\{[\w$]+\} \{`)/g;
function rewriteExecPath(src) {
  return src.replace(EXECPATH_RE, EXECPATH_SUB).replace(EXECPATH_FN_RE, (all, pre, obj, key) =>
    new RegExp('(^|[^\\w$])' + key.replace(/\$/g, '\\$') + '="CLAUDE_CODE_EXECPATH"').test(src)
      ? pre + '(process.env.VIBE_CC_EXECPATH||"")' : all)
    .replace(EXECPATH_SNAP_RE, '$1(process.env.VIBE_CC_EXECPATH||"")');
}

// Native addons that only load inside the real binary. Anything under the
// bundle ending in .node, plus the legacy bunfs paths, resolves to a stub.
const LEGACY_STUBS = new Set([
  '/$bunfs/root/audio-capture.node',
  '/$bunfs/root/computer-use-input.node',
  '/$bunfs/root/computer-use-swift.node',
  '/$bunfs/root/image-processor.node',
  '/$bunfs/root/url-handler.node',
]);
const BUNDLE = path.join(__dirname, 'bundle');
function isStub(req) {
  return LEGACY_STUBS.has(req) ||
    (typeof req === 'string' && req.endsWith('.node') &&
     (req.startsWith(BUNDLE + '/') || req.startsWith('/$bunfs/')));
}
const stub = () => new Proxy({}, {
  get: (_, k) => (k === Symbol.toPrimitive || k === 'then') ? undefined : () => null,
});
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (isStub(req)) return req;
  return origResolve.call(this, req, parent, ...rest);
};
const origLoad = Module._load;
Module._load = function (req, parent, ...rest) {
  if (isStub(req)) return stub();
  return origLoad.call(this, req, parent, ...rest);
};

if (fs.existsSync(path.join(BUNDLE, 'cli'))) runEsm(); else runCjs();

// ---- ESM bundle ---------------------------------------------------------------
// Modules import each other (and read assets) by absolute '/$bunfs/root/...'
// paths. Rewrite that prefix to the real directory once, in place, and stamp
// the directory so the rewrite reruns only if the bundle moves.
function runEsm() {
  const major = parseInt(process.versions.node, 10);
  if (major < 22) {
    process.stderr.write(`claude: this bundle needs node >= 22 (require of ESM, import.meta.dirname); have ${process.version}\n`);
    process.exit(1);
  }
  // The stamp records the directory the bundle was rewritten for plus the
  // rule version; bump REWRITE_VER when the rules change (re-unpack first).
  const REWRITE_VER = 5;
  const root = BUNDLE + '/';
  const stamp = path.join(BUNDLE, '.rooted');
  let done = null;
  try { done = JSON.parse(fs.readFileSync(stamp, 'utf8')); } catch (_) {}
  if (!done || done.root !== root || done.ver !== REWRITE_VER) {
    if (done && done.ver < 2) {
      process.stderr.write('claude: bundle was rewritten by an older launcher; re-unpack it\n');
      process.exit(1);
    }
    const from = done ? done.root : '/$bunfs/root/';
    const have = done ? done.ver : 0;
    const wsEntry = path.join(__dirname, 'vendor', 'ws', 'index.js');
    rewriteTree(BUNDLE, (src, file) => {
      let out = src.split(from).join(root);
      if (have < 2) {
        // Bun gives ESM import.meta.require (called directly and aliased as a
        // value, e.g. `Ce=import.meta.require`); node doesn't have it.
        out = out.split('import.meta.require').join('globalThis.__vibeRequire');
      }
      if (have < 5) out = rewriteExecPath(out);   // idempotent: a rewritten site no longer matches
      if (have < 3) {
        // Bun resolves the `ws` package to its built-in; node needs the copy
        // in vendor/. Relative, so the tree can still move.
        let rel = path.relative(path.dirname(file), wsEntry).split(path.sep).join('/');
        if (!rel.startsWith('.')) rel = './' + rel;
        out = out.split('from"ws"').join('from"' + rel + '"');
      }
      return out;
    });
    // cli has no extension; node's ESM loader needs one.
    fs.copyFileSync(path.join(BUNDLE, 'cli'), path.join(BUNDLE, 'cli.mjs'));
    fs.writeFileSync(stamp, JSON.stringify({ root, ver: REWRITE_VER }));
  }
  // Bun exposes require() inside ESM; node only via createRequire.
  // Bun's text loader: require('x.md' | 'x.txt') yields the file's contents.
  const base = Module.createRequire(path.join(BUNDLE, 'cli.mjs'));
  const req = function (id) {
    if (typeof id === 'string' && /\.(md|txt|html|css)$/.test(id)) {
      return fs.readFileSync(id.startsWith('/') ? id : base.resolve(id), 'utf8');
    }
    try {
      return base(id);
    } catch (e) {
      // node 24 names the race ERR_REQUIRE_ESM_RACE_CONDITION; node 25 trips an
      // internal assertion ("Unexpected module status 0 ... not yet fully loaded").
      const race = e && (e.code === 'ERR_REQUIRE_CYCLE_MODULE' || e.code === 'ERR_REQUIRE_ESM_RACE_CONDITION' ||
        (e.code === 'ERR_INTERNAL_ASSERTION' && /Cannot require\(\) ES Module/.test(e.message)));
      if (!race) throw e;
      return cycleNamespace(id);
    }
  };
  // Bun hands back a partially evaluated namespace for a require() inside an
  // import cycle. Node refuses; give a proxy that forwards to the real
  // namespace once the (already in-flight) import settles. Fine for the usual
  // `x = require(chunk)` followed by x.fn() later. An immediate property read
  // (2.1.31x: `var {getWorkflowCommands: f} = require(chunk)`) gets a function
  // that forwards once the namespace lands: Bun's partially evaluated module
  // already has the module's function declarations, so the call works there.
  const cycles = new Map();
  function cycleNamespace(id) {
    if (cycles.has(id)) return cycles.get(id);
    let ns = null;
    import(require('url').pathToFileURL(id).href).then((m) => { ns = m; });
    const proxy = new Proxy({}, {
      get: (_, k) => (ns ? ns[k] : (typeof k === 'string' && k !== 'then'
        ? (...a) => { if (!ns || typeof ns[k] !== 'function') throw new TypeError(k + ' is not loaded yet'); return ns[k](...a); }
        : undefined)),
      has: (_, k) => !!ns && k in ns,
      ownKeys: () => (ns ? Reflect.ownKeys(ns) : []),
      getOwnPropertyDescriptor: (_, k) => (ns && k in ns)
        ? { value: ns[k], enumerable: true, configurable: true, writable: false } : undefined,
    });
    cycles.set(id, proxy);
    return proxy;
  }
  req.resolve = base.resolve;
  req.cache = base.cache;
  globalThis.require = globalThis.require || req;
  globalThis.__vibeRequire = req;
  // Chunks are ESM without a package.json "type"; mark the directory.
  const pkg = path.join(BUNDLE, 'package.json');
  if (!fs.existsSync(pkg)) fs.writeFileSync(pkg, '{"type":"module"}\n');
  // The code-split bundle only finds its embedded plugin/skill modules in
  // standalone mode (otherwise it takes a dev-tree path that is undefined
  // here). Standalone also means: self-updater (off -- we update by
  // re-unpacking) and embedded ripgrep via argv0 (node can't; use $PREFIX rg).
  if (globalThis.Bun) globalThis.Bun.isStandaloneExecutable = true;
  process.env.DISABLE_AUTOUPDATER = process.env.DISABLE_AUTOUPDATER || '1';
  process.env.USE_BUILTIN_RIPGREP = process.env.USE_BUILTIN_RIPGREP || '0';
  // Node's built-in Mozilla roots only: reading and parsing the OS store took
  // ~2s of a Kindle start. NODE_EXTRA_CA_CERTS still applies; set
  // CLAUDE_CODE_CERT_STORE=bundled,system to get the OS store back.
  process.env.CLAUDE_CODE_CERT_STORE = process.env.CLAUDE_CODE_CERT_STORE || 'bundled';
  // Plain TUI, not fullscreen: the alternate screen fights the Berrry
  // terminal's own scrollback, and skips the boot-canary ~/.claude.json write.
  process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN = process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN || '1';
  fastBundleLoader();
  // V8 code cache for the ~850 chunks an interactive start compiles, in node's
  // default dir (os.tmpdir(): $PREFIX/tmp on Android, the chroot's /tmp on the
  // Kindle). Node writes it only at a clean exit and a session usually dies by
  // signal, so flush once startup has settled. CLAUDE_NODE_COMPILE_CACHE=0
  // turns it off, =<dir> moves it.
  const ccDir = process.env.CLAUDE_NODE_COMPILE_CACHE;
  if (ccDir !== '0' && typeof Module.enableCompileCache === 'function') {
    try {
      Module.enableCompileCache(ccDir || undefined);
      const ms = Number(process.env.CLAUDE_NODE_COMPILE_CACHE_FLUSH_MS || 20000);
      if (ms > 0 && Module.flushCompileCache) setTimeout(() => Module.flushCompileCache(), ms).unref();
    } catch (_) {}
  }
  const url = require('url');
  (async () => {
    await import(url.pathToFileURL(path.join(BUNDLE, 'cli.mjs')).href);
  })().catch((e) => {
    process.stderr.write((e && e.stack) || String(e));
    process.stderr.write('\n');
    process.exit(1);
  });
}

// Chunks import each other by absolute path into bundle/: all ESM, no
// symlinks, no package.json scopes to consult. Node's default resolve + load
// still stats, realpaths and walks for a package.json on every one of ~850
// modules; on the Kindle that was ~40% of the CPU to first paint (64s -> 46s
// without it). CLAUDE_NODE_FAST_LOADER=0 turns it off.
function fastBundleLoader() {
  if (process.env.CLAUDE_NODE_FAST_LOADER === '0' || typeof Module.registerHooks !== 'function') return;
  const { pathToFileURL, fileURLToPath } = require('url');
  const root = BUNDLE + '/';
  const urlRoot = pathToFileURL(root).href;
  // Chunk names are [a-z0-9-]; when the bundle path needs no escaping either,
  // path <-> URL is a prefix swap (pathToFileURL was ~1s of a Kindle start).
  const plain = urlRoot === 'file://' + root;
  const toUrl = plain ? (p) => 'file://' + p : (p) => pathToFileURL(p).href;
  const toPath = plain ? (u) => u.slice(7) : fileURLToPath;
  Module.registerHooks({
    resolve(spec, ctx, next) {
      if (spec.endsWith('.js')) {
        if (spec.startsWith(urlRoot)) return { url: spec, format: 'module', shortCircuit: true };
        if (spec.startsWith(root)) return { url: toUrl(spec), format: 'module', shortCircuit: true };
      }
      return next(spec, ctx);
    },
    load(url, ctx, next) {
      if (url.startsWith(urlRoot) && url.endsWith('.js')) {
        return { format: 'module', source: fs.readFileSync(toPath(url), 'utf8'), shortCircuit: true };
      }
      return next(url, ctx);
    },
  });
}

function rewriteTree(dir, fn) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) { rewriteTree(p, fn); continue; }
    if (!/\.(m?js)$/.test(ent.name) && ent.name !== 'cli') continue;
    const src = fs.readFileSync(p, 'utf8');
    const out = fn(src, p);
    if (out !== src) fs.writeFileSync(p, out);
  }
}

// ---- legacy single-file CJS bundle -------------------------------------------
// cli.js is "// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {BODY})".
// Strip the marker and the wrapper, then build a Function from BODY directly —
// avoids eval()'s parser quirks on Android arm64.
function runCjs() {
  const src = fs.readFileSync(path.join(__dirname, 'cli.js'), 'utf8');
  const prefix = '// @bun @bytecode @bun-cjs\n(function(exports, require, module, __filename, __dirname) {';
  if (!src.startsWith(prefix)) throw new Error('cli.js does not start with expected bun wrapper');
  const trimmed = src.replace(/\s+$/, '');
  if (!trimmed.endsWith('})')) throw new Error('cli.js does not end with expected closing })');
  const body = rewriteExecPath(trimmed.slice(prefix.length, trimmed.length - 2));
  const fn = new Function('exports', 'require', 'module', '__filename', '__dirname', body);
  const m = new Module(__filename, module.parent);
  m.filename = path.join(__dirname, 'cli.js');
  m.paths = Module._nodeModulePaths(__dirname);
  fn(m.exports, require, m, m.filename, __dirname);
}
