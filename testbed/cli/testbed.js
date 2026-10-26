#!/usr/bin/env node
// Berrry OS CLI Testbed — renders widgets to PNG using node-canvas
// Fonts match the Android app (DroidSansMono for both regular and mono)

import { createCanvas, registerFont } from 'canvas';
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'fs';
import { resolve, dirname, join, basename } from 'path';
import { fileURLToPath } from 'url';
import Module from 'module';
import fixtures from './fixtures.js';

// ── HTTP cache for multi-pass rendering ──
const httpCache = new Map();

async function fetchAndCache(url, opts) {
  const key = url;
  if (httpCache.has(key)) return httpCache.get(key);
  try {
    const fetchOpts = {};
    if (opts && opts.method) fetchOpts.method = opts.method;
    if (opts && opts.body) fetchOpts.body = opts.body;
    if (opts && opts.headers) fetchOpts.headers = opts.headers;
    const res = await fetch(url, fetchOpts);
    const body = await res.text();
    let json = null;
    try { json = JSON.parse(body); } catch(e) {}
    const result = { status: res.status, body, json, error: null };
    httpCache.set(key, result);
    return result;
  } catch(e) {
    const result = { status: 0, body: null, json: null, error: e.message };
    httpCache.set(key, result);
    return result;
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../..');
const PLATFORM_DIR = resolve(ROOT, 'vibe/android/eink/minimal_phone');
const APPS_DIR = resolve(ROOT, 'vibe/apps'); // legacy fallback
const FONTS_DIR = resolve(__dirname, '../fonts');
const OUT_DIR = resolve(__dirname, 'output');

// ── Widget resolver: scan tree, build spec→path map ──
import { statSync } from 'fs';

const NAME_FIXUPS = {
  notes_editor: 'notes.editor', multi_counter: 'multi-counter',
  home_launcher: 'home.launcher', todos_checklist: 'todos.checklist',
  timer_pomodoro: 'timer.pomodoro', egl_service: 'egl-service',
  gl_iframe: 'gl-iframe'
};

function dirToSpec(relPath) {
  const parts = relPath.split('/');
  if (parts.length < 2) return relPath;
  const entity = parts[0];
  const leaf = parts[parts.length - 1];
  const atIdx = leaf.indexOf('@');
  let name = atIdx >= 0 ? leaf.slice(0, atIdx) : leaf;
  name = NAME_FIXUPS[name] || name;
  let suffix = atIdx >= 0 ? leaf.slice(atIdx) : '';
  if (suffix.includes('__')) {
    suffix = suffix.replace('__', '(') + ')';
  } else if (suffix) {
    suffix += '()';
  }
  if (entity === 'apps') return `app.${name}${suffix}`;
  if (entity === 'widgets' || entity === 'controls') {
    const cats = parts.slice(1, -1).join('.');
    return `${cats}.${name}${suffix}`;
  }
  if (entity === 'dev') {
    if (name === 'egl-service' || name === 'gl-iframe') return `test.${name}${suffix}`;
    if (name === 'fonttest') return `tool.${name}${suffix}`;
    return `app.${name}${suffix}`;
  }
  return leaf;
}

const widgetMap = new Map(); // spec → { index, icon }

function scanDir(base, rel) {
  const full = rel ? join(base, rel) : base;
  let entries;
  try { entries = readdirSync(full); } catch { return; }
  for (const e of entries) {
    if (e.startsWith('.') || e === 'CLAUDE.md' || e === 'spec.md') continue;
    const childRel = rel ? `${rel}/${e}` : e;
    const childFull = join(base, childRel);
    try {
      if (statSync(childFull).isDirectory()) {
        scanDir(base, childRel);
      } else if (e === 'index.js' || e === 'icon.js') {
        const parentRel = childRel.split('/').slice(0, -1).join('/');
        const spec = dirToSpec(parentRel);
        if (!widgetMap.has(spec)) widgetMap.set(spec, {});
        const entry = widgetMap.get(spec);
        if (e === 'index.js') entry.index = childFull;
        else entry.icon = childFull;
      } else if (e.startsWith('_') && e.endsWith('.js')) {
        const spec = e.replace('.js', '');
        widgetMap.set(spec, { index: childFull });
      }
    } catch {}
  }
}

if (existsSync(PLATFORM_DIR)) scanDir(PLATFORM_DIR, '');

function resolveWidget(spec) {
  const entry = widgetMap.get(spec);
  return entry ? entry.index : null;
}

function resolveIcon(spec) {
  const entry = widgetMap.get(spec);
  return entry ? entry.icon : null;
}

function allWidgetSpecs() {
  return [...widgetMap.keys()].filter(s => !s.startsWith('_'));
}

function argValue(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

const W = parseInt(argValue('--w', process.env.TESTBED_W || '600'), 10);
const H = parseInt(argValue('--h', process.env.TESTBED_H || '800'), 10);
// Panel density. The engine (apply_stdlib_scale, engine/modules.c) rewrites PAD/GAP/RULE/
// FONT in place by dpi/160, so a testbed that skips it renders a layout no
// device actually shows -- which is how the e-ink overlap bugs got missed.
// Real panels: Minimal Phone 600x800 @210, Pacman 1084x2412 @420.
const DPI = parseInt(argValue('--dpi', process.env.TESTBED_DPI || '0'), 10);
const UI_SCALE = DPI > 0 ? DPI / 160 : (W >= 1000 ? 2.62 : (W > 800 ? W / 600 : 1));

const androidStub = {
  radioPlay(env, state, url, cb) { state.playing = true; state.buffering = false; if (cb) cb(null); },
  radioStop(env, state) { state.playing = false; state.buffering = false; },
  radioAdopt() { return false; },
  radioSetVolume() {},
  radioIsPlaying(env, state, cb) { if (cb) cb(!!(state && state.playing)); },
  hasCalendarPermission(env, activity, cb) { if (cb) cb(true); },
  requestCalendarPermission(env, activity, cb) { if (cb) cb(true); },
  deviceTimezone(env, cb) { if (cb) cb('America/Los_Angeles'); }
};

const calendarProviderStub = {
  listCalendars() {
    return Promise.resolve([{ id: 1, name: 'Test Calendar', writable: true, visible: true, tz: 'America/Los_Angeles' }]);
  },
  listEvents() {
    return Promise.resolve([
      { id: 101, calId: 1, title: 'Team standup', start: new Date(2026, 5, 17, 9, 30).getTime(), end: new Date(2026, 5, 17, 10, 0).getTime(), allDay: false },
      { id: 102, calId: 1, title: 'Design review', start: new Date(2026, 5, 17, 14, 0).getTime(), end: new Date(2026, 5, 17, 15, 0).getTime(), allDay: false },
      { id: 103, calId: 1, title: 'Ship layout fixes', start: new Date(2026, 5, 18).getTime(), end: new Date(2026, 5, 19).getTime(), allDay: true }
    ]);
  },
  addEvent() { return Promise.resolve(1); },
  removeEvent() { return Promise.resolve(1); },
  observeEvents() { return -1; },
  unobserve() {}
};

// Anything the stub doesn't name explicitly answers "no permission / not here"
// rather than throwing, so one missing shim can't abort a whole render.
const androidProxy = new Proxy(androidStub, {
  get(target, prop) {
    if (prop in target) return target[prop];
    if (typeof prop !== 'string') return undefined;
    return function() {
      const cb = arguments[arguments.length - 1];
      if (typeof cb === 'function') { cb(false); return; }
      return false;
    };
  }
});

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === './_android.js' || request === '_android') return androidProxy;
  if (request === './calendar') return calendarProviderStub;
  if (request === './_content.js') return {
    query: () => Promise.resolve([]), insert: () => Promise.resolve(null),
    remove: () => Promise.resolve(0), update: () => Promise.resolve(0),
    observe: () => -1, unobserve: () => {}
  };
  // On device, a bare `require('./sms')` from a widget resolves against
  // data/providers/. Without this only the one hand-stubbed provider loaded and
  // every app built on a provider died with "Cannot find module".
  const bare = /^\.\/([a-z0-9_]+)$/.exec(request);
  if (bare) {
    const provider = join(PLATFORM_DIR, 'data', 'providers', bare[1], 'index.js');
    if (existsSync(provider)) return originalLoad.call(this, provider, parent, isMain);
  }
  // Shared modules: on device `require('_agents')` and `require('./_foo.js')`
  // resolve against lib/ and the widget's own directory respectively.
  const libName = /^\.?\/?(_[a-z0-9_]+)(\.js)?$/.exec(request);
  if (libName) {
    const lib = join(PLATFORM_DIR, 'lib', libName[1] + '.js');
    if (existsSync(lib)) return originalLoad.call(this, lib, parent, isMain);
    if (parent && parent.filename) {
      const sibling = join(dirname(parent.filename), libName[1] + '.js');
      if (existsSync(sibling)) return originalLoad.call(this, sibling, parent, isMain);
    }
    // The tree scan registers every `_name.js` as its own spec, which is how a
    // widget in one directory reaches a shared file in another (inlinetest ->
    // terminal's _inline_widgets.js).
    const scanned = widgetMap.get(libName[1]);
    if (scanned && scanned.index) return originalLoad.call(this, scanned.index, parent, isMain);
  }
  return originalLoad.apply(this, arguments);
};

// ── Register fonts (matching Android device) ──
const defaultFont = join(FONTS_DIR, 'default.ttf');       // DroidSansMono
const monoFont = join(FONTS_DIR, 'DroidSansMono.ttf');    // same file, but explicit

if (existsSync(defaultFont)) {
  registerFont(defaultFont, { family: 'VibeDefault' });
} else if (existsSync(monoFont)) {
  registerFont(monoFont, { family: 'VibeDefault' });
} else {
  console.error('No font found in testbed/fonts/. Run: adb pull /sdcard/vibe/fonts/default.ttf testbed/fonts/');
  process.exit(1);
}

// Register mono separately (CutiveMono fallback)
const cutiveMono = join(FONTS_DIR, 'CutiveMono.ttf');
if (existsSync(cutiveMono)) {
  registerFont(cutiveMono, { family: 'VibeMono' });
} else {
  // fallback: mono = default
  registerFont(existsSync(defaultFont) ? defaultFont : monoFont, { family: 'VibeMono' });
}

if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });

