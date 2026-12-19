#!/usr/bin/env node
// Generate os/lib/_wine_catalog.js: the programs
// app.wine@full shows, the same set the web desktop shows, from the pinned
// site version (tools/wine/wine-assembly.lock WINE_SITE_VERSION).
//
//   node tools/wine/gen-catalog.js            # writes lib/_wine_catalog.js
//   node tools/wine/gen-catalog.js --check    # exit 1 when it is stale
//
// --check writes nothing. It regenerates in memory from the pinned site and
// names the apps whose entries differ from the committed catalog (controls,
// files, icon, persistFiles, ...), then compares the web repo's committed
// lib/apps.js (../wine-assembly HEAD, or $WINE_ASSEMBLY_DIR) with the pinned
// site's: a change there reaches us only once it is deployed and the lock
// moves to that version. Exit 1 on either drift, 0 when in sync; no web repo
// or no network is said and is not a failure (tools/wine/test-events.sh
// prints a WARNING for exit 1).
//
// Source of truth: the site's own lib/apps.js (DESKTOP_APPS + APPS),
// lib/dll-registry.js, lib/app-file-sizes.generated.js and
// lib/app-icon-manifest.json at that version. They are evaluated in a bare vm
// context (no require, no fs, no network). Every file the catalog lists was
// answered 200 by the site at that version (HEAD), so the app only ever
// fetches what berrry.app already publishes (wine-assembly
// tools/deploy-berrry.js decides that). A file the site split into
// name.part000.. (deploy-berrry.js, > 20 MB) is listed with its part count.
// Exes and DLLs are downloaded once (build/wine/cache/site-v<N>/) to read
// their imports: a DLL in the web's DLL_PATHS that a program imports but does
// not list (WordPad -> riched20 -> usp10) is added, as the web's
// resolveDllGraph does at boot.
//
// Every file the catalog lists (fonts, program files, desktop icons) carries
// the sha256 of the bytes the app receives (`h`; `ih` for an icon; a split
// file's hash is the joined file's). lib/_wine_apps.js refuses a download
// whose hash differs, so what berrry.app serves is checked against what was
// generated here. The hashes are read once from the site (streamed, not kept)
// into build/wine/cache/site-v<N>/sha256.json; a regeneration at the same
// version reuses the committed catalog's hash for a file of the same path and
// size, so --check needs no download. An .html file has none: the site
// splices its own Open Graph tags into it (see sizeOk in _wine_apps.js).
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'os/lib/_wine_catalog.js');
const lock = fs.readFileSync(path.join(__dirname, 'wine-assembly.lock'), 'utf8');
const VERSION = (lock.match(/^WINE_SITE_VERSION=(\d+)/m) || [])[1];
if (!VERSION) throw new Error('no WINE_SITE_VERSION in wine-assembly.lock');
const BASE = `https://wine-assembly-v${VERSION}.dev.berrry.app/`;
const CACHE = path.join(ROOT, 'build/wine/cache/site-v' + VERSION);
const CHECK = process.argv.includes('--check');

// Programs this host cannot run, beyond what the registry says (a WAT
// screensaver, a 16-bit NE exe): measured by tools/wine/test-events.sh sweep.
// Keep the reason short; the desktop shows it when the icon is tapped.
const NOTES = require('./catalog-notes.json');

