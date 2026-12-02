// Module loader: the engine's widget index (engine/modules.c derive_spec,
// find_widget_file_for_spec), resolve_module_path and the CommonJS wrapper
// with require(). Sources come from the dev server (tools/web/serve.mjs) by
// synchronous fetch, because require() is synchronous in the engine.
//
// Paths inside the host are module-root-relative ("apps/time/clock@full/index.js");
// the server serves them at /m/<path>.

const FIXUPS = {
  notes_editor: 'notes.editor', multi_counter: 'multi-counter', home_launcher: 'home.launcher',
  todos_checklist: 'todos.checklist', timer_pomodoro: 'timer.pomodoro', egl_service: 'egl-service',
  gl_iframe: 'gl-iframe', kindle_unsupported: 'kindle.unsupported', sms_convo: 'sms.convo',
  sms_compose: 'sms.compose', gallery_image: 'gallery.image', reader_book: 'reader.book',
};

// modules.c derive_spec, segment for segment (16 segments max, like strtok_r).
export function deriveSpec(relDir) {
  if (!relDir) return '';
  const segs = relDir.split('/').filter(Boolean).slice(0, 16);
  if (segs.length < 2) return relDir;
  const entity = segs[0];
  const leaf = segs[segs.length - 1];
  const at = leaf.indexOf('@');
  const name = at >= 0 ? leaf.slice(0, at) : leaf;
  const fixed = FIXUPS[name] || name;
  let suffix = '';
  if (at >= 0) {
    const atBuf = leaf.slice(at);
    const d = atBuf.indexOf('__');
    suffix = d >= 0 ? atBuf.slice(0, d) + '(' + atBuf.slice(d + 2) + ')' : atBuf + '()';
  }
  if (entity === 'apps') return 'app.' + fixed + suffix;
  if (entity === 'widgets' || entity === 'controls') {
    return segs.slice(1, -1).join('.') + '.' + fixed + suffix;
  }
  if (entity === 'dev') {
    if (name === 'egl_service' || name === 'gl_iframe') return 'test.' + fixed + suffix;
    if (name === 'fonttest') return 'tool.' + fixed + suffix;
    return 'app.' + fixed + suffix;
  }
  return leaf;
}

function dirname(p) { const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : (i === 0 ? '/' : '.'); }

// POSIX-style normalisation of a module-root-relative path ("a/./b/../c").
export function normPath(p) {
  const out = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') out.pop(); else out.push(s);
  }
  return out.join('/');
}
function join(a, b) { return normPath(a ? a + '/' + b : b); }

// Synchronous text fetch. Null on any failure (missing file = NULL in C).
export function fetchTextSync(url) {
  try {
    const x = new XMLHttpRequest();
    x.open('GET', url, false);
    x.send(null);
    return x.status === 200 ? x.responseText : null;
  } catch (e) { return null; }
}
export function fetchBytesSync(url) {
  // Sync XHR cannot use responseType arraybuffer; the x-user-defined charset
  // keeps each byte in the low 8 bits of a char.
  try {
    const x = new XMLHttpRequest();
    x.open('GET', url, false);
    x.overrideMimeType('text/plain; charset=x-user-defined');
    x.send(null);
    if (x.status !== 200) return null;
    const s = x.responseText, out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  } catch (e) { return null; }
}

export class Modules {
  constructor(base = '/m/') {
    this.base = base;
    this.files = new Set();       // every file under the module root (data/ excluded)
    this.index = new Map();       // spec + '\0' + filename -> path
    this.cache = new Map();       // resolved path -> exports
    this.sources = new Map();
  }

  async loadTree() {
    const res = await fetch('/__tree', { cache: 'no-store' });
    const list = await res.json();
    this.files = new Set(list);
    this.index.clear();
    // build_widget_file_index_rec: icon.js / index.js / link-params, first
    // one in walk order wins (path_cache_add refuses duplicates).
    for (const f of list) {
      const slash = f.lastIndexOf('/');
      if (slash < 0) continue;
      const leaf = f.slice(slash + 1);
      if (leaf !== 'index.js' && leaf !== 'icon.js' && leaf !== 'link-params') continue;
      const key = deriveSpec(f.slice(0, slash)) + '\0' + leaf;
      if (!this.index.has(key)) this.index.set(key, f);
    }
  }

  findFile(spec, filename) { return spec ? this.index.get(spec + '\0' + filename) || null : null; }
  findIndex(spec) { return this.findFile(spec, 'index.js'); }
  findIcon(spec) { return this.findFile(spec, 'icon.js'); }