// ── Canvas + drawing context ──
function makeCtx(canvas) {
  const c = canvas.getContext('2d');
  let currentColor = '#000000';
  let currentAlpha = 1.0;
  let fontSize = 18;
  let fontFamily = 'VibeDefault';
  let lineWidth = 1;
  let clipStack = [];

  function applyFont() {
    c.font = `${fontSize}px "${fontFamily}"`;
  }

  return {
    _c: c,
    clear(color) {
      c.save();
      c.globalAlpha = 1.0;
      c.fillStyle = color;
      c.fillRect(0, 0, W, H);
      c.restore();
    },
    setColor(color) {
      currentColor = color;
      c.fillStyle = color;
      c.strokeStyle = color;
    },
    setAlpha(a) {
      currentAlpha = a;
      c.globalAlpha = a;
    },
    setLineWidth(w) {
      lineWidth = Math.max(1, w || 1);
      c.lineWidth = lineWidth;
    },
    fillRect(x, y, w, h) {
      c.globalAlpha = currentAlpha;
      c.fillStyle = currentColor;
      c.fillRect(x, y, w, h);
    },
    strokeRect(x, y, w, h) {
      c.globalAlpha = currentAlpha;
      c.strokeStyle = currentColor;
      c.lineWidth = lineWidth;
      c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    },
    fillRoundRect(x, y, w, h, r) {
      c.globalAlpha = currentAlpha;
      c.fillStyle = currentColor;
      c.beginPath();
      c.roundRect(x, y, w, h, r);
      c.fill();
    },
    fillCircle(cx_, cy_, r) {
      c.globalAlpha = currentAlpha;
      c.fillStyle = currentColor;
      c.beginPath(); c.arc(cx_, cy_, r, 0, Math.PI * 2); c.fill();
    },
    drawCircle(cx_, cy_, r) {
      c.globalAlpha = currentAlpha;
      c.strokeStyle = currentColor;
      c.lineWidth = lineWidth;
      c.beginPath(); c.arc(cx_, cy_, r, 0, Math.PI * 2); c.stroke();
    },
    drawLine(x1, y1, x2, y2) {
      c.globalAlpha = currentAlpha;
      c.strokeStyle = currentColor;
      c.lineWidth = lineWidth;
      c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
    },
    fillPolygon(points) {
      if (!points || points.length < 6) return;
      c.globalAlpha = currentAlpha;
      c.fillStyle = currentColor;
      c.beginPath();
      c.moveTo(points[0], points[1]);
      for (let i = 2; i < points.length; i += 2) c.lineTo(points[i], points[i + 1]);
      c.closePath();
      c.fill();
    },
    setFont(size, name) {
      fontSize = size;
      fontFamily = (name && name[0] === 'm') ? 'VibeMono' : 'VibeDefault';
      applyFont();
    },
    fillText(text, x, y) {
      c.globalAlpha = currentAlpha;
      c.fillStyle = currentColor;
      c.textBaseline = 'top';
      applyFont();
      c.fillText(text, x, y);
    },
    measureText(text) {
      applyFont();
      const m = c.measureText(text);
      return { width: Math.ceil(m.width), height: Math.ceil(fontSize * 1.2) };
    },
    clip(x, y, w, h) {
      c.save();
      c.beginPath(); c.rect(x, y, w, h); c.clip();
      clipStack.push(true);
    },
    unclip() {
      if (clipStack.length > 0) { c.restore(); clipStack.pop(); }
    }
  };
}

