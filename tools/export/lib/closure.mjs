// The app file closure: everything one exported app needs from the widget
// tree, plus fonts, statically visible data paths and capability use.
// Shared by the Mac exporter (Resources/widgets) and the Web packager
// (app/...). See tools/export/README.md for the output and export.json.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  REPO_ROOT, DEFAULT_MODULE_ROOT, DEFAULT_FONTS_DIR,
  buildSpecIndex, lookupSpec, resolveModulePath,
} from './engine-resolve.mjs';
import { scanSource, MODULE_CAPS } from './jsscan.mjs';

export const KERNEL_FILES = ['lib/_stdlib.js', 'lib/_runtime.js'];
const SKIP_NAMES = new Set(['.DS_Store', 'export.json']);

// Engine default symbol chain (engine/raster.c build_fallback_chain) used when
// the fonts dir has no fallback.conf.
const ENGINE_FALLBACK_DEFAULTS = [
  'NotoSansSymbols.ttf', 'NotoSansSymbols2-Regular.ttf', 'NotoEmoji.ttf',
  'NotoSansSymbols-Regular-Subsetted.ttf', 'NotoSansSymbols-Regular-Subsetted2.ttf',
];
const FONT_GROUPS = {
  ui: ['Inter-Regular.ttf', 'Inter-Bold.ttf'],
  mono: ['Hack-Regular.ttf', 'Hack-Bold.ttf'],
  symbols: ['NotoSansSymbols.ttf', 'NotoSansSymbols2-Regular.ttf'],
  emoji: ['NotoEmoji.ttf'],
  cjk: ['NotoSansCJKsc-Regular.otf'],
};

export const MANIFEST_KEYS = ['name', 'bundleId', 'version', 'root', 'nav', 'inline', 'exclude', 'files',
  'capabilities', 'fonts', 'data', 'window', 'category', 'services', 'runtime', 'description', 'projects'];

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

export function readManifest(moduleRoot, dirRel, warnings) {
  const p = path.join(moduleRoot, dirRel, 'export.json');
  if (!isFile(p)) return null;
  let m;
  try { m = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) {
    throw new Error(`${dirRel}/export.json: ${e.message}`);
  }
  for (const k of Object.keys(m)) {
    if (!MANIFEST_KEYS.includes(k) && !k.startsWith('_')) warnings.push(`export.json: unknown key "${k}"`);
  }
  for (const k of ['nav', 'inline', 'exclude', 'files', 'capabilities', 'fonts', 'data', 'services']) {
    if (m[k] !== undefined && !Array.isArray(m[k])) throw new Error(`export.json: "${k}" must be an array`);
  }
  m._path = path.join(dirRel, 'export.json');
  return m;
}

// The home launcher's tile list: spec -> {label, requires, section}. Single
// line `{ spec: '...', label: '...', ..., requires: [...] }` entries.
export function launcherEntries(moduleRoot) {
  const out = new Map();
  const appsDir = path.join(moduleRoot, 'apps/system');
  let dir = null;
  try { dir = fs.readdirSync(appsDir).find((d) => d.startsWith('home_launcher@')); } catch {}
  if (!dir) return out;
  const src = fs.readFileSync(path.join(appsDir, dir, 'index.js'), 'utf8');
  const re = /\{\s*spec:\s*'([^']+)'\s*,\s*label:\s*'([^']*)'([^{}]*)\}/g;
  let m;
  while ((m = re.exec(src))) {
    const rest = m[3];
    const req = /requires:\s*\[([^\]]*)\]/.exec(rest);
    const sec = /section:\s*'([^']*)'/.exec(rest);
    out.set(m[1], {
      label: m[2],
      section: sec ? sec[1] : null,
      requires: req ? [...req[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [],
      dev: /dev:\s*true/.test(rest),
    });
  }
  return out;
}