  specForPath(path) {
    const slash = path.lastIndexOf('/');
    return slash > 0 && path.slice(slash + 1) === 'index.js' ? deriveSpec(path.slice(0, slash)) : 'widget';
  }

  exists(path) {
    if (this.files.has(path)) return true;
    if (path.startsWith('data/')) {
      // A regular file only (try_module_file): data/providers/x is a directory.
      if (!this.statCache) this.statCache = new Map();
      if (!this.statCache.has(path)) {
        let st = null;
        try { st = JSON.parse(fetchTextSync('/__stat?p=' + encodeURIComponent(path)) || 'null'); } catch { st = null; }
        this.statCache.set(path, !!st && !st.isDir);
      }
      return this.statCache.get(path);
    }
    return false;
  }

  // try_module_file: base, base.js, base/index.js.
  tryFile(base) {
    base = normPath(base);
    if (this.exists(base)) return base;
    if (!base.endsWith('.js') && this.exists(base + '.js')) return base + '.js';
    if (this.exists(base + '/index.js')) return base + '/index.js';
    return null;
  }

  // resolve_module_path. Absolute ids are taken relative to the module root
  // when they point inside it (/sdcard/berry-os/vibe/android/eink/minimal_phone/...).
  resolve(baseDir, rawId) {
    if (!rawId) return null;
    const isRel = rawId[0] === '.' && (rawId[1] === '/' || rawId[1] === '.');
    const isAbs = rawId[0] === '/';
    let r;
    if (isAbs || isRel) {
      const cand = isAbs ? absToRel(rawId) : join(baseDir, rawId);
      if (cand != null && (r = this.tryFile(cand))) return r;
    }
    if (rawId === '_android' || rawId === '_android.js' || rawId === './_android.js') {
      if ((r = this.tryFile('lib/_android.js'))) return r;
      if ((r = this.tryFile('_android.js'))) return r;
    }
    if (!isAbs) {
      if ((r = this.tryFile(rawId))) return r;
      if ((r = this.tryFile('lib/' + rawId))) return r;
      if ((r = this.tryFile('data/providers/' + rawId))) return r;
      if (!isRel && baseDir && (r = this.tryFile(join(baseDir, rawId)))) return r;
    }
    return null;
  }

  source(path) {
    if (this.sources.has(path)) return this.sources.get(path);
    const s = fetchTextSync(this.base + path.split('/').map(encodeURIComponent).join('/'));
    if (s != null) this.sources.set(path, s);
    return s;
  }

  // load_commonjs: wrap, evaluate in the global scope, cache exports before
  // the body runs (cycles see the partial exports, as in C).
  load(path) {
    if (this.cache.has(path)) return this.cache.get(path).exports;
    const src = this.source(path);
    if (src == null) throw new Error('cannot read module ' + path);
    const fn = (0, eval)('(function(module, exports, require) {\n' + src +
                         '\n})\n//# sourceURL=' + location.origin + this.base + path);
    const module = { exports: {} };
    this.cache.set(path, module);
    const baseDir = dirname(path);
    const require = (id) => {
      id = String(id);
      const p = this.resolve(baseDir, id);
      if (!p) throw new Error("Cannot find module '" + id + "'");
      return this.load(p);
    };
    fn.call(undefined, module, module.exports, require);
    return module.exports;
  }

  // eval_file: a global script (stdlib, kernel).
  evalGlobal(path) {
    const src = this.source(path);
    if (src == null) throw new Error('cannot read ' + path);
    (0, eval)(src + '\n//# sourceURL=' + location.origin + this.base + path);
  }

  clear() { this.cache.clear(); this.sources.clear(); }
}

export const VIBE_ROOT = '/sdcard/berry-os/vibe';
export const MODULE_ROOT_ABS = VIBE_ROOT + '/android/eink/minimal_phone';

// An absolute device path -> module-root-relative path, or null when it is
// outside the module root (the web host has no files there).
export function absToRel(p) {
  if (p === MODULE_ROOT_ABS) return '';
  if (p.startsWith(MODULE_ROOT_ABS + '/')) return normPath(p.slice(MODULE_ROOT_ABS.length + 1));
  if (p === VIBE_ROOT + '/data' || p.startsWith(VIBE_ROOT + '/data/')) return normPath('data/' + p.slice(VIBE_ROOT.length + 6));
  return null;
}