// ── Translated ctx (offset for child widgets) ──
function translatedCtx(base, dx, dy) {
  return {
    _c: base._c,
    clear: base.clear,
    setColor: base.setColor, setAlpha: base.setAlpha, setLineWidth: base.setLineWidth, setFont: base.setFont,
    measureText: base.measureText,
    fillRect(x,y,w,h) { base.fillRect(x+dx,y+dy,w,h); },
    strokeRect(x,y,w,h) { base.strokeRect(x+dx,y+dy,w,h); },
    fillRoundRect(x,y,w,h,r) { base.fillRoundRect(x+dx,y+dy,w,h,r); },
    fillCircle(cx,cy,r) { base.fillCircle(cx+dx,cy+dy,r); },
    drawCircle(cx,cy,r) { base.drawCircle(cx+dx,cy+dy,r); },
    drawLine(x1,y1,x2,y2) { base.drawLine(x1+dx,y1+dy,x2+dx,y2+dy); },
    fillPolygon(points) {
      const moved = [];
      for (let i = 0; i < points.length; i += 2) moved.push(points[i] + dx, points[i + 1] + dy);
      base.fillPolygon(moved);
    },
    fillText(t,x,y) { base.fillText(t,x+dx,y+dy); },
    clip(x,y,w,h) { base.clip(x+dx,y+dy,w,h); },
    unclip: base.unclip
  };
}