function fallbackChain(fontsDir) {
  const conf = path.join(fontsDir, 'fallback.conf');
  if (isFile(conf)) {
    const names = fs.readFileSync(conf, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (names.length) return { names, source: 'fallback.conf' };
  }
  return { names: ENGINE_FALLBACK_DEFAULTS.filter((n) => isFile(path.join(fontsDir, n))), source: 'engine defaults' };
}

const titleCase = (s) => s.replace(/(^|[-_ ])([a-z])/g, (_, a, b) => (a ? ' ' : '') + b.toUpperCase());

export function buildClosure(spec, opts = {}) {
  const moduleRoot = fs.realpathSync(opts.moduleRoot || DEFAULT_MODULE_ROOT);
  const fontsDir = opts.fontsDir || DEFAULT_FONTS_DIR;
  const dataDir = opts.dataDir || path.join(REPO_ROOT, 'vibe/data');
  const warnings = [];
  const notes = [];
  const index = buildSpecIndex(moduleRoot);
  const rel = (abs) => path.relative(moduleRoot, abs).split(path.sep).join('/');
  const inRoot = (abs) => !rel(abs).startsWith('..') && !path.isAbsolute(rel(abs));

  const rootHit = lookupSpec(index, spec);
  if (!rootHit) throw new Error(`cannot resolve spec: ${spec}`);
  const manifest = opts.noManifest ? null : readManifest(moduleRoot, rootHit.entry.dir, warnings);
  let rootEntry = rootHit.entry;
  if (manifest && manifest.root) {
    const h = lookupSpec(index, manifest.root);
    if (!h) throw new Error(`export.json root does not resolve: ${manifest.root}`);
    rootEntry = h.entry;
  }

  const exclude = [...(manifest?.exclude || []), ...(opts.exclude || [])].map((e) => e.replace(/\/+$/, ''));
  const excludedSpecs = new Set();
  const excludePaths = [];
  for (const e of exclude) {
    const h = /@/.test(e) && !e.includes('/') ? lookupSpec(index, e) : null;
    if (h) excludedSpecs.add(h.entry.spec); else excludePaths.push(e);
  }
  const isExcluded = (r) => excludePaths.some((e) => r === e || r.startsWith(e + '/') || r === e + '.js');

  const files = new Map();     // rel -> {path, why, from}
  const excluded = [];
  const widgets = new Map();   // spec -> {spec, dir, why, from}
  const scans = new Map();     // rel -> scan result
  const dataRefs = [];
  const mentions = new Map();
  const queue = [];

  const addFile = (r, why, from) => {
    if (files.has(r)) return false;
    if (isExcluded(r)) { excluded.push({ path: r, why, from }); return false; }
    files.set(r, { path: r, why, from: from || null });
    if (r.endsWith('.js')) queue.push(r);
    return true;
  };
  const addDirFiles = (dirRel, why, from) => {
    const walk = (d) => {
      const abs = path.join(moduleRoot, d);
      const ents = fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const e of ents) {
        if (SKIP_NAMES.has(e.name) || e.name.startsWith('.')) continue;
        const r = d + '/' + e.name;
        if (isDir(path.join(moduleRoot, r))) {
          // a nested widget dir is its own widget, not part of this one
          if (/@/.test(e.name) && isFile(path.join(moduleRoot, r, 'index.js'))) continue;
          walk(r);
        } else addFile(r, why, from);
      }
    };
    walk(dirRel);
  };
  const addWidget = (entry, why, from, iconOnly) => {
    if (excludedSpecs.has(entry.spec)) { excluded.push({ path: entry.dir, spec: entry.spec, why, from }); return; }
    const prev = widgets.get(entry.spec);
    if (prev && (!prev.iconOnly || iconOnly)) return;
    widgets.set(entry.spec, { spec: entry.spec, dir: entry.dir, why, from: from || null, iconOnly: !!iconOnly });
    if (iconOnly) {
      if (entry.files['icon.js']) addFile(entry.files['icon.js'], 'icon of ' + entry.spec, from);
      else warnings.push(`${from}: renderIcon('${entry.spec}') but it has no icon.js (draws the lettered tile)`);
    } else addDirFiles(entry.dir, why === 'root' ? 'app dir' : `${why} ${entry.spec}`, from);
  };

  // Seed: kernel, root, export.json lists.
  for (const k of KERNEL_FILES) {
    if (!isFile(path.join(moduleRoot, k))) throw new Error(`missing ${k} under ${moduleRoot}`);
    files.set(k, { path: k, why: 'kernel', from: null });
  }
  addWidget(rootEntry, 'root', null);
  for (const [key, why] of [['nav', 'nav'], ['inline', 'inline']]) {
    for (const s of manifest?.[key] || []) {
      const h = lookupSpec(index, s);
      if (!h) { warnings.push(`export.json ${key}: cannot resolve ${s}`); continue; }
      addWidget(h.entry, why, 'export.json');
    }
  }
  for (const ef of opts.extraFiles || []) addFile(ef.path, 'dynamic', ef.by);
  for (const f of [...(manifest?.files || []), ...(opts.include || [])]) {
    const r = f.replace(/\/+$/, '');
    const abs = path.join(moduleRoot, r);
    if (isDir(abs)) addDirFiles(r, 'export.json files', 'export.json');
    else if (isFile(abs)) addFile(r, 'export.json files', 'export.json');
    else warnings.push(`export.json files: no such path ${r}`);
  }

  // Walk JS: requires and spec literals, recursively.
  const walkQueue = () => { while (queue.length) {
    const r = queue.shift();
    const abs = path.join(moduleRoot, r);
    const scan = scanSource(fs.readFileSync(abs, 'utf8'));
    scans.set(r, scan);
    if (KERNEL_FILES.includes(r)) continue; // kernel: no requires; its specs are generic
    const baseDir = path.dirname(fs.realpathSync(abs));
    for (const q of scan.requires) {
      if (q.dynamic) warnings.push(`${r}:${q.line}: non-literal require(${q.expr})` + (q.ids.length ? `; took literals ${q.ids.join(', ')}` : '; NOT resolved statically'));
      for (const id of q.ids) {
        const res = resolveModulePath(moduleRoot, baseDir, id);
        if (!res) { warnings.push(`${r}:${q.line}: require('${id}') does not resolve (engine returns undefined)`); continue; }
        if (!inRoot(res)) { warnings.push(`${r}:${q.line}: require('${id}') resolves outside the module root: ${res}`); continue; }
        const rr = rel(res);
        if (!files.has(rr) && isExcluded(rr)) { excluded.push({ path: rr, why: `require('${id}')`, from: `${r}:${q.line}` }); continue; }
        addFile(rr, `require('${id}')`, `${r}:${q.line}`);
      }
    }
    for (const c of scan.specCalls) {
      const where = `${r}:${c.line}`;
      if (c.fn === 'env.close') continue;
      if (!c.spec) { notes.push(`${where}: ${c.fn}(${c.expr}) is not a literal; add targets to export.json nav/inline if needed`); continue; }
      const h = lookupSpec(index, c.spec);
      if (!h) { warnings.push(`${where}: ${c.fn}('${c.spec}') does not resolve`); continue; }
      const why = c.fn === 'env.navigate' ? 'navigate' : c.fn === 'env.renderIcon' ? 'icon' : 'render';
      if (why === 'navigate' && h.entry.spec !== rootEntry.spec && !widgets.has(h.entry.spec) && !excludedSpecs.has(h.entry.spec)) {
        warnings.push(`${where}: navigates to ${h.entry.spec} (added to the closure)`);
      }
      addWidget(h.entry, why, where, why === 'icon');
    }
    for (const m of scan.specMentions) {
      const h = lookupSpec(index, m.spec);
      if (h && !mentions.has(h.entry.spec)) mentions.set(h.entry.spec, `${r}:${m.line}`);
    }
    for (const f of scan.fsCalls) dataRefs.push({ ...f, from: `${r}:${f.line}` });
  } };
  walkQueue();

  // Host-rendered widgets. The overlay keyboard (input.keyboard@medium(),
  // engine/runtime.c) is drawn by hosts without a hardware keyboard (Kindle,
  // touch-only web) when a widget asks for text. Exporters for a hardware
  // keyboard host may exclude it.
  const kbUser = [...files.keys()].find((r) => !KERNEL_FILES.includes(r) && !r.startsWith('lib/') && scans.get(r)?.keyboard);
  if (kbUser && !opts.noHostWidgets) {
    const h = lookupSpec(index, 'input.keyboard@medium()');
    if (h) addWidget(h.entry, 'host', `overlay keyboard (engine/runtime.c); text input in ${kbUser}`);
    walkQueue();
  }

  // Data paths that are statically visible.
  const data = [];
  for (const d of dataRefs) {
    if (!d.path) continue;
    let kind, rp = d.path, exists = null;
    if (rp.startsWith('$VIBE_ROOT/data/')) { kind = 'data'; rp = rp.slice('$VIBE_ROOT/data/'.length); }
    else if (rp.startsWith('$VIBE_ROOT/')) kind = 'vibe-root';
    else if (rp.startsWith('/')) kind = 'absolute';
    else kind = 'data';
    if (kind === 'data') exists = isFile(path.join(dataDir, rp)) || isDir(path.join(dataDir, rp));
    data.push({ op: d.op, path: rp, kind, exists, from: d.from });
  }
  const dataSeed = [];
  for (const s of manifest?.data || []) {
    const cands = [path.join(dataDir, s), path.join(REPO_ROOT, s)];
    const src = cands.find((c) => isFile(c) || isDir(c));
    if (!src) { warnings.push(`export.json data: not found ${s}`); continue; }
    dataSeed.push({ path: path.relative(src.startsWith(dataDir) ? dataDir : path.dirname(src), src), src });
  }

  // Fonts.
  const appFiles = [...files.keys()].filter((r) => !KERNEL_FILES.includes(r) && r.endsWith('.js'));
  const monoBy = appFiles.filter((r) => scans.get(r)?.mono);
  const monoMention = appFiles.filter((r) => scans.get(r)?.monoMention && !scans.get(r)?.mono);
  const wantFonts = new Set(manifest?.fonts || []);
  const fonts = [], missingFonts = [];
  const addFont = (name, why, optional) => {
    if (fonts.some((f) => f.file === name)) return;
    const abs = path.join(fontsDir, name);
    if (!isFile(abs)) { if (!missingFonts.includes(name)) missingFonts.push(name); warnings.push(`font ${name} not found in ${fontsDir}`); return; }
    fonts.push({ file: name, src: abs, bytes: fs.statSync(abs).size, why, optional: !!optional });
  };
  for (const f of FONT_GROUPS.ui) addFont(f, 'UI face, always', false);
  if (monoBy.length || wantFonts.has('mono')) for (const f of FONT_GROUPS.mono) addFont(f, monoBy.length ? `setFont(.., 'mono') in ${monoBy.join(', ')}` : 'export.json fonts', false);
  else if (monoMention.length) {
    for (const f of FONT_GROUPS.mono) addFont(f, `'mono' literal in ${monoMention.join(', ')}`, false);
    notes.push(`mono font included because of a 'mono' literal outside setFont in ${monoMention.join(', ')}`);
  }
  const chain = fallbackChain(fontsDir);
  for (const f of chain.names) addFont(f, `symbol fallback (${chain.source})`, true);
  if (wantFonts.has('cjk')) for (const f of FONT_GROUPS.cjk) addFont(f, 'export.json fonts: cjk', true);
  for (const k of wantFonts) if (!FONT_GROUPS[k]) warnings.push(`export.json fonts: unknown group "${k}" (known: ${Object.keys(FONT_GROUPS).join(', ')})`);

  // Capabilities.
  const launcher = launcherEntries(moduleRoot);
  const tile = launcher.get(rootEntry.spec) || null;
  // uses/checks: from the widgets' own files (strong). libUses/libChecks:
  // from shared lib/ and providers modules the app pulls in; a lib like
  // _android.js touches many APIs but the app may call one of its functions,
  // so these are hints, not demands.
  const caps = { requires: [], uses: {}, checks: {}, libUses: {}, libChecks: {} };
  const push = (obj, k, ev) => { (obj[k] ||= []).includes(ev) || obj[k].push(ev); };
  for (const k of tile?.requires || []) caps.requires.push(k);
  for (const k of manifest?.capabilities || []) if (!caps.requires.includes(k)) caps.requires.push(k);
  const isLib = (r) => r.startsWith('lib/') || r.startsWith('data/');
  for (const r of appFiles) {
    const s = scans.get(r);
    for (const a of s.apis) push(isLib(r) ? caps.libUses : caps.uses, a.cap, `${r}:${a.line} env.${a.api}`);
    for (const c of s.capChecks) push(isLib(r) ? caps.libChecks : caps.checks, c.key, `${r}:${c.line} ${c.how}`);
  }
  for (const [r, f] of files) {
    const m = /require\('([^']+)'\)/.exec(f.why) || (f.why === 'dynamic' ? [null, path.basename(r, '.js')] : null);
    if (!m) continue;
    const id = path.basename(r) === 'index.js' ? path.basename(path.dirname(r)) : path.basename(r, '.js');
    if (MODULE_CAPS[id]) push(caps.uses, MODULE_CAPS[id], `${f.from} require('${m[1]}')`);
  }
  const usesAny = (k) => !!(caps.uses[k] || caps.requires.includes(k));
  const uses = {
    http: usesAny('network'), gl: usesAny('appGl'), audio: usesAny('audio') || usesAny('midiSynth'),
    mic: usesAny('audioCapture'), camera: usesAny('camera'), location: usesAny('gps'),
    contacts: usesAny('contactsProvider'), calendar: usesAny('calendarProvider'),
    pty: usesAny('pty') || usesAny('terminal'), jni: usesAny('androidJni'), webview: usesAny('webview'),
    mono: fonts.some((f) => f.file.startsWith('Hack')),
  };

  // Sizes, hashes.
  const fileList = [...files.values()].map((f) => {
    const buf = fs.readFileSync(path.join(moduleRoot, f.path));
    return { ...f, bytes: buf.length, sha256: sha256(buf) };
  }).sort((a, b) => (a.path < b.path ? -1 : 1));
  const jsBytes = fileList.reduce((s, f) => s + f.bytes, 0);
  const fontBytes = fonts.filter((f) => !f.optional).reduce((s, f) => s + f.bytes, 0);
  const optFontBytes = fonts.filter((f) => f.optional).reduce((s, f) => s + f.bytes, 0);

  for (const d of index.dups) if (widgets.has(d.spec)) warnings.push(`spec ${d.spec} is defined twice: ${d.kept} (used) and ${d.ignored}`);
  const iconRel = rootEntry.files['icon.js'] || null;
  if (!iconRel) warnings.push(`${rootEntry.spec} has no icon.js; the icon renders as a lettered tile`);

  const dirName = rootEntry.dir.split('/').pop().split('@')[0];
  const name = manifest?.name || tile?.label || titleCase(dirName);
  return {
    spec: rootEntry.spec,
    requested: spec,
    entry: rootEntry.files['index.js'],
    dir: rootEntry.dir,
    icon: iconRel,
    moduleRoot,
    fontsDir,
    manifest: manifest ? Object.fromEntries(Object.entries(manifest).filter(([k]) => !k.startsWith('_'))) : null,
    manifestPath: manifest?._path || null,
    name,
    bundleId: manifest?.bundleId || 'com.berrry.app.' + dirName.replace(/[^a-z0-9]+/gi, '').toLowerCase(),
    version: manifest?.version || null,
    launcher: tile,
    widgets: [...widgets.values()],
    files: fileList,
    fonts,
    missingFonts,
    data,
    dataSeed,
    excluded,
    mentions: [...mentions.entries()].filter(([s]) => !widgets.has(s) || widgets.get(s).iconOnly).map(([s, from]) => ({ spec: s, from })),
    caps,
    uses,
    warnings,
    notes,
    totals: {
      files: fileList.length, bytes: jsBytes,
      fonts: fonts.filter((f) => !f.optional).length, fontBytes,
      optionalFonts: fonts.filter((f) => f.optional).length, optionalFontBytes: optFontBytes,
    },
  };
}