async function get(rel, { binary = false, cache = true } = {}) {
  const file = path.join(CACHE, 'files', rel);
  if (cache && fs.existsSync(file)) return binary ? fs.readFileSync(file) : fs.readFileSync(file, 'utf8');
  const res = await fetch(BASE + encodeURI(rel));
  if (!res.ok) throw new Error(`GET ${rel}: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (cache) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, buf); }
  return binary ? buf : buf.toString('utf8');
}
const headCache = {};
const headFile = path.join(CACHE, 'head.json');
if (fs.existsSync(headFile)) Object.assign(headCache, JSON.parse(fs.readFileSync(headFile, 'utf8')));
async function head(rel) {
  if (rel in headCache) return headCache[rel];
  let r = null;
  for (let i = 0; i < 3 && r === null; i++) {
    try {
      const res = await fetch(BASE + encodeURI(rel), { method: 'HEAD' });
      r = res.ok ? +(res.headers.get('content-length') || -1) : 0;
    } catch (e) { if (i === 2) throw e; }
  }
  headCache[rel] = r;
  return r;
}
// Bytes the app will receive for a path. The site gzips on the wire, so a
// HEAD's content-length is the compressed size and an identity request has
// none: take the site's own size table, else a file already fetched, else
// count a GET (cached in head.json).
let SIZES = {};
async function trueSize(rel) {
  if (SIZES[rel]) return SIZES[rel];
  const file = path.join(CACHE, 'files', rel);
  if (fs.existsSync(file)) return fs.statSync(file).size;
  const k = 'len:' + rel;
  if (!(k in headCache)) {
    const res = await fetch(BASE + encodeURI(rel));
    if (!res.ok) throw new Error(`GET ${rel}: ${res.status}`);
    let n = 0;
    for await (const chunk of res.body) n += chunk.length;
    headCache[k] = n;
  }
  return headCache[k];
}
// Published size and part count of a repo-relative path, or null.
async function published(rel) {
  if (await head(rel)) return { size: await trueSize(rel), parts: 0 };
  let size = 0, parts = 0;
  for (;; parts++) {
    const part = `${rel}.part${String(parts).padStart(3, '0')}`;
    if (!(await head(part))) break;
    if (!SIZES[rel]) size += await trueSize(part);
  }
  return parts ? { size: SIZES[rel] || size, parts } : null;
}
// The path the site serves a file at. Some file names with spaces are
// published with underscores (v779: "gta2 manager.exe" is gta2_manager.exe)
// while lib/apps.js keeps the original name; the guest path keeps it too.
async function served(rel) {
  if (!/ /.test(rel) || await head(rel) || await head(rel + '.part000')) return rel;
  const u = rel.replace(/ /g, '_');
  return await head(u) || await head(u + '.part000') ? u : rel;
}
// sha256 of a published file as the app receives it (parts joined in order),
// or undefined for .html (never byte-stable, see above).
const shaFile = path.join(CACHE, 'sha256.json');
const shaCache = fs.existsSync(shaFile) ? JSON.parse(fs.readFileSync(shaFile, 'utf8')) : {};
const oldSha = {};
try {
  const old = evalModule(fs.readFileSync(OUT, 'utf8'));
  if (old && old.version === +VERSION) {
    const keep = (u, n, h) => { if (u && h) oldSha[u + '\n' + n] = h; };
    for (const f of old.fonts || []) keep(f.u, f.n, f.h);
    for (const a of old.apps || []) {
      for (const f of a.files || []) keep(f.u, f.n, f.h);
      if (a.icon) keep(a.icon, 'icon', a.ih);
    }
  }
} catch (e) {}
let shaDirty = 0;
async function sha(rel, parts, n) {
  if (/\.html?$/i.test(rel)) return undefined;
  const key = rel + '\n' + (n == null ? 'icon' : n);
  if (shaCache[key]) return shaCache[key];
  if (oldSha[key]) return (shaCache[key] = oldSha[key]);
  const h = crypto.createHash('sha256');
  let len = 0;
  const names = parts ? Array.from({ length: parts }, (_, j) => `${rel}.part${String(j).padStart(3, '0')}`) : [rel];
  for (const p of names) {
    const file = path.join(CACHE, 'files', p);
    if (fs.existsSync(file)) { const b = fs.readFileSync(file); h.update(b); len += b.length; continue; }
    let res = null;
    for (let i = 0; i < 3 && !res; i++) {
      try { res = await fetch(BASE + encodeURI(p)); } catch (e) { if (i === 2) throw e; }
    }
    if (!res.ok) throw new Error(`GET ${p}: ${res.status}`);
    for await (const chunk of res.body) { h.update(chunk); len += chunk.length; }
  }
  if (n != null && len !== n) throw new Error(`${rel}: ${len} bytes from the site, size table says ${n}`);
  shaCache[key] = h.digest('hex');
  if (++shaDirty % 25 === 0) fs.writeFileSync(shaFile, JSON.stringify(shaCache));
  return shaCache[key];
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

function evalModule(src, extra) {
  const ctx = vm.createContext(Object.assign({ module: { exports: {} }, console: { log() {}, warn() {} } }, extra));
  vm.runInContext(src, ctx, { timeout: 5000 });
  return ctx.module.exports;
}

function peInfo(b) {
  if (!b || b.length < 0x40 || b.readUInt16LE(0) !== 0x5A4D) return { kind: 'none', imports: [] };
  const pe = b.readUInt32LE(0x3c);
  if (pe + 0x40 <= b.length && b.readUInt16LE(pe) === 0x454E) {
    // the module-reference table: each entry points at a Pascal name
    const count = b.readUInt16LE(pe + 0x1e), mod = pe + b.readUInt16LE(pe + 0x28), names = pe + b.readUInt16LE(pe + 0x2a);
    const imports = [];
    for (let i = 0; i < count; i++) {
      const q = names + b.readUInt16LE(mod + i * 2);
      imports.push(b.toString('latin1', q + 1, q + 1 + b[q]));
    }
    return { kind: 'ne', imports };
  }
  if (pe + 0x100 > b.length || b.readUInt32LE(pe) !== 0x4550) return { kind: 'mz', imports: [] };
  const nsec = b.readUInt16LE(pe + 6), opt = pe + 24, sec = opt + b.readUInt16LE(pe + 20);
  const impRva = b.readUInt32LE(opt + 104);
  const off = rva => {
    for (let i = 0; i < nsec; i++) {
      const o = sec + i * 40, va = b.readUInt32LE(o + 12), sz = Math.max(b.readUInt32LE(o + 8), b.readUInt32LE(o + 16));
      if (rva >= va && rva < va + sz) return rva - va + b.readUInt32LE(o + 20);
    }
    return -1;
  };
  const imports = [];
  for (let d = impRva ? off(impRva) : -1; d >= 0 && d + 20 <= b.length; d += 20) {
    if (!b.readUInt32LE(d) && !b.readUInt32LE(d + 12)) break;
    const n = off(b.readUInt32LE(d + 12));
    if (n >= 0) imports.push(b.toString('latin1', n, b.indexOf(0, n)).toLowerCase());
  }
  return { kind: 'pe', imports };
}

// The web's on-screen controls for a game (its lib/apps.js touchControls,
// drawn by lib/touch-controls.js), under the names app.wine@full's
// _controls.js reads: the direction pad, key buttons (vk lists kept: Blobby's
// Jump is W + Enter; the dpad's renamed directions too), mouse buttons
// (`mouse`: 1 left, 2 right, pressed at the guest's cursor), the variable
// speed mouse stick (`stick`: maxSpeed guest px/s, exp the response curve),
// button sizes (w/h, CSS px; `size` a round button), icons (`icon`, the
// web's name; the title is then only its name) and `chip` (the small utility
// pill), `command` (a menu item as a button: one WM_COMMAND with that id per
// tap, the web's `command:` kind). In-place `zones` keep their rect, a fraction of the picture -- of
// the table (`crop`, the web's mobileCrop) with zonesOnCrop -- with `caption`
// (named under the picture) or `label` (a faint word inside). `swipes`
// steers by swiping the picture. Kept from the layout: each control's screen
// corner (`pos`, bl/br/tl/tr; a picture corner like board-tl becomes that
// screen corner; `lpos` the landscape one) and `row` (0 at the corner,
// stacking inward), and whether the pad is the cross (pulses) or the round
// joystick (held). Not drawn: the view toggle (our picture fit is the
// taskbar's).
function touchControls(tc, crop) {
  if (!tc) return null;
  const vks = v => (Array.isArray(v) ? v : [v]).filter(Number.isFinite).map(k => k | 0);
  const out = {};
  const corner = p => {
    const m = /^(?:board-)?(tl|tr|bl|br)$/.exec(String(p || '').toLowerCase());
    return m ? m[1] : 'bl';
  };
  if (tc.dpad) {
    const d = { ways: tc.dpad.ways === 4 || tc.dpad.style === 'cross' ? 4 : 8 };
    // The web's 'cross' is four arrows that pulse with keyboard auto-repeat
    // (board games step one cell per pulse); its joystick holds the keys.
    if (tc.dpad.style === 'cross' && tc.dpad.hold !== true) d.repeat = true;
    // 'edge': four arrows that hold the cursor on a side of the picture.
    if (tc.dpad.style === 'edge') d.edge = true;
    else if (tc.dpad.style !== 'cross') d.joystick = true;
    if (tc.dpad.sideways) d.sideways = true;
    d.pos = corner(tc.dpad.pos);
    if (tc.dpad.row) d.row = tc.dpad.row | 0;
    const map = tc.dpad.vks || {};
    for (const dir of ['up', 'down', 'left', 'right']) if (map[dir] != null && vks(map[dir]).length) d[dir] = vks(map[dir]);
    out.dpad = d;
  }
  if (tc.mouseJoystick) {
    const j = tc.mouseJoystick;
    out.stick = { pos: corner(j.pos),
      maxSpeed: Number.isFinite(j.maxSpeed) ? Math.max(1, j.maxSpeed) : 900,
      exp: Number.isFinite(j.responseExponent) ? Math.max(1, j.responseExponent) : 3 };
  }
  // The web's _addButton order: a command wins over a mouse button, which
  // wins over keys (touch-controls.js begin()).
  const buttons = (tc.buttons || []).filter(b => b && (Number.isFinite(b.command) ||
    Number.isFinite(b.mouseButton) || vks(b.vk).length || Number.isFinite(b.char))).map(b => {
    const o = { label: b.label || b.title || '?' };
    if (Number.isFinite(b.command)) {
      o.command = b.command | 0;
    } else if (Number.isFinite(b.mouseButton)) {
      // The web's DOM numbering: 0 left, 2 right.
      o.mouse = (b.mouseButton | 0) === 2 ? 2 : 1;
    } else {
      o.vk = vks(b.vk);
      if (Number.isFinite(b.char)) o.char = b.char | 0;
      // A held key, as the web's default; a character or hold:false is one tap.
      if (b.hold === false || o.char != null) o.tap = true;
    }
    o.pos = corner(b.pos);
    // On the picture's own corner (Pinball's nudges on the table), with the
    // web's measured circle `fit` {cx, cy, r} in fractions of it.
    if (/^board-/i.test(String(b.pos || ''))) {
      o.board = true;
      if (b.fit) o.fit = { cx: +b.fit.cx || 0, cy: +b.fit.cy || 0, r: +b.fit.r || 0 };
    }
    if (b.landscapePos) o.lpos = corner(b.landscapePos);
    if (b.row) o.row = b.row | 0;
    if (Number.isFinite(b.width) && b.width > 0) o.w = b.width;
    if (Number.isFinite(b.height) && b.height > 0) o.h = b.height;
    if (Number.isFinite(b.size) && b.size > 0) o.size = b.size;
    if (b.icon) o.icon = String(b.icon);
    if (b.chip) o.chip = true;
    return o;
  });
  if (buttons.length) out.buttons = buttons;
  const zones = (tc.zones || []).filter(z => z && z.rect &&
    (Number.isFinite(z.mouseButton) || vks(z.vk).length)).map(z => {
    const o = { rect: { x: +z.rect.x || 0, y: +z.rect.y || 0, w: +z.rect.w || 0, h: +z.rect.h || 0 } };
    if (Number.isFinite(z.mouseButton)) {
      o.mouse = (z.mouseButton | 0) === 2 ? 2 : 1;
      if (z.label) o.label = String(z.label);
    } else {
      o.vk = vks(z.vk);
    }
    if (z.caption) o.caption = String(z.caption);
    if (Number.isFinite(z.captionX)) o.captionX = z.captionX;
    if (z.title) o.title = String(z.title);
    return o;
  });
  if (zones.length) out.zones = zones;
  if (zones.length && tc.zonesOnCrop && crop)
    out.crop = { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
  if (tc.swipes) out.swipes = true;
  return out.dpad || out.buttons || out.stick || out.zones || out.swipes ? out : null;
}

// The web's pointer settings for a touch screen (lib/apps.js, read by its
// lib/browser-input.js and lib/touch-cursor.js), under the names
// apps/tools/wine@full/_mouse.js reads:
//   mode       mobileTouch: 'trackpad' (a drag moves the cursor, a tap clicks
//              where it is) or 'direct' (a touch is the cursor). Absent:
//              the web's 'auto', trackpad only while a fullscreen game asks
//              for relative motion (relative, or the guest's capture hint).
//   relative   relativeMouse true/false (absent = ask the guest)
//   hideCursor hideHostCursor: the game paints its own pointer
//   aimOnly, aim   touchControls.aimOnly / aimSensitivity: drags only aim,
//              taps never click (the Fire button does), motion times aim
//   tapHoldMs  touchControls.trackpadTapHoldMs: hold a trackpad tap's button
//   edgeInset  touchControls.edgeInset: a direct touch that ends this close
//              (guest px) to the game screen's edge leaves the cursor inside
//   joystick   touchControls.mouseJoystick: a direct touch presses at once
function pointer(a) {
  const tc = a.touchControls || {}, o = {};
  if (a.mobileTouch === 'trackpad' || a.mobileTouch === 'direct') o.mode = a.mobileTouch;
  if (typeof a.relativeMouse === 'boolean') o.relative = a.relativeMouse;
  if (a.hideHostCursor === true) o.hideCursor = true;
  if (tc.aimOnly) o.aimOnly = true;
  if (Number.isFinite(tc.aimSensitivity) && tc.aimSensitivity > 0) o.aim = tc.aimSensitivity;
  if (Number.isFinite(tc.trackpadTapHoldMs) && tc.trackpadTapHoldMs > 0) o.tapHoldMs = tc.trackpadTapHoldMs;
  if (Number.isFinite(tc.edgeInset) && tc.edgeInset > 0) o.edgeInset = tc.edgeInset;
  if (tc.mouseJoystick) o.joystick = true;
  return Object.keys(o).length ? o : null;
}

// ---- --check --------------------------------------------------------------
const WEB_DIR = process.env.WINE_ASSEMBLY_DIR || path.join(ROOT, '../wine-assembly');
const stable = v => JSON.stringify(v === undefined ? null : v);
// What changed between two catalogs, one line per app (added, removed, or
// the fields whose value differs), plus fonts/loadable.
function catalogDiff(a, b) {
  const out = [];
  if (!a) return ['(the committed catalog does not load)'];
  for (const k of ['version', 'base', 'loadable', 'fonts'])
    if (stable(a[k]) !== stable(b[k])) out.push(`${k} changed`);
  const ia = new Map((a.apps || []).map(x => [x.id, x])), ib = new Map(b.apps.map(x => [x.id, x]));
  for (const [id, x] of ib) {
    const y = ia.get(id);
    if (!y) { out.push(`${id}: added`); continue; }
    const keys = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter(k => k !== 'id');
    const diff = keys.filter(k => stable(x[k]) !== stable(y[k]));
    if (diff.length) out.push(`${id}: ${diff.join(', ')}`);
  }
  for (const id of ia.keys()) if (!ib.has(id)) out.push(`${id}: removed`);
  return out;
}
// The web repo's committed file (git HEAD, so its uncommitted work in
// progress is not drift), else the working copy, else null.
function webFile(rel) {
  const cp = require('child_process');
  try {
    return cp.execFileSync('git', ['-C', WEB_DIR, 'show', 'HEAD:' + rel],
      { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) {}
  const f = path.join(WEB_DIR, rel);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
}
// The parts of one web app entry the catalog is made from, without the
// network (file sizes and imports come from the site at generation time).
function declared(a, iconBucket) {
  if (!a) return null;
  const files = [a.exe, ...(a.dlls || []), ...(a.files || []).map(f => (typeof f === 'string' ? f : f && f.url))]
    .filter(Boolean);
  return {
    exe: a.exe || null, exeGuestPath: a.exeGuestPath || null, files, manifest: a.localFileManifest || null,
    controls: touchControls(a.touchControls, a.mobileCrop), mouse: pointer(a),
    persistFiles: a.persistFiles || null, args: a.args || null, cwd: a.workingDirectory || null,
    environment: a.environment || null, startupRegistry: a.startupRegistry || null,
    startupIni: a.startupIni || null, colorDepth: a.desktopColorDepth || null,
    win16Modules: a.win16Modules || null, watApp: !!a.watApp, audioCapture: !!a.audioCapture, icons: iconBucket,
  };
}
const FIELD = { files: 'files', manifest: 'files', exe: 'files', exeGuestPath: 'files', controls: 'controls',
  mouse: 'mouse', persistFiles: 'persistFiles', icons: 'icons' };
function bucket(manifest, id) {
  for (const k of Object.keys(manifest || {})) if (Array.isArray(manifest[k]) && manifest[k].includes(id)) return k;
  return null;
}
// The web repo against the pinned site: apps added/removed from the desktop
// and, per app, which catalog fields its entry would change.
function webDrift(site, siteIcons) {
  if (!fs.existsSync(path.join(WEB_DIR, 'lib/apps.js'))) return null;
  const src = webFile('lib/apps.js');
  if (!src) return null;
  let web, webIcons = null;
  try {
    const sizes = evalModule(webFile('lib/app-file-sizes.generated.js') || '');
    web = evalModule(src, { require: n => (/app-file-sizes/.test(n) ? sizes : null), process: { env: {} } });
    const m = webFile('lib/app-icon-manifest.json');
    if (m) webIcons = JSON.parse(m);
  } catch (e) { return Object.assign([`lib/apps.js does not evaluate: ${e.message}`], { where: WEB_DIR }); }
  const out = [];
  const ids = l => new Map((l || []).map(r => [r[0], r]));
  const sd = ids(site.DESKTOP_APPS), wd = ids(web.DESKTOP_APPS);
  for (const [id, r] of wd) {
    const q = sd.get(id);
    if (!q) { out.push(`${id}: added to the desktop`); continue; }
    const why = [];
    if (r[1] !== q[1] || r[2] !== q[2]) why.push('label');
    const x = declared(web.APPS[id], bucket(webIcons, id)), y = declared(site.APPS[id], bucket(siteIcons, id));
    for (const k of Object.keys(x || y || {})) {
      if (stable(x && x[k]) === stable(y && y[k])) continue;
      const f = FIELD[k] || k;
      if (!why.includes(f)) why.push(f);
    }
    if (why.length) out.push(`${id}: ${why.join(', ')}`);
  }
  for (const id of sd.keys()) if (!wd.has(id)) out.push(`${id}: removed from the desktop`);
  let rev = '';
  try {
    rev = ' @' + require('child_process').execFileSync('git', ['-C', WEB_DIR, 'rev-parse', '--short', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (e) {}
  out.where = path.relative(ROOT, WEB_DIR) + rev;
  return out;
}

const base = p => p.split(/[\\/]/).pop();
const guestPath = p => p.replace(/\//g, '\\').toUpperCase();

async function main() {
  fs.mkdirSync(CACHE, { recursive: true });
  const sizes = evalModule(await get('lib/app-file-sizes.generated.js'));
  SIZES = sizes;
  const reg = evalModule(await get('lib/dll-registry.js'), { globalThis: {} });
  const { APPS, DESKTOP_APPS } = evalModule(await get('lib/apps.js'),
    { require: n => (/app-file-sizes/.test(n) ? sizes : null), process: { env: {} } });
  // The web's desktop icon buckets (lib/resources-icon.js loadAppIcon):
  // `icons` have a pre-extracted PNG, `runtime` ones are taken from the
  // executable at run time (iconFrom: 'exe', lib/_wine_icons.js), `noIcon`
  // have none and keep the emoji in its grey box.
  const iconManifest = JSON.parse(await get('lib/app-icon-manifest.json'));

  const loadable = [...reg.LOADABLE_DLLS].sort();
  const apps = [];
  for (const [id, label, emoji] of DESKTOP_APPS) {
    const a = APPS[id] || {};
    const entry = { id, label, emoji };
    const icon = `icons/apps/${id}.png`;
    if (await head(icon)) { entry.icon = icon; entry.ih = await sha(icon); }
    else if ((iconManifest.runtime || []).includes(id)) entry.iconFrom = 'exe';
    const why = [];
    if (a.watApp) why.push('a WAT screen-saver module, not a Windows program');
    if (!a.exe && !a.watApp) why.push('no program in the web registry');
    if (why.length || !a.exe) { entry.why = why.join('; '); apps.push(entry); continue; }

    // file list: [repo path, guest path]
    const list = [];
    const add = (url, vfs) => {
      if (!url) return;
      const g = guestPath(vfs || 'C:\\' + base(url));
      if (!list.some(f => f[1] === g)) list.push([url, g]);
    };
    const exeGuest = guestPath(a.exeGuestPath || 'C:\\' + base(a.exe));
    add(a.exe, exeGuest);
    const exeDir = path.posix.dirname(a.exe);
    for (const d of a.dlls || []) add(d.includes('/') ? d : (reg.dllPath(d) || `${exeDir}/${d}`));
    for (const f of a.files || []) {
      if (typeof f === 'string') add(f);
      // vfsPaths: one file the program opens under several names (Heroes III's LODs)
      else if (f && f.url) for (const p of f.vfsPaths || [f.vfsPath]) add(f.url, p);
    }
    let seedReg = null;
    if (a.localFileManifest) {
      try {
        const m = JSON.parse(await get(await served(a.localFileManifest)));
        const dir = path.posix.dirname(a.localFileManifest);
        for (const f of m.files || []) add(`${dir}/${f.url}`, f.vfsPath);
        // The manifest's registry block is what the program's installer would
        // have written (SimCity 2000: "not properly registered" without it).
        // Stored as "reg:<path>" -> JSON text; lib/_wine_registry.js wants
        // <path> -> {values}.
        if (m.registry) {
          seedReg = {};
          for (const k of Object.keys(m.registry)) seedReg[k.replace(/^reg:/, '')] = JSON.parse(m.registry[k]);
        }
      } catch (e) { why.push('its file manifest is not published'); }
    }
    // the exe and DLLs: kind and imports, then registry DLLs they pull in
    const seen = new Set(list.map(f => base(f[0]).toLowerCase()));
    const queue = list.filter(f => /\.(exe|dll)$/i.test(f[0]));
    let exeKind = 'pe';
    const neNames = [];
    while (queue.length) {
      const [url] = queue.shift();
      let info;
      try { info = peInfo(await get(await served(url), { binary: true })); } catch (e) { info = null; }
      if (!info) continue;
      if (url === a.exe) exeKind = info.kind;
      if (info.kind === 'ne') { neNames.push(...info.imports); continue; }
      for (const imp of info.imports) {
        const p = reg.dllPath(imp);
        if (!p || seen.has(imp)) continue;
        seen.add(imp);
        add(p);
        queue.push([p]);
      }
    }
    // A 16-bit (NE) task: the app's own modules sit beside the exe, named by
    // its module-reference table or, for the ones it only LoadLibrary's, by
    // the registry's win16Modules (lib/_wine.js loadWin16Dlls stages both).
    // The web fetches NAME.DLL/.VBX/.EXE from the exe's directory by name
    // (host.js _loadWin16Dlls); list whichever of those the site publishes.
    if (exeKind === 'ne') {
      entry.win16 = true;
      if (a.win16Modules && a.win16Modules.length) entry.win16Modules = a.win16Modules.slice();
      const system = new Set(['KERNEL', 'USER', 'GDI', 'KEYBOARD', 'SOUND', 'SHELL', 'MMSYSTEM', 'COMMDLG',
        'DDEML', 'WIN87EM', 'VER', 'TOOLHELP', 'AVIFILE', 'MSVIDEO', 'DISPLAY', 'LZEXPAND']);
      const wanted = [...new Set([...neNames, ...(a.win16Modules || []), 'CARDS'].map(n => n.toUpperCase()))]
        .filter(n => !system.has(n));
      for (const n of wanted) {
        if (list.some(f => base(f[1]).replace(/\.[^.]*$/, '') === n)) continue;
        for (const ext of ['.DLL', '.dll', '.VBX', '.vbx', '.EXE']) {
          const u = `${exeDir}/${n}${ext}`, lower = `${exeDir}/${n.toLowerCase()}${ext}`;
          if (await head(u)) { add(u); break; }
          if (await head(lower)) { add(lower); break; }
        }
      }
    }
    // publish check + sizes
    const files = await pool(list, 8, async ([url, g]) => {
      const u = await served(url), pub = await published(u);
      return pub ? { u, p: g, n: pub.size, k: pub.parts || undefined, h: await sha(u, pub.parts, pub.size) }
        : { u: url, p: g, missing: true };
    });
    // Shortcuts, docs and DOS batch files in an installed tree (Hexen II's
    // "H2 Ded DM.bat", Quake 3's extras/*.url) are never opened by the
    // program; the site leaving them out does not stop it from running.
    const missing = files.filter(f => f.missing && !/\.(url|html?|docx?|txt|bat)$/i.test(f.u)).map(f => f.u);
    if (missing.length) why.push(`${missing.length} file(s) not published (${base(missing[0])}${missing.length > 1 ? ', ...' : ''})`);
    entry.exe = exeGuest;
    entry.files = files.filter(f => !f.missing);
    entry.bytes = entry.files.reduce((s, f) => s + f.n, 0);
    if (a.args) entry.args = a.args;
    if (seedReg) entry.registry = seedReg;
    // An indexed 8-bit desktop (SimCity 2000 cycles its palette and warns
    // about "not running in 256 colors" otherwise): host.js set_desktop_color_depth.
    if (a.desktopColorDepth === 8) entry.colorDepth = 8;
    // Process environment set after the exe loads (NFS II SE picks its Glide
    // renderer from THRASH_DRIVER) and registry values written at every start
    // (NFS III's Thrash Driver), as lib/browser-shell.js does.
    if (a.environment) entry.environment = a.environment;
    if (a.startupRegistry) entry.startupRegistry = a.startupRegistry;
    const controls = touchControls(a.touchControls, a.mobileCrop);
    if (controls) entry.controls = controls;
    const mouse = pointer(a);
    if (mouse) entry.mouse = mouse;
    if (a.workingDirectory) entry.cwd = a.workingDirectory;
    // The guest paths whose writes outlive the session (Diablo's spawn_*.sv):
    // lib/vfs-persistence.js keeps them in localStorage, the app under
    // wine/apps/<id>/saved/.
    if (Array.isArray(a.persistFiles) && a.persistFiles.length) entry.persistFiles = a.persistFiles;
    if (a.startupRegistry || a.startupIni) entry.setup = true;
    if (a.audioCapture) entry.partly = 'records nothing: no microphone path';
    if (NOTES[id]) {
      if (NOTES[id].why) why.push(NOTES[id].why);
      if (NOTES[id].partly) entry.partly = NOTES[id].partly;
    }
    if (why.length) entry.why = why.join('; ');
    apps.push(entry);
  }
  fs.writeFileSync(headFile, JSON.stringify(headCache));

  // Win98's bitmap .FON strikes, and the open TrueType faces the web mounts
  // under Win98's file names (fonts/substitutions.json: ARIAL.TTF is
  // Liberation Sans). Fetched once into wine/fonts/, shared by every program.
  // The site publishes only the CP1252 subsets (fonts/subset/<file>, the
  // browser's mounts: wine-assembly lib/font-substitutions.js subsetPath);
  // fonts/liberation/ is 404 there, and asking for it dropped every face,
  // so Diablo's dialogs measured another font and came out 576x507, not
  // 640x480 (its fire logo then blits at the wrong pitch).
  const fonts = [];
  const want = [];
  for (const f of ['System', 'Courier', 'Fixedsys', 'MSSansSerif', 'SmallFonts', 'Tahoma', 'TahomaBold', 'Terminal'])
    want.push(['fonts/' + f + '.fon', f.toUpperCase() + '.FON']);
  const subs = JSON.parse(await get('fonts/substitutions.json'));
  for (const face of subs.faces || []) for (const [style, src] of Object.entries(face.styles || {})) {
    const dst = (face.win98Files || {})[style];
    if (dst && src) want.push(['fonts/subset/' + src.slice(src.lastIndexOf('/') + 1), dst.toUpperCase()]);
  }
  for (const [u, name] of want) {
    const pub = await published(u);
    if (pub && !fonts.some(f => f.p === name)) fonts.push({ u, p: name, n: pub.size, h: await sha(u, pub.parts, pub.size) });
  }
  fs.writeFileSync(headFile, JSON.stringify(headCache));
  fs.writeFileSync(shaFile, JSON.stringify(shaCache));

  const body = { version: +VERSION, base: BASE, loadable, fonts, apps };
  const json = JSON.stringify(body, null, 1).replace(/\n {2,}/g, ' ').replace(/\n \}/g, ' }');
  const out = `// GENERATED by tools/wine/gen-catalog.js from berrry.app wine-assembly site
// v${VERSION} (lib/apps.js DESKTOP_APPS). Do not edit; rerun the generator.
// The programs app.wine@full shows, what each one is made of (u: site path,
// p: guest path, n: bytes, k: parts the site split it into, h: sha256 of the
// whole file, checked before it is kept; ih: the icon's), and why one
// cannot run here (why) or runs only in part (partly).
// sha256 of the content: ${crypto.createHash('sha256').update(json).digest('hex').slice(0, 16)}
module.exports = ${json};
`;
  if (CHECK) {
    const old = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    let stale = false;
    if (old !== out) {
      stale = true;
      console.log(`catalog STALE vs pinned site v${VERSION}: rerun node tools/wine/gen-catalog.js`);
      let before = null;
      try { before = evalModule(old); } catch (e) {}
      for (const line of catalogDiff(before, body)) console.log('  ' + line);
    } else console.log(`catalog in sync with pinned site v${VERSION}`);
    const web = webDrift({ APPS, DESKTOP_APPS }, iconManifest);
    if (web === null) console.log(`web repo not found (${WEB_DIR}): skipped the web check`);
    else if (!web.length) console.log(`web repo ${web.where} matches pinned site v${VERSION}`);
    else {
      stale = true;
      console.log(`web repo ${web.where} differs from pinned site v${VERSION} ` +
        '(deploy it, move tools/wine/wine-assembly.lock to that version, rerun the generator):');
      for (const line of web) console.log('  ' + line);
    }
    process.exit(stale ? 1 : 0);
  }
  fs.writeFileSync(OUT, out);
  const runnable = apps.filter(x => !x.why).length;
  console.log(`v${VERSION}: ${apps.length} apps, ${runnable} without a known blocker, ` +
    `${fonts.length} fonts -> ${path.relative(ROOT, OUT)} (${out.length} bytes)`);
  for (const x of apps) console.log(`  ${x.id.padEnd(20)} ${x.bytes ? (x.bytes / 1e6).toFixed(1).padStart(7) + ' MB' : '          '} ${x.why || x.partly || ''}`);
}
main().catch(e => {
  // --check is a warning in test runs: a site it cannot reach is said, not failed.
  if (CHECK) { console.log(`catalog check skipped: could not regenerate (${e.message})`); process.exit(0); }
  console.error(e); process.exit(1);
});