// ── Icon cache ──
const iconCache = {};

async function loadIcons() {
  for (const [spec, entry] of widgetMap) {
    if (!entry.icon) continue;
    try {
      const mod = await import(entry.icon);
      iconCache[spec] = mod.default;
    } catch(e) { /* skip broken icons */ }
  }
}

// A device-only surface (the WebView overlay, the declarative layer stage).
// Named members answer honestly; everything else is a no-op returning false, so
// a widget that probes an API this harness doesn't model still renders.
// A stand-in for the C layer engine. It is not an animator: `to()` jumps a node
// straight to its target, which is exactly the settled frame a static preview
// wants. Everything a widget can declare -- cards, grids, painted textures --
// is recorded and composited after render(), so layer-driven apps (present_lab,
// anything using env.ui) are previewable off-device instead of rendering as a
// bare immediate-mode stage.
function makeLayerStage() {
  const nodes = new Map();
  const textures = new Map();
  let nextTexture = 1;

  function merge(key, spec) {
    const prior = nodes.get(key) || { z: 0, opacity: 1, scale: 1, rotation: 0 };
    const next = Object.assign({}, prior);
    for (const k in spec) if (spec[k] !== undefined) next[k] = spec[k];
    next.order = prior.order !== undefined ? prior.order : nodes.size;
    nodes.set(key, next);
    return next;
  }

  const api = {
    card(key, spec) { merge(String(key), spec || {}); return true; },
    to(key, spec) {
      const n = nodes.get(String(key));
      if (!n) return false;
      // duration/ease describe time, which a still frame does not have.
      const { duration, ease, ...fields } = spec || {};
      merge(String(key), fields);
      return true;
    },
    present(key) { const n = nodes.get(String(key)); return n ? Object.assign({}, n) : null; },
    model(key) { return api.present(key); },
    grid(prefix, count, opts) {
      const o = opts || {}, columns = Math.max(1, o.columns || 1);
      for (let i = 0; i < count; i++) {
        const col = i % columns, row = Math.floor(i / columns);
        merge(prefix + i, Object.assign({}, o, {
          cx: (o.x || 0) + (col + 0.5) * (o.cellW || o.w || 1),
          cy: (o.y || 0) + (row + 0.5) * (o.cellH || o.h || 1),
          hit: o.hitPrefix ? o.hitPrefix + i : '',
          z: (o.z || 0) + i
        }));
      }
      return count;
    },
    keep(prefix) {
      let n = 0;
      for (const key of nodes.keys()) if (key.indexOf(prefix) === 0) n++;
      return n;
    },
    discard(prefix) {
      let n = 0;
      for (const key of [...nodes.keys()]) if (key.indexOf(prefix) === 0) { nodes.delete(key); n++; }
      return n;
    },
    configure() { return true; },
    paint(w, h, draw, prior) {
      const tw = Math.max(1, Math.round(w)), th = Math.max(1, Math.round(h));
      const tex = createCanvas(tw, th);
      const tctx = makeCtx(tex);
      try { draw(tctx); } catch (e) { console.log('  [layers.paint]', e.message); }
      const id = prior && textures.has(prior) ? prior : nextTexture++;
      textures.set(id, tex);
      return id;
    },
    texture() { return 0; },
    useTexture(key, id) {
      const n = nodes.get(String(key));
      if (!n || !textures.has(id)) return false;
      n.texture = id;
      return true;
    },
    stats() { return { count: nodes.size, capacity: 0, gpu: 0, fps: 0 }; },
    settling() { return false; },
    whenIdle() {},
    hitTest() { return null; }
  };

  // Composite in declared z order onto the frame the widget just drew.
  api._composite = function(canvas) {
    const c = canvas.getContext('2d');
    const list = [...nodes.values()].filter(n => n.w > 0 && n.h > 0);
    list.sort((a, b) => (a.z || 0) - (b.z || 0) || a.order - b.order);
    for (const n of list) {
      c.save();
      c.globalAlpha = n.opacity == null ? 1 : n.opacity;
      c.translate(n.cx || 0, n.cy || 0);
      if (n.rotation) c.rotate((n.rotation * Math.PI) / 180);
      const s = n.scale == null ? 1 : n.scale;
      if (s !== 1) c.scale(s, s);
      const x = -n.w / 2, y = -n.h / 2;
      const tex = n.texture && textures.get(n.texture);
      if (tex) {
        c.drawImage(tex, x, y, n.w, n.h);
      } else {
        const r = Math.min(n.radius || 0, n.w / 2, n.h / 2);
        c.beginPath(); c.roundRect(x, y, n.w, n.h, r);
        c.fillStyle = n.border || n.fill || '#FFFFFF'; c.fill();
        c.beginPath();
        c.roundRect(x + 3, y + 3, Math.max(0, n.w - 6), Math.max(0, n.h - 6), Math.max(0, r - 3));
        c.fillStyle = n.fill || '#FFFFFF'; c.fill();
        if (n.label) {
          c.fillStyle = n.labelColor || '#111111';
          c.textBaseline = 'top';
          c.font = `${n.fontSize || 24}px "VibeDefault"`;
          const m = c.measureText(n.label);
          c.fillText(n.label, -m.width / 2, -(n.fontSize || 24) * 0.6);
        }
      }
      c.restore();
    }
    return list.length;
  };

  // `buffer` and `gl` are shared-memory surfaces this harness does not model.
  // They must read as absent rather than as a no-op: the stdlib checks for the
  // member and takes its own fallback path, but a function returning false
  // would be called and then dereferenced.
  return new Proxy(api, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop !== 'string') return undefined;
      if (prop === 'buffer' || prop === 'gl') return undefined;
      return function() { return false; };
    }
  });
}

