// Spec <-> directory and require() resolution, ported line for line from
// engine/modules.c (derive_spec, fixup_name, try_module_file,
// resolve_module_path, build_widget_file_index_rec). Keep the two in sync: if
// modules.c changes, change this file in the same commit. When the host runner
// grows `--resolve-spec`, specIndex() can defer to it; the require port stays
// (it needs no running engine and is exercised by the dynamic pass, which
// fails loudly on any disagreement).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const DEFAULT_MODULE_ROOT = path.join(REPO_ROOT, 'vibe/android/eink/minimal_phone');
export const DEFAULT_FONTS_DIR = path.join(REPO_ROOT, 'vibe/fonts');

// modules.c fixup_name(): directory names whose spec differs from the name.
const FIXUPS = {
  notes_editor: 'notes.editor',
  multi_counter: 'multi-counter',
  home_launcher: 'home.launcher',
  todos_checklist: 'todos.checklist',
  timer_pomodoro: 'timer.pomodoro',
  egl_service: 'egl-service',
  gl_iframe: 'gl-iframe',
  kindle_unsupported: 'kindle.unsupported',
  sms_convo: 'sms.convo',
  sms_compose: 'sms.compose',
  gallery_image: 'gallery.image',
  reader_book: 'reader.book',
};
export function fixupName(n) { return Object.prototype.hasOwnProperty.call(FIXUPS, n) ? FIXUPS[n] : n; }

// modules.c derive_spec(): rel dir (relative to the module root) -> spec.
export function deriveSpec(relDir) {
  const segs = relDir.split('/').filter(Boolean).slice(0, 16);
  if (segs.length < 2) return relDir;
  const entity = segs[0];
  const leaf = segs[segs.length - 1];
  const atI = leaf.indexOf('@');
  const nameBuf = atI >= 0 ? leaf.slice(0, atI) : leaf;
  const fixed = fixupName(nameBuf);
  let suffix = '';
  if (atI >= 0) {
    const at = leaf.slice(atI);
    const d = at.indexOf('__');
    suffix = d >= 0 ? at.slice(0, d) + '(' + at.slice(d + 2) + ')' : at + '()';
  }
  if (entity === 'apps') return 'app.' + fixed + suffix;
  if (entity === 'widgets' || entity === 'controls') {
    return segs.slice(1, -1).join('.') + '.' + fixed + suffix;
  }
  if (entity === 'dev') {
    if (nameBuf === 'egl_service' || nameBuf === 'gl_iframe') return 'test.' + fixed + suffix;
    if (nameBuf === 'fonttest') return 'tool.' + fixed + suffix;
    return 'app.' + fixed + suffix;
  }
  return leaf;
}

function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function real(p) { try { return fs.realpathSync(p); } catch { return p; } }

// modules.c try_module_file(): exact, then +".js", then /index.js.
export function tryModuleFile(base) {
  if (isFile(base)) return real(base);
  if (!base.endsWith('.js') && isFile(base + '.js')) return real(base + '.js');
  const idx = path.join(base, 'index.js');
  if (isFile(idx)) return real(idx);
  return null;
}

// C join_path() is a plain "a/b" join; path.join also normalizes "./" and
// "..", which resolves to the same file for every id in the tree.
const join = (a, b) => path.join(a, b);

// modules.c resolve_module_path(): baseDir is the requiring file's directory.
export function resolveModulePath(moduleRoot, baseDir, rawId) {
  if (!rawId) return null;
  const isRelative = rawId[0] === '.' && (rawId[1] === '/' || rawId[1] === '.');
  const isAbsolute = rawId[0] === '/';
  let r;
  if (isAbsolute || isRelative) {
    r = tryModuleFile(isAbsolute ? rawId : join(baseDir, rawId));
    if (r) return r;
  }
  if (moduleRoot) {
    if (rawId === '_android' || rawId === '_android.js' || rawId === './_android.js') {
      if ((r = tryModuleFile(join(moduleRoot, 'lib/_android.js')))) return r;
      if ((r = tryModuleFile(join(moduleRoot, '_android.js')))) return r;
    }
    if ((r = tryModuleFile(join(moduleRoot, rawId)))) return r;
    if ((r = tryModuleFile(join(join(moduleRoot, 'lib'), rawId)))) return r;
    if ((r = tryModuleFile(join(join(moduleRoot, 'data/providers'), rawId)))) return r;
  }
  if (!isRelative && baseDir) {
    if ((r = tryModuleFile(join(baseDir, rawId)))) return r;
  }
  return null;
}

// modules.c build_widget_file_index_rec(): every index.js / icon.js /
// link-params under the module root, keyed by the spec of its directory. The
// engine walks the whole root; only apps/widgets/controls/dev produce dotted
// specs, so walking those is equivalent for every spec a widget can name (and
// skips data/, which can hold thousands of files). First hit wins in the
// engine (readdir order); duplicates are reported so nobody relies on that.
export function buildSpecIndex(moduleRoot) {
  const byKey = new Map();   // spec -> {dir, files:{index.js, icon.js, link-params}}
  const dups = [];
  const walk = (rel) => {
    const abs = rel ? path.join(moduleRoot, rel) : moduleRoot;
    let ents;
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of ents) {
      if (e.name[0] === '.') continue;
      const childRel = rel ? rel + '/' + e.name : e.name;
      const childAbs = path.join(moduleRoot, childRel);
      if (isDir(childAbs)) { walk(childRel); continue; }
      if (e.name === 'index.js' || e.name === 'icon.js' || e.name === 'link-params') {
        if (!rel.includes('/')) continue; // derive_spec needs >= 2 segments
        const spec = deriveSpec(rel);
        let ent = byKey.get(spec);
        if (!ent) { ent = { spec, dir: rel, files: {} }; byKey.set(spec, ent); }
        else if (ent.dir !== rel) {
          if (!ent.files[e.name]) ent.files[e.name] = childRel; // engine: first per (spec,file)
          dups.push({ spec, kept: ent.dir, ignored: rel });
          continue;
        }
        ent.files[e.name] = childRel;
      }
    }
  };
  for (const top of ['apps', 'widgets', 'controls', 'dev']) {
    if (isDir(path.join(moduleRoot, top))) walk(top);
  }
  return { byKey, dups };
}

// The engine matches specs exactly ("app.orrery@full()"). A bare literal
// ("app.ask@full", as inline boxes print it) is completed with "()" by the
// terminal before env.render; we accept the same, and as a last resort match
// on the part before "(" when that is unique.
export function lookupSpec(index, spec) {
  if (!spec) return null;
  const s = spec.trim();
  if (index.byKey.has(s)) return { entry: index.byKey.get(s), how: 'exact' };
  if (!s.includes('(') && index.byKey.has(s + '()')) return { entry: index.byKey.get(s + '()'), how: 'added ()' };
  const base = s.split('(')[0];
  const hits = [...index.byKey.values()].filter((e) => e.spec.split('(')[0] === base);
  if (hits.length === 1) return { entry: hits[0], how: 'base match' };
  // "app.home.launcher@full" for "app.home.launcher@full+scroll(columns~int)"
  if (!/[+(]/.test(s)) {
    const loose = [...index.byKey.values()].filter((e) => e.spec.split(/[+(]/)[0] === s);
    if (loose.length === 1) return { entry: loose[0], how: 'name@size match' };
  }
  return null;
}

export const SPEC_RE = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+@[a-z]+[a-z0-9+_~-]*(?:\([^()]*\))?$/i;
