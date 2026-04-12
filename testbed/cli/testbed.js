#!/usr/bin/env node
// Vibe OS CLI Testbed — renders widgets to PNG using node-canvas
// Fonts match the Android app (DroidSansMono for both regular and mono)

import { createCanvas, registerFont } from 'canvas';
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'fs';
import { resolve, dirname, join, basename } from 'path';
import { fileURLToPath } from 'url';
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

const W = 600, H = 800;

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
    fillRect(x, y, w, h) {
      c.globalAlpha = currentAlpha;
      c.fillStyle = currentColor;
      c.fillRect(x, y, w, h);
    },
    strokeRect(x, y, w, h) {
      c.globalAlpha = currentAlpha;
      c.strokeStyle = currentColor;
      c.lineWidth = 1;
      c.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    },
    fillCircle(cx_, cy_, r) {
      c.globalAlpha = currentAlpha;
      c.fillStyle = currentColor;
      c.beginPath(); c.arc(cx_, cy_, r, 0, Math.PI * 2); c.fill();
    },
    drawCircle(cx_, cy_, r) {
      c.globalAlpha = currentAlpha;
      c.strokeStyle = currentColor;
      c.lineWidth = 1;
      c.beginPath(); c.arc(cx_, cy_, r, 0, Math.PI * 2); c.stroke();
    },
    drawLine(x1, y1, x2, y2) {
      c.globalAlpha = currentAlpha;
      c.strokeStyle = currentColor;
      c.lineWidth = 1;
      c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke();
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
    setColor: base.setColor, setAlpha: base.setAlpha, setFont: base.setFont,
    measureText: base.measureText,
    fillRect(x,y,w,h) { base.fillRect(x+dx,y+dy,w,h); },
    strokeRect(x,y,w,h) { base.strokeRect(x+dx,y+dy,w,h); },
    fillCircle(cx,cy,r) { base.fillCircle(cx+dx,cy+dy,r); },
    drawCircle(cx,cy,r) { base.drawCircle(cx+dx,cy+dy,r); },
    drawLine(x1,y1,x2,y2) { base.drawLine(x1+dx,y1+dy,x2+dx,y2+dy); },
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

// ── ENV shim ──
function makeEnv(ctx, canvas, widgetState, params) {
  let hitZones = [];

  const env = {
    x: 0, y: 0, w: W, h: H,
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
    navigate(spec) { console.log('[navigate]', spec); },
    back() { console.log('[back]'); },
    timer(ms) { /* no-op for static render */ },
    timeout(ms) { /* no-op */ },
    cancelTimers() {},
    hitZone(x, y, w, h, id) { hitZones.push({ x, y, w, h, id }); },
    render(spec, opts) {
      const ox = opts.x || 0, oy = opts.y || 0;
      const cw = opts.w || 100, ch = opts.h || 50;

      // Try to load and render actual child widget
      try {
        const childFile = resolveWidget(spec);
        if (childFile && existsSync(childFile)) {
          // Use dynamic import would be async; for now draw placeholder
        }
      } catch(e) {}

      // Placeholder
      const c = ctx._c;
      c.strokeStyle = '#999'; c.lineWidth = 1;
      c.strokeRect(ox, oy, cw, ch);
      c.fillStyle = '#999'; c.font = '11px "VibeDefault"'; c.textBaseline = 'top';
      c.fillText(spec, ox + 4, oy + 4);
    },
    renderIcon(spec, opts) {
      const ox = opts.x || 0, oy = opts.y || 0;
      const iw = opts.w || 48, ih = opts.h || 48;
      const fn = iconCache[spec];
      if (typeof fn === 'function') {
        const c = ctx._c;
        c.save();
        c.translate(ox, oy);
        const iconCtx = makeCtx(canvas);
        fn(iconCtx, { x: 0, y: 0, w: iw, h: ih });
        c.restore();
      }
    },
    vibrate(ms) {},
    log(msg) { console.log('[widget]', msg); },
    fs: {
      read(f) { return null; },
      write(f, d) { return true; }
    },
    fileExists(p) { return false; },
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

// ── Load stdlib ──
async function loadStdlib() {
  const stdlibPath = resolveWidget('_stdlib') || join(APPS_DIR, '_stdlib.js');
  if (!existsSync(stdlibPath)) {
    console.warn('Warning: _stdlib.js not found');
    return;
  }
  // Eval stdlib into global scope (same as Android JSC bridge and HTML testbed <script> tag)
  const code = readFileSync(stdlibPath, 'utf-8');
  const fn = new Function(code);
  // Run in global scope so var/function declarations become globals
  const script = `(function(){${code}}).call(globalThis);`;
  // Actually need to hoist vars — use indirect eval
  (0, eval)(code);
}

// ── Render a single scenario to PNG ──
async function renderScenario(widget, spec, widgetState, inputOverrides, outName, stateOverrides) {
  const params = widget.params ? Object.assign({}, widget.params) : {};
  const MAX_PASSES = 6;
  let canvas, ctx;

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    canvas = createCanvas(W, H);
    ctx = makeCtx(canvas);
    let allPending = [];

    // Init
    if (widget.init) {
      const env = makeEnv(ctx, canvas, widgetState, params);
      if (inputOverrides) Object.assign(env.input, inputOverrides);
      widget.init(env);
      widgetState = env.state;
      allPending.push(...env._pendingHttp);
    }

    // Apply state overrides after init (for testing specific screens/states)
    if (stateOverrides && pass === 0) {
      Object.assign(widgetState, stateOverrides);
    }

    // Render
    const env = makeEnv(ctx, canvas, widgetState, params);
    if (inputOverrides) Object.assign(env.input, inputOverrides);
    if (widget.render) {
      widget.render(ctx, env);
    }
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
  const widgetArgs = args.filter(a => !a.startsWith('--'));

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