function headlessStub(named) {
  return new Proxy(named, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop !== 'string') return undefined;
      return function() { return false; };
    }
  });
}

// ── Child composition (env.render) ──
// env.render is synchronous on device, so children are pulled in with a CJS
// require rather than import(). Each (spec, params) pair keeps its own state
// and is init'd once, the way the bridge keys widget instances.
const cjsRequire = Module.createRequire(import.meta.url);
const childCache = new Map();
const childState = new Map();

function loadChildWidget(spec) {
  if (childCache.has(spec)) return childCache.get(spec);
  let widget = null;
  try {
    const file = resolveWidget(spec);
    if (file && existsSync(file)) {
      const mod = cjsRequire(file);
      widget = mod && mod.default ? mod.default : mod;
    }
  } catch (e) {
    console.error(`  [child] ${spec}: ${e.message}`);
  }
  childCache.set(spec, widget);
  return widget;
}

// ── env.fs shim ──
// Same path contract as the device: a relative path resolves under vibe/data,
// an absolute one is used as-is. Reads are real (so data-driven widgets render
// against the repo's actual JSON); writes are refused so a render can never
// mutate the tree it is testing.
const DATA_DIR = resolve(ROOT, 'vibe/data');
function fsPath(p) {
  return String(p || '').charAt(0) === '/' ? String(p) : join(DATA_DIR, String(p || ''));
}
function fsStat(p) {
  try {
    const st = statSync(fsPath(p));
    return { size: st.size, mtime: Math.round(st.mtimeMs), isDir: st.isDirectory() };
  } catch (e) { return null; }
}
const fsShim = {
  read(f) { try { return readFileSync(fsPath(f), 'utf-8'); } catch (e) { return null; } },
  readAbs(f) { try { return readFileSync(String(f), 'utf-8'); } catch (e) { return null; } },
  write(f, d) { return true; },
  unlink(f) { return true; },
  stat: fsStat,
  readDir(p) {
    try { return readdirSync(fsPath(p)).filter(n => n !== '.' && n !== '..'); }
    catch (e) { return null; }
  },
  readDirStat(p) {
    const names = fsShim.readDir(p);
    if (!names) return null;
    return names.map(n => {
      const st = fsStat(join(fsPath(p), n)) || { size: 0, mtime: 0, isDir: false };
      return { name: n, size: st.size, mtime: st.mtime, isDir: st.isDir };
    });
  },
  readHead(p, max) {
    const s = fsShim.read(p);
    return s == null ? null : s.slice(0, max || s.length);
  },
  readTail(p, max) {
    const s = fsShim.read(p);
    return s == null ? null : s.slice(Math.max(0, s.length - (max || s.length)));
  }
};

// ── ENV shim ──
function makeEnv(ctx, canvas, widgetState, params) {
  let hitZones = [];
  const sharedCache = makeEnv._sharedCache || (makeEnv._sharedCache = {});

  const env = {
    x: 0, y: 0, w: W, h: H,
    screen: { w: W, h: H },
    scale: UI_SCALE,
    state: widgetState,
    params: params || {},
    input: {
      key: null, keyCode: 0, text: null,
      touch: { x: 0, y: 0, type: null, active: false },
      swipe: { dir: null, active: false },
      drag: { startX: 0, startY: 0, x: 0, y: 0, active: false, ended: false },
      hit: null, pressed: null
    },
    system: { time: new Date(), battery: 85 },
    jni: {
      getActivity() { return 1; },
      call() {},
      callSync() { return true; },
      callStatic() { return null; },
      getService() { return null; },
      checkSelfPermission() { return true; },
      findClass(name, cb) { if (cb) cb(null, 1); },
      newObject(cls, sig, args, cb) { if (cb) cb(null, 1); },
      release() {}
    },
    // Headless: the browser overlay, PTY and declarative layer stage are all
    // device-side. Widgets that ask still render -- they just see "nothing here".
    web: headlessStub({ url() { return ''; }, title() { return ''; } }),
    // One stage per render session: init(), onInput() and render() all declare
    // into the same set of layers, exactly as they do on device.
    layers: makeEnv._stage || (makeEnv._stage = makeLayerStage()),
    // The bridge hands widgets the stdlib's `ui` object under env.ui.
    ui: globalThis.ui,
    termStart() {}, termWrite() {}, termPaste() {}, termKey() {}, termCtrl() {},
    termAlive() { return false; }, termKill() {}, termResize() {}, termScroll() {},
    termGetLines() { return { lines: [], attrs: [] }; },
    termConsumeOpenUrl() { return null; },
    navigate(spec) { console.log('[navigate]', spec); },
    back() { console.log('[back]'); },
    timer(ms) { /* no-op for static render */ },
    timeout(ms) { /* no-op */ },
    cancelTimers() {},
    showKeyboard() {},
    hideKeyboard() {},
    cache(key, val) {
      if (!this._cache) this._cache = {};
      if (arguments.length === 0) return this._cache;
      if (arguments.length === 1) return this._cache[key];
      if (val == null) delete this._cache[key]; else this._cache[key] = val;
      return val;
    },
    scratch(key, val) {
      if (!this._scratch) this._scratch = {};
      if (arguments.length === 0) return this._scratch;
      if (arguments.length === 1) return this._scratch[key];
      if (val == null) delete this._scratch[key]; else this._scratch[key] = val;
      return val;
    },
    cacheShared(key, val) {
      if (arguments.length === 0) return sharedCache;
      if (arguments.length === 1) return sharedCache[key];
      if (val == null) delete sharedCache[key]; else sharedCache[key] = val;
      return val;
    },
    hitZone(x, y, w, h, id) { hitZones.push({ x, y, w, h, id }); },
    render(spec, opts) {
      opts = opts || {};
      const ox = opts.x || 0, oy = opts.y || 0;
      const cw = opts.w || 100, ch = opts.h || 50;
      const child = loadChildWidget(spec);
      const c = ctx._c;

      if (!child || typeof child.render !== 'function') {
        // Same fallback as before: name the child that could not be drawn.
        c.strokeStyle = '#999'; c.lineWidth = 1;
        c.strokeRect(ox, oy, cw, ch);
        c.fillStyle = '#999'; c.font = '11px "VibeDefault"'; c.textBaseline = 'top';
        c.fillText(spec, ox + 4, oy + 4);
        return;
      }

      const params = opts.params || null;
      const key = spec + (params ? '|' + JSON.stringify(params) : '');
      if (!childState.has(key)) childState.set(key, {});
      const state = childState.get(key);

      c.save();
      c.translate(ox, oy);
      c.beginPath();
      c.rect(0, 0, cw, ch);
      c.clip();
      const childCtx = makeCtx(canvas);
      const childEnv = makeEnv(childCtx, canvas, state, params || {});
      childEnv.w = cw; childEnv.h = ch;
      childEnv.screen = { w: W, h: H };
      childEnv.spec = spec;
      if (opts.embedded) childEnv.embedded = true;
      try {
        if (!state.__inited && typeof child.init === 'function') {
          child.init(childEnv);
          state.__inited = true;
        }
        child.render(childCtx, childEnv);
      } catch (e) {
        console.error(`  [child] ${spec} render: ${e.message}`);
      }
      c.restore();
    },
    renderIcon(spec, opts) {
      const ox = opts.x || 0, oy = opts.y || 0;
      const iw = opts.w || 48, ih = opts.h || 48;
      const fn = iconCache[spec];
      if (typeof fn === 'function') {
        const c = ctx._c;
        c.save();
        c.translate(ox, oy);
        // The device clips the icon to its tile (fb_clip in js_env_renderIcon).
        // Without the same clip here an icon that overruns its box paints over
        // the label in the testbed and is silently cropped on the phone --
        // two different wrong pictures instead of one right one.
        c.beginPath();
        c.rect(0, 0, iw, ih);
        c.clip();
        const iconCtx = makeCtx(canvas);
        fn(iconCtx, { x: 0, y: 0, w: iw, h: ih });
        c.restore();
      }
    },
    vibrate(ms) {},
    log(msg) { console.log('[widget]', msg); },
    fs: fsShim,
    fileExists(p) { return existsSync(p); },
    radio: {
      play(url) { console.log('[radio.play]', url); },
      stop() {},
      isPlaying() { return false; },
      setVolume(v) {},
      getVolume() { return 1.0; }
    },
    _pendingHttp: [],
    http(url, optsOrCb, maybeCb) {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      const opts = typeof optsOrCb === 'object' ? optsOrCb : {};
      if (!cb) return;
      if (httpCache.has(url)) {
        cb(httpCache.get(url));
      } else {
        env._pendingHttp.push({ url, opts, cb });
      }
    }
  };
  return env;
}

function inputHasValue(input) {
  if (!input) return false;
  if (input.hit || input.pressed || input.key || input.text || input.rawText) return true;
  if (input.touch && (input.touch.active || input.touch.down)) return true;
  if (input.swipe && input.swipe.active) return true;
  if (input.drag && (input.drag.active || input.drag.ended)) return true;
  return false;
}

function applyInputOverrides(input, overrides) {
  if (!input || !overrides) return;
  for (const [k, v] of Object.entries(overrides)) {
    if ((k === 'touch' || k === 'swipe' || k === 'drag') && v && typeof v === 'object') {
      input[k] = Object.assign({}, input[k] || {}, v);
    } else {
      input[k] = v;
    }
  }
}

function inputEventFromInput(input) {
  const kind =
    input.key || input.text || input.rawText ? 'key' :
    input.swipe && input.swipe.active ? 'swipe' :
    input.drag && input.drag.ended ? 'dragend' :
    input.drag && input.drag.active ? 'drag' :
    input.touch && input.touch.active && input.touch.type ? input.touch.type :
    input.pressed ? 'press' :
    'input';
  return Object.assign({}, input, {
    kind,
    touch: Object.assign({}, input.touch || {}),
    swipe: Object.assign({}, input.swipe || {}),
    drag: Object.assign({}, input.drag || {})
  });
}

// ── Load stdlib ──
async function loadStdlib() {
  const stdlibPath = resolveWidget('_stdlib') || join(APPS_DIR, '_stdlib.js');
  if (!existsSync(stdlibPath)) {
    console.warn('Warning: _stdlib.js not found');
    return;
  }
  // Eval stdlib into global scope (same as the QuickJS engine and HTML testbed <script> tag)
  const code = readFileSync(stdlibPath, 'utf-8');
  const fn = new Function(code);
  // Run in global scope so var/function declarations become globals
  const script = `(function(){${code}}).call(globalThis);`;
  // Actually need to hoist vars — use indirect eval
  (0, eval)(code);
  // Same rewrite the native bridge does, same rounding, same RULE floor of 2.
  if (UI_SCALE > 1.001 && typeof FONT !== 'undefined') {
    globalThis.PAD = Math.round(PAD * UI_SCALE);
    globalThis.GAP = Math.round(GAP * UI_SCALE);
    globalThis.RULE = Math.max(2, Math.round(RULE * UI_SCALE));
    for (const k of Object.keys(FONT)) FONT[k] = Math.round(FONT[k] * UI_SCALE);
  }
}

// ── Render a single scenario to PNG ──
async function renderScenario(widget, spec, widgetState, inputOverrides, outName, stateOverrides) {
  const params = widget.params ? Object.assign({}, widget.params) : {};
  const MAX_PASSES = 6;
  // Fresh stage per scenario: layers are process-lifetime on device, but two
  // widgets rendered by one CLI run are two separate app lifetimes.
  makeEnv._stage = makeLayerStage();
  let canvas, ctx;
  let inputDispatched = false;

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    canvas = createCanvas(W, H);
    ctx = makeCtx(canvas);
    let allPending = [];

    // Init
    if (widget.init) {
      const env = makeEnv(ctx, canvas, widgetState, params);
      if (inputOverrides && typeof widget.onInput !== 'function') applyInputOverrides(env.input, inputOverrides);
      widget.init(env);
      widgetState = env.state;
      allPending.push(...env._pendingHttp);
    }

    // Apply state overrides after init (for testing specific screens/states)
    if (stateOverrides && pass === 0) {
      Object.assign(widgetState, stateOverrides);
    }

    if (inputOverrides && typeof widget.onInput === 'function' && !inputDispatched) {
      const inputEnv = makeEnv(ctx, canvas, widgetState, params);
      applyInputOverrides(inputEnv.input, inputOverrides);
      if (inputHasValue(inputEnv.input)) {
        const event = inputEventFromInput(inputEnv.input);
        inputEnv.input.events = [event];
        widget.onInput([event], inputEnv);
        widgetState = inputEnv.state;
        allPending.push(...inputEnv._pendingHttp);
      }
      inputDispatched = true;
    }

    // Render
    const env = makeEnv(ctx, canvas, widgetState, params);
    if (inputOverrides && typeof widget.onInput !== 'function') applyInputOverrides(env.input, inputOverrides);
    if (widget.render) {
      widget.render(ctx, env);
    }
    // The runtime reconciles layout() into the same stage after render, so a
    // declarative page (env.ui) shows its cards instead of an empty frame.
    if (typeof widget.layout === 'function' && typeof globalThis._reconcileLayerTree === 'function') {
      try { globalThis._reconcileLayerTree(widget.layout(env), env); }
      catch (e) { console.log('  [layout]', e.message); }
    }
    if (makeEnv._stage) makeEnv._stage._composite(canvas);
    allPending.push(...env._pendingHttp);

    // Check for pending HTTP requests
    if (allPending.length === 0) break;

    // Fetch all pending requests
    console.log(`  [pass ${pass + 1}] Fetching ${allPending.length} HTTP request(s)...`);
    await Promise.all(allPending.map(p => fetchAndCache(p.url, p.opts)));

    // Call pending callbacks with cached results (mutates widgetState)
    for (const p of allPending) {
      const cached = httpCache.get(p.url);
      if (cached && p.cb) p.cb(cached);
    }
  }

  // Save PNG
  const outPath = join(OUT_DIR, outName);
  const buf = canvas.toBuffer('image/png');
  writeFileSync(outPath, buf);
  console.log(`Rendered: ${outPath}`);
  return outPath;
}

// ── Render a widget to PNG (supports multiple scenarios) ──
async function renderWidget(specOrFile) {
  const spec = specOrFile.endsWith('.js') ? specOrFile.replace('.js', '') : specOrFile;
  const filepath = resolveWidget(spec);

  if (!filepath || !existsSync(filepath)) {
    console.error(`Widget not found: ${spec}`);
    return null;
  }

  // Import widget
  const mod = await import(filepath + '?t=' + Date.now()); // cache-bust
  const widget = mod.default;
  if (!widget) {
    console.error(`Widget has no default export: ${filename}`);
    return null;
  }

  const fixture = fixtures[spec];
  const results = [];

  if (fixture && fixture.__scenarios) {
    // Multi-scenario: render each as separate PNG
    for (const scenario of fixture.__scenarios) {
      const state = JSON.parse(JSON.stringify(scenario.state || {}));
      const overrides = scenario.after_init ? JSON.parse(JSON.stringify(scenario.after_init)) : null;
      const outName = `${spec}--${scenario.name}.png`;
      const result = await renderScenario(widget, spec, state, scenario.input || null, outName, overrides);
      if (result) results.push(result);
    }
  } else {
    // Single scenario (backward compatible)
    const state = fixture ? JSON.parse(JSON.stringify(fixture)) : {};
    const outName = `${spec}.png`;
    const result = await renderScenario(widget, spec, state, null, outName);
    if (result) results.push(result);
  }

  return results.length === 1 ? results[0] : results;
}

// ── Main ──
async function main() {
  const args = process.argv.slice(2);
  const watchMode = args.includes('--watch');
  const skip = new Set();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--w' || args[i] === '--h' || args[i] === '--dpi') skip.add(i + 1);
  }
  const widgetArgs = args.filter((a, i) => !a.startsWith('--') && !skip.has(i));

  await loadStdlib();
  await loadIcons();

  if (widgetArgs.length === 0) {
    // Render all widgets
    const specs = allWidgetSpecs().filter(s => {
      const e = widgetMap.get(s);
      return e && e.index && !s.endsWith('.icon');
    });
    console.log(`Rendering ${specs.length} widgets...`);
    for (const s of specs) {
      try { await renderWidget(s); }
      catch(e) { console.error(`Error rendering ${s}:`, e.message); }
    }
  } else {
    // Render specified widgets
    for (const spec of widgetArgs) {
      try { await renderWidget(spec); }
      catch(e) { console.error(`Error rendering ${spec}:`, e.message); }
    }
  }

  if (watchMode) {
    const { watch } = await import('chokidar');
    console.log('\nWatching for changes...');
    const watcher = watch(join(PLATFORM_DIR, '**/*.js'), { ignoreInitial: true });
    watcher.on('change', async (changedPath) => {
      const f = basename(changedPath);
      if (f.startsWith('_') || f === 'icon.js') return;
      // Re-scan to pick up new files
      widgetMap.clear();
      scanDir(PLATFORM_DIR, '');
      // Find which spec this file belongs to
      for (const [spec, entry] of widgetMap) {
        if (entry.index === changedPath) {
          console.log(`\nChanged: ${spec}`);
          try { await renderWidget(spec); }
          catch(e) { console.error(`Error rendering ${spec}:`, e.message); }
          break;
        }
      }
    });
  }
}

main().catch(e => { console.error(e); process.exit(1); });
