// The engine's runtime in native JS: env, the frame loop, input dispatch,
// composition, navigation and the conformance trace. Each function says which
// C function it ports (engine/runtime.c, widgets.c, input.c, env.c, fs.c,
// layers_env.c, trace.c, hosts/kindle.c). Policy -- gestures, focus,
// bubbling, the onInput contract, navigation and save timing -- is NOT here:
// it is lib/_runtime.js (the kernel), fed exactly the way the C host feeds it.

import { Raster, makeCtx, drawPlaceholder, paperColor } from './ctx.js';
import { VFS } from './vfs.js';
import { fetchTextSync } from './modules.js';
import { LayersHost } from './layers_env.js';

const ROUTE = 'route';                  // ROUTE_STATE_ID
const ROOT_STATE_FILE = 'root';         // the runner's --state file (the first route)
const MAX_HIT_ZONES = 512, HIT_ID_LEN = 128, MAX_WIDGET_DEPTH = 8, MAX_ROUTE_STACK = 16;
const ROLE_TOP = 0, ROLE_CHILD = 1, ROLE_BUBBLE = 2, ROLE_TOP_BUBBLE = 3;
const LAYER_PAGES = 6;
const FALLBACK_SPEC = 'app.kindle.unsupported@full()';

const enc = new TextEncoder();
const isObj = (v) => v !== null && typeof v === 'object';
const roundD = (v) => { v = +v; return v < 0 ? -Math.floor(-v + 0.5) : Math.floor(v + 0.5); };   // round_double
const clampI = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;

// owner_token: FNV-1a 64 of the UTF-8 state key, prefix up to '|' (48 max).
function ownerToken(full) {
  let h = 1469598103934665603n;   // input.c owner_token's basis (a digit short of FNV's, kept as is)
  for (const b of enc.encode(full)) { h ^= BigInt(b); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  let plen = 0;
  while (plen < full.length && full[plen] !== '|' && plen < 48) plen++;
  return full.slice(0, plen) + '#' + h.toString(16).padStart(16, '0');
}
function fnv32(s) {
  let h = 0x811c9dc5;
  for (const b of enc.encode(s)) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
// js_object_int_prop: a number rounded half away from zero, else the default.
function intProp(o, k, def) {
  const v = o[k];
  if (v === undefined || v === null) return def;
  const n = +v;
  return Number.isFinite(n) ? roundD(n) : def;
}
function hasParams(json) { return !!json && json !== '{}' && json !== 'null'; }
function routeId(spec, paramsJson) { return (spec || '') + '|' + (paramsJson || '{}'); }

// The 'kbd:<name>' -> key/text/keyCode table of set_env_input_kind.
const KBD_KEYS = {
  copy: ['Copy'], cut: ['Cut'], paste: ['Paste'], undo: ['Undo'], redo: ['Redo'],
  selectup: ['SelectUp'], selectdown: ['SelectDown'], selectleft: ['SelectLeft'], selectright: ['SelectRight'],
  selecthome: ['SelectHome'], selectend: ['SelectEnd'], selectall: ['SelectAll'],
  backspace: ['Backspace', 67], enter: ['Enter', 66], escape: ['Escape', 111],
  left: ['ArrowLeft', 21], right: ['ArrowRight', 22], up: ['ArrowUp', 19], down: ['ArrowDown', 20],
  tab: ['Tab', 61], backtab: ['BackTab'], pageup: ['PageUp', 92], pgup: ['PageUp', 92],
  pagedown: ['PageDown', 93], pgdown: ['PageDown', 93], pgdn: ['PageDown', 93], back: ['Back', 4],
  delete: ['Delete', 112], del: ['Delete', 112], home: ['Home', 122], end: ['End', 123],
};
const KBD_NONE = new Set(['hide', 'shift', 'ctrl', 'symbols', 'abc', 'joy']);
// kindle.c tl_key_hit
const TL_KEYS = { Escape: 'escape', Enter: 'enter', Backspace: 'backspace', ArrowLeft: 'left', ArrowRight: 'right',
  ArrowUp: 'up', ArrowDown: 'down', Tab: 'tab', BackTab: 'backtab', PageUp: 'pageup', PageDown: 'pagedown',
  Home: 'home', End: 'end', Delete: 'delete', Back: 'back', ' ': 'space', Space: 'space' };

export class Host {
  // o: {modules, fonts, w, h, dpi, scale, cadence ('ink'|'vsync'), color (bool),
  //     caps (object), conform ({seed, start} | null), trace (bool),
  //     interactive (bool), canvas (HTMLCanvasElement | null), log (fn)}
  constructor(o) {
    this.o = o;
    this.modules = o.modules;
    this.fonts = o.fonts;
    this.vfs = new VFS(o.modules);
    this.W = o.w; this.H = o.h;
    // runner_panel_eink: an explicit panel (timelines: the oracle's Kindle
    // host is e-ink whatever the layer cadence), else from the cadence.
    this.eink = o.panel ? o.panel !== 'lcd' : o.cadence ? o.cadence === 'ink' : (o.w === 600 && o.h === 800);
    this.keepsColor = o.color !== false;
    this.paperDefault = !this.eink && this.keepsColor;                           // runner_paper
    this.R = new Raster(o.w, o.h, o.fonts, { color: this.keepsColor, paper: this.paperDefault, antialias: false });
    this.canvas = o.canvas || null;
    this.g2d = this.canvas ? this.canvas.getContext('2d') : null;
    this.logLines = [];
    this.logSink = o.log || null;
    // clock: virtual (timeline) or real
    this.virtual = !!o.virtualClock;
    this.vnow = 0;
    this.t0 = performance.now();
    // engine state
    this.zones = []; this.widgetStack = [];
    this.timerMs = 0; this.timerOnce = false; this.timerDue = 0; this.nextTimer = 0;
    this.pendingRender = false;
    this.routeStack = [];       // [{spec, path, paramsJson}]
    this.parked = new Map();    // route id -> timer ms
    this.stateStore = new Map();// state file -> {state, children} (JSON strings): the state "files"
    this.instStore = new Map(); // state key -> child state JSON (load_instance_state)
    this.pages = [];            // env.layer cache
    this.pendingKbd = null;     // runner_capture_pending_keyboard_input
    this.keyEvent = null;       // runner_set_key_event (DOM keys)
    this.written = new Set();
    // trace
    this.tracing = !!o.trace;
    this.traceFrame = 0; this.traceSeq = 0; this.traceDepth = 0; this.traceSuspend = 0;
    this.calls = []; this.zoneRecs = []; this.sceneRecs = [];
    this.lastZones = null; this.lastScene = null;
    // retained layers (layers_env.c); a retained child's layer origin
    this.layerOriginX = 0; this.layerOriginY = 0;
    this.L = new LayersHost(this);
    this.initMetrics();
  }

  // ---- clock ---------------------------------------------------------------
  now() { return this.virtual ? this.vnow : Math.floor(performance.now() - this.t0); }   // monotonic_ms

  // ---- log -----------------------------------------------------------------
  log(line) {
    this.logLines.push(line);
    if (this.logSink) this.logSink(line);
  }
  dumpException(e) {                     // modules.c dump_exception
    let s;
    try { s = String(e); } catch { s = '(unprintable)'; }
    this.log('JS exception: ' + s);
    if (e && e.stack) this.log(String(e.stack));
    if (!this.o.quietConsole) console.error(e);
  }

  // ---- geometry (runtime.c infer_screen_dpi / init_screen_metrics) ------------
  initMetrics() {
    const o = this.o, W = this.W, H = this.H;
    let dpi, src;
    if (o.dpi > 0) { dpi = o.dpi; src = 'cli'; }
    else if ((W === 1236 && H === 1648) || (W === 1072 && H === 1448) || (W >= 1000 && H >= 1400)) { dpi = 300; src = 'kindle-300'; }
    else if (W === 600 && H === 800) { dpi = 167; src = 'kindle-167'; }
    else { dpi = 160; src = 'fallback'; }
    let scale = dpi / 160;
    if (o.scale > 0) { scale = o.scale; src = 'scale'; }
    this.uiScale = Math.min(4, Math.max(0.5, scale));
    if (o.scale > 0) dpi = Math.trunc(this.uiScale * 160 + 0.5);
    this.dpi = dpi > 0 ? dpi : 160;
    this.dpiSource = src;
    this.wMm = roundD(W * 25.4 / this.dpi);
    this.hMm = roundD(H * 25.4 / this.dpi);
  }
  geometry(env) {                       // env.c update_env_geometry
    const W = this.W, H = this.H, s = this.uiScale;
    env.w = W; env.h = H; env.scale = s;
    env.screen = { w: W, h: H, dpi: this.dpi, scale: s, physicalWidthMm: this.wMm, physicalHeightMm: this.hMm,
      dpiSource: this.dpiSource, safeInsetLeft: 0, safeInsetTop: 0, safeInsetRight: 0, safeInsetBottom: 0,
      cutoutLeft: 0, cutoutTop: 0, cutoutRight: 0, cutoutBottom: 0, cornerRadius: 0, cornerRadiusTopLeft: 0,
      cornerRadiusTopRight: 0, cornerRadiusBottomRight: 0, cornerRadiusBottomLeft: 0, roundedCorners: false,
      eink: this.eink, paper: this.paperDefault };
    const px = this.wMm > 0 ? W / this.wMm : this.dpi / 25.4;
    const py = this.hMm > 0 ? H / this.hMm : this.dpi / 25.4;
    const p = (px + py) * 0.5;
    env.metrics = { pxPerMm: p, pxPerMmX: px, pxPerMmY: py, minTouchPx: roundD(p * 7), comfortableTouchPx: roundD(p * 9),
      hairlinePx: this.dpi >= 250 ? 2 : 1, densityScale: s, fontScale: s };
  }

  // ---- boot (runtime.c load_js_app) -----------------------------------------
  // Returns false when the app could not be loaded (the error is logged).
  boot(spec, opts = {}) {
    const K = () => globalThis.__runtime;
    const M = this.modules;
    if (this.o.conform) {
      globalThis.__berrryConform = { seed: this.o.conform.seed, start: this.o.conform.start };
      globalThis.__berrryClockMs = () => this.now();
      if (this.tracing) this.evalUrl('/tools/conform/trace_format.js');
      this.evalUrl('/tools/conform/determinism_prelude.js');
    }
    globalThis.console_berrry = true;
    try { M.evalGlobal('lib/_stdlib.js'); } catch (e) { this.dumpException(e); return false; }
    if (Math.abs(this.uiScale - 1) >= 0.001) {           // modules.c apply_stdlib_scale
      (0, eval)(`(function(s){if(typeof _scaleApplied!=='undefined')return;_scaleApplied=true;` +
        `if(typeof PAD!=='undefined')PAD=Math.round(PAD*s);if(typeof GAP!=='undefined')GAP=Math.round(GAP*s);` +
        `if(typeof RULE!=='undefined')RULE=Math.max(2,Math.round(RULE*s));` +
        `if(typeof FONT==='object')for(var k in FONT)FONT[k]=Math.round(FONT[k]*s);})(${this.uiScale})`);
    }
    try { M.evalGlobal('lib/_runtime.js'); } catch (e) { this.dumpException(e); return false; }
    this.K = K();
    // input.c kernel_configure_gestures
    const short = Math.min(this.W, this.H);
    this.K.configure({ dragStart: 24, dragStep: 24, tapSlop: 25, keySlop: 80,
      swipeMin: Math.max(70, Math.trunc(short / 8)), flingMs: 300, holdMs: 500, holdOnMove: false });
    if (!this.o.interactive) this.K.configure({ saveDebounceMs: 0 });

    const path = this.resolveSpec(spec);
    if (!path) { this.log('JS exception: Error: cannot resolve spec ' + spec); return false; }
    let mod;
    try { mod = M.load(path); } catch (e) { this.dumpException(e); return false; }
    this.mod = mod;
    this.R.frameReset();
    this.ctx = makeCtx(this.R);
    this.env = this.makeEnv(opts);
    this.env._ctx = this.ctx;
    if (this.tracing) { this.wrap(this.ctx, 'ctx', 0); this.wrap(this.env, 'env', 0); }
    this.activeSpec = M.specForPath(path);
    this.activePath = path;
    const paramsJson = JSON.stringify(this.env.params || {});
    this.activeParams = paramsJson;
    this.env.spec = this.activeSpec;
    this.env._routeId = routeId(this.activeSpec, paramsJson);
    this.env._stateFile = ROOT_STATE_FILE;
    this.K.instance(this.env._routeId, false, this.now());
    if (this.callOptional(mod, 'init', this.env) === 0) this.K.instInited(this.env._routeId);
    this.K.stateDirty(ROUTE, this.now());
    return true;
  }
  evalUrl(url) {
    const src = fetchTextSync(url);
    if (src == null) throw new Error('cannot fetch ' + url);
    (0, eval)(src + '\n//# sourceURL=' + location.origin + url);
  }

  // find_index_path_for_spec, plus tools/conform/lib/timeline.mjs resolveSpec
  // for a bare spec without "()" (cases name "app.clock@full").
  resolveSpec(spec) {
    const M = this.modules;
    let p = M.findIndex(spec) || (spec.indexOf('(') < 0 ? M.findIndex(spec + '()') : null);
    if (p) return p;
    const bare = spec.replace(/\(.*$/, '');
    const files = [...M.files].filter(f => f.endsWith('/index.js')).sort();
    const pick = (top, name, depth) => {
      const hits = files.filter(f => {
        if (!f.startsWith(top + '/')) return false;
        const segs = f.slice(top.length + 1).split('/');
        return segs.length - 1 <= depth + 1 && segs[segs.length - 2].startsWith(name);
      });
      return hits[0] || null;
    };
    if (bare.startsWith('app.')) {
      const name = bare.slice(4).replace(/\./g, '_');
      return pick('apps', name, 2) || pick('dev', name, 1);
    }
    if (bare.includes('.')) {
      const name = bare.slice(bare.indexOf('.') + 1).replace(/\./g, '_');
      for (const top of ['widgets', 'controls', 'dev']) { const h = pick(top, name, 2); if (h) return h; }
    }
    return null;
  }

  // ---- env (env.c make_env) ---------------------------------------------------
  makeEnv(opts) {
    const self = this, R = this.R;
    const env = {};
    this.geometry(env);
    env.params = isObj(opts.params) ? opts.params : {};
    env.state = isObj(opts.state) ? opts.state : {};
    env.input = { touch: { active: false, down: false, x: 0, y: 0, downX: 0, downY: 0 },
      hit: undefined, pressed: undefined, key: undefined, text: undefined, rawText: undefined,
      keyCode: undefined, rawKeyCode: undefined, sym: false, alt: false, ctrl: false, command: false,
      altLatched: false, symLatched: false, ctrlLatched: false, commandLatched: false,
      swipe: { active: false, dir: undefined },
      drag: { startX: 0, startY: 0, x: 0, y: 0, active: false, ended: false } };
    // env.c: system.version (berrry_set_version), devMode/verboseLogs
    // (boot.c berrry_mode_install), build (berrry_build_info). The web is a
    // Dev host (docs/security-modes.md: Kindle, iOS and the web always are).
    env.system = { time: new Date(), battery: -1, platform: this.o.platform || 'web', devMode: true, verboseLogs: false,
      version: { name: 'web', code: 0 },
      build: { native: 'web', js: String(this.o.build || 'unknown'), mode: 'dev', platform: 'web' } };
    env.capabilities = this.o.caps;
    env._cache = {};
    env._cacheShared = isObj(opts.cacheShared) ? opts.cacheShared : {};
    env._scratch = {};
    env._embeddedState = isObj(opts.children) ? opts.children : {};
    env._embeddedRuntimeState = {};
    env.keyboardVisible = false;
    env.keyboardMode = 'text';
    env._keyboardSuppressed = false;
    env._keyboardRendered = false;
    // fs.c js_env_store: plain objects, no namespacing
    const store = (name) => function (key, val) {
      if (arguments.length < 1) return undefined;
      const k = String(key);
      if (!k) return undefined;
      const o = env[name];
      if (arguments.length >= 2) { o[k] = val; return val; }
      return o[k];
    };
    env.cache = store('_cache');
    env.cacheShared = store('_cacheShared');
    env.scratch = store('_scratch');
    const fs = this.vfs.makeEnvFs();
    const write0 = fs.write, wb0 = fs.writeBytes;
    fs.write = function (p, d) { const ok = write0(p, d); if (ok) self.written.add(String(p)); return ok; };
    fs.writeBytes = function (p, b) { const ok = wb0(p, b); if (ok) self.written.add(String(p)); return ok; };
    env.fs = fs;
    let clip = null;
    env.clipboard = { set(t) { clip = t == null ? null : String(t); try { navigator.clipboard && navigator.clipboard.writeText(clip || ''); } catch {} return true; },
                      get() { return clip; } };
    // env.http: caps.network is false on this host (no CORS-free fetch yet).
    env.http = function (url, opts, cb) {
      const f = typeof opts === 'function' ? opts : cb;
      if (typeof f === 'function') self.later(() => f({ status: 0, body: '', json: null, error: 'network unavailable on the web host' }));
      return false;
    };
    // Images need a synchronous decoder (stb_image in C); none yet.
    env.image = function () { return false; };
    env.imageInfo = function () { return null; };
    env.imageLuma = function () { return null; };
    env.inkTune = function () { return { text: 1, gamma: 1, contrast: 1, color: 'luma', strength: 1, dither: false, levels: 16 }; };
    env.imagePixels = function () { return null; };
    env.timer = function (ms) {                 // env.c js_env_timer
      const v = arguments.length > 0 ? (+ms) | 0 : 0;
      self.timerMs = v < 0 ? 0 : v; self.timerOnce = false;
    };
    env.timeout = function (ms) {
      const v = arguments.length > 0 ? (+ms) | 0 : 0;
      self.timerMs = v < 0 ? 0 : v; self.timerOnce = false;
      if (self.timerMs > 0) { self.timerOnce = true; self.timerDue = self.now() + self.timerMs; }
    };
    env.cancelTimers = function () { self.timerMs = 0; self.timerOnce = false; };
    env.showKeyboard = function (mode) {
      if (env._keyboardSuppressed) return;
      env.keyboardVisible = true;
      if (arguments.length > 0 && mode != null) env.keyboardMode = String(mode);
      env.system.keyboardInset = self.overlayInset();
    };
    env.hideKeyboard = function () { env.keyboardVisible = false; env.system.keyboardInset = 0; };
    env.fileExists = function (p) { return arguments.length < 1 ? false : self.vfs.exists(self.vfs.resolve(String(p), 1)); };
    env.hitZone = function (x, y, w, h, id) {    // input.c js_env_hit_zone
      if (arguments.length < 5) return;
      id = String(id);
      if (!id) return;
      if (self.zones.length >= MAX_HIT_ZONES) return;
      const r = R.tfRect(+x, +y, +w, +h);
      self.zones.push({ id: id.length >= HIT_ID_LEN ? id.slice(0, HIT_ID_LEN - 1) : id,
                        x: r[0], y: r[1], w: r[2], h: r[3], owner: self.stackTop() });
    };
    env.hasFocus = function () { const top = self.stackTop(); return !!self.K.hasFocus(top, top !== ''); };
    env.back = function () { self.K.navRequest('pop', null, null); };
    env.navigate = function (spec, params) {
      if (arguments.length < 1) return;
      self.K.navRequest('push', String(spec), params != null ? JSON.stringify(params) : '{}');
    };
    env.close = function (spec, params) { self.envClose(spec, params); };
    env.render = function (spec, opts) { return self.envRender(this, arguments); };
    env.renderIcon = function (spec, opts) { return self.envRenderIcon(spec, opts); };
    // Terminal: no PTY on the web (caps.pty / caps.terminal false).
    env.termStart = function () { return -1; };
    env.termWrite = function () { return false; };
    env.termPaste = function () { return false; };
    env.termKey = function () { return false; };
    env.termCtrl = function () { return false; };
    env.termGetLines = function () { return null; };
    env.termConsumeOpenUrl = function () { return null; };
    env.termConsumeBell = function () { return false; };
    env.termConsumeNotify = function () { return null; };
    env.termResize = function () { return false; };
    env.termAlive = function () { return false; };
    env.termKill = function () { return false; };
    env.termScroll = function () { return false; };
    env.log = function () {
      const parts = [];
      for (let i = 0; i < arguments.length; i++) parts.push(String(arguments[i]));
      self.log(parts.join(' '));
    };
    env.layer = function (key, rect, version, fn, o) { return self.envLayer(key, rect, version, fn, o); };
    // env.c: env.layers unless the capability profile says layers: false.
    if (!(isObj(this.o.caps) && this.o.caps.layers === false)) this.L.install(env);
    const LEN = { cache: 2, cacheShared: 2, scratch: 2, http: 3, image: 6, imageInfo: 1, imageLuma: 1, inkTune: 1,
      imagePixels: 2, timer: 1, timeout: 1, cancelTimers: 0, showKeyboard: 1, hideKeyboard: 0, fileExists: 1,
      hitZone: 5, hasFocus: 0, back: 0, navigate: 2, close: 2, render: 2, renderIcon: 2, termStart: 2, termWrite: 2,
      termPaste: 2, termKey: 2, termCtrl: 2, termGetLines: 1, termConsumeOpenUrl: 1, termConsumeBell: 1, termConsumeNotify: 1,
      termResize: 3, termAlive: 1, termKill: 1, termScroll: 2, log: 1, layer: 5 };
    for (const k in LEN) Object.defineProperty(env[k], 'length', { value: LEN[k] });
    const FSL = { read: 1, readAbs: 1, readHead: 2, readTail: 2, stat: 1, readDir: 1, readDirStat: 1, write: 2,
      writeBytes: 2, readBytes: 3, unlink: 1 };
    for (const k in FSL) Object.defineProperty(fs[k], 'length', { value: FSL[k] });
    Object.defineProperty(env.clipboard.set, 'length', { value: 1 });
    Object.defineProperty(env.clipboard.get, 'length', { value: 0 });
    return env;
  }
  later(fn) { (this.jobs || (this.jobs = [])).push(fn); }
  drainJobs() {
    const j = this.jobs; if (!j || !j.length) return;
    this.jobs = [];
    for (const f of j) { try { f(); } catch (e) { this.dumpException(e); } }
    this.pendingRender = true;
  }
  overlayInset() {
    const s = this.uiScale > 0 ? this.uiScale : 1;
    const pad = clampI(roundD(14 * s), 10, 48);
    let kh = clampI(roundD(this.H * 0.32), roundD(132 * s), roundD(this.H * 0.42));
    if (kh > this.H - pad * 2) kh = this.H - pad * 2;
    return kh + pad;
  }
  stackTop() { return this.widgetStack.length ? this.widgetStack[this.widgetStack.length - 1] : ''; }

  // ---- trace (trace.c) ---------------------------------------------------------
  wrap(obj, prefix, depth) {
    const SKIP = new Set(['state', 'params', 'input', 'system', 'screen', 'metrics', 'capabilities']);
    for (const name of Object.getOwnPropertyNames(obj)) {
      if (!name || name[0] === '_' || SKIP.has(name)) continue;
      const v = obj[name];
      const path = prefix + '.' + name;
      if (typeof v === 'function') {
        const self = this, orig = v;
        const w = function () {
          if (self.traceSuspend) return orig.apply(this, arguments);
          const seq = ++self.traceSeq, d = self.traceDepth++, f = self.traceFrame;
          let ret, threw = false;
          try { ret = orig.apply(this, arguments); } catch (e) { ret = e; threw = true; }
          self.traceDepth--;
          let line;
          try { line = globalThis.__berrryTraceLine(f, seq, d, path, Array.from(arguments), ret, threw); }
          catch { line = JSON.stringify({ f, i: seq, d, fn: path, err: 'trace' }); }
          if (typeof line === 'string') self.calls.push(line);
          if (threw) throw ret;
          return ret;
        };
        Object.defineProperty(w, 'length', { value: orig.length });
        Object.defineProperty(w, 'name', { value: name, configurable: true });
        obj[name] = w;
      } else if (isObj(v) && !Array.isArray(v) && depth < 3) {
        this.wrap(v, path, depth + 1);
      }
    }
  }
  mark(label) {
    if (!this.tracing) return;
    const rec = JSON.stringify({ f: this.traceFrame, mark: label });
    this.calls.push(rec); this.zoneRecs.push(rec); this.sceneRecs.push(rec);
    this.lastZones = null; this.lastScene = null;
  }
  traceFrameEnd() {
    if (!this.tracing) return;
    const focus = this.K.focusOwner();
    const z = '"focus":' + (focus ? JSON.stringify(String(focus)) : 'null') + ',"zones":[' +
      this.zones.map(q => '{"id":' + JSON.stringify(q.id) + ',"x":' + q.x + ',"y":' + q.y + ',"w":' + q.w +
        ',"h":' + q.h + ',"owner":' + JSON.stringify(q.owner) + '}').join(',') + ']';
    if (z !== this.lastZones) { this.lastZones = z; this.zoneRecs.push('{"f":' + this.traceFrame + ',' + z + '}'); }
    const s = this.L.sceneJson();
    if (s !== this.lastScene) { this.lastScene = s; this.sceneRecs.push('{"f":' + this.traceFrame + ',' + s + '}'); }
  }

  // ---- calling widgets (modules.c) ---------------------------------------------
  callOptional(target, name, arg) {
    const fn = target && target[name];
    if (typeof fn !== 'function') return 0;
    try { fn.call(target, arg); } catch (e) { this.dumpException(e); return -1; }
    return 0;
  }
  // -> -1 threw, 0 no onInput, 1 called; sets this.lastRender
  callOnInput(target, events, env, role) {
    this.lastRender = false;
    const fn = target && target.onInput;
    if (typeof fn !== 'function') return 0;
    let ret;
    try { ret = fn.call(target, events, env); } catch (e) { this.dumpException(e); return -1; }
    const code = this.K.result(ret, role);
    this.lastRender = !!(code & 1);
    this.K.stateDirty(ROUTE, this.now());
    return 1;
  }
  callRender(target, env) {
    if (env.ui === undefined && isObj(globalThis.ui)) env.ui = globalThis.ui;
    let retained = false;
    if (typeof target.layout === 'function') {
      retained = true;
      try {
        const ret = target.layout.call(target, env);
        if (isObj(ret) && typeof globalThis._reconcileLayerTree === 'function') globalThis._reconcileLayerTree(ret, env);
      } catch (e) { this.dumpException(e); return -1; }
    }
    const uiWidgets = () => {
      if (typeof globalThis._uiRenderWidgets === 'function') {
        try { globalThis._uiRenderWidgets(env); } catch (e) { this.dumpException(e); }
      }
    };
    if (typeof target.render !== 'function') {
      if (retained) { uiWidgets(); return 0; }
      return -1;
    }
    try { target.render.call(target, this.ctx, env); } catch (e) { this.dumpException(e); return -1; }
    if (retained) uiWidgets();
    return 0;
  }
  hasOnInput(m) { return !!m && typeof m.onInput === 'function'; }

  // ---- the frame (runtime.c render_frame / render_frame_contents) --------------
  renderFrame() {
    const env = this.env, R = this.R, K = this.K;
    if (this.timerOnce && this.now() >= this.timerDue - 4) { this.timerMs = 0; this.timerOnce = false; }
    this.traceFrame++;
    // Retained layers: put the layer-free base back, open a liveness
    // generation; after JS, sweep undeclared layers and composite.
    this.L.frameBegin();
    env.system.time = new Date();
    env.keyboardVisible = false;
    env.system.keyboardInset = 0;
    this.zones = []; this.widgetStack = [];
    R.frameReset();
    K.frameBegin();
    let rc = this.callRender(this.mod, env);
    if (rc === 0 && K.topBubble() && this.hasOnInput(this.mod)) {
      const events = this.eventsFromEnv('key');
      const brc = this.callOnInput(this.mod, events, env, ROLE_TOP_BUBBLE);
      if (brc < 0) rc = -1;
      else if (this.lastRender) {
        this.zones = []; this.widgetStack = [];
        K.frameBegin();
        rc = this.callRender(this.mod, env);
      }
    }
    if (rc === 0) {
      this.backFallback();
      K.frameEnd();
      this.L.background(this.screenBackground());
      this.traceSuspend++;
      try { this.renderKeyboardOverlay(); } finally { this.traceSuspend--; }
    }
    this.drainJobs();
    this.L.frameEnd();
    this.traceFrameEnd();
    K.stateDirty(ROUTE, this.now());
    this.present();
    return rc;
  }
  // runtime.c screen_background: THEME.bg as the paper palette draws it.
  screenBackground() {
    let c = 0xffffffff;
    const t = globalThis.THEME;
    if (isObj(t) && typeof t.bg === 'string') c = (this.R.colorParse(t.bg) | 0xff000000) >>> 0;
    return paperColor(this.paperDefault, c);
  }
  // The env.layer page (key) of the widget running now (layers_env.c page_owner).
  findPage(key) {
    const owner = (this.env.spec || '') + '#' + (this.env.instanceId || '') + '#' + this.stackTop();
    return this.pages.find(p => p.key === key && p.owner === owner) || null;
  }
  // runtime.c render_back_fallback: a screen with no back zone this frame
  // gets the stdlib's floating Back key.
  backFallback() {
    const fn = globalThis.__berrryBackFallback;
    if (typeof fn !== 'function') return;
    const hasBack = this.zones.some(z => z.id === 'back_btn' || z.id === '_nav_back');
    try { fn(this.ctx, this.env, hasBack, this.mod); }
    catch (e) { this.log('back fallback: ' + String(e)); }
  }
  present() { if (this.g2d) this.R.present(this.g2d); }
  // render_persist_frame_to_state_report
  renderPersist() { const rc = this.renderFrame(); this.persistIfDue(); return rc; }
  persistIfDue() {
    const due = this.K.stateDue(this.now());
    if (Array.isArray(due) && due.indexOf(ROUTE) >= 0) this.saveState();
  }
  saveState() {                           // state.c save_state + save_route_session
    const env = this.env;
    const children = {};
    for (const k of Object.keys(env._embeddedState || {})) children[k] = env._embeddedState[k];
    try {
      this.stateStore.set(env._stateFile, { state: JSON.stringify(env.state === undefined ? {} : env.state),
                                          children: JSON.stringify(children) });
    } catch (e) { this.dumpException(e); }
    this.routeSession = { version: 1, active: { spec: this.activeSpec, params: JSON.parse(this.activeParams || '{}') },
      stack: this.routeStack.filter(f => f.spec).map(f => ({ spec: f.spec, params: JSON.parse(f.paramsJson || '{}') })) };
  }

  // runtime.c render_keyboard_overlay
  renderKeyboardOverlay() {
    const env = this.env;
    this.L.kbd = null;
    if (!env.keyboardVisible) { this.pendingKbd = null; env._keyboardRendered = false; return; }
    const s = this.uiScale > 0 ? this.uiScale : 1;
    const pad = clampI(roundD(14 * s), 10, 48);
    let kh = clampI(roundD(this.H * 0.32), roundD(132 * s), roundD(this.H * 0.42));
    if (kh > this.H - pad * 2) kh = this.H - pad * 2;
    const kw = this.W - pad * 2;
    if (kw <= 0 || kh <= 0) { this.pendingKbd = null; env._keyboardRendered = false; return; }
    const mode = env.keyboardMode != null ? String(env.keyboardMode) : '';
    const had = this.pendingKbd;
    if (had) this.setInputKind(had.hit, had.active, had.x, had.y, had.type);
    this.K.overlay(true);
    let ok = true;
    try {
      env.render('input.keyboard@medium()', { x: pad, y: this.H - kh - pad, w: kw, h: kh, embedded: true,
                                              persistent: false, params: { mode: mode || 'text' } });
    } catch (e) { this.dumpException(e); ok = false; }
    this.K.overlay(false);
    if (had) { this.setInput(null, 0, 0, 0); this.pendingKbd = null; }
    if (ok) this.L.liftKeyboard(pad, this.H - kh - pad, kw, kh);
    env._keyboardRendered = ok;
  }
  captureKbd(hit, active, x, y, type) {
    if (!hit || !hit.startsWith('kbd:')) return;
    this.pendingKbd = { hit, active, x, y, type: type || 'tap' };
  }

  // ---- composition (widgets.c js_env_render) -----------------------------------
  envRender(envThis, args) {
    const env = this.env, R = this.R, K = this.K;
    if (args.length < 1) return undefined;
    const spec = args[0] == null ? null : String(args[0]);
    const o = isObj(args[1]) ? args[1] : null;
    let x = 0, y = 0, w = this.W, h = this.H, embedded = false, retained = false, wantFocus = false, persistent = true;
    if (o) {
      x = intProp(o, 'x', x); y = intProp(o, 'y', y); w = intProp(o, 'w', w); h = intProp(o, 'h', h);
      embedded = !!o.embedded; retained = !!o.retained; wantFocus = !!o.focus;
      if (o.persistent !== undefined) persistent = !!o.persistent;
    }
    if (spec && spec.startsWith('input.keyboard@')) persistent = false;
    if (w <= 0 || h <= 0) return undefined;
    const childPath = spec ? this.resolveChild(spec) : null;
    if (!childPath) { drawPlaceholder(R, R.offX + x, R.offY + y, w, h, spec || 'embedded widget'); return undefined; }
    let child;
    try { child = this.modules.load(childPath); }
    catch (e) { this.log('render_child_load_exception=' + spec); this.dumpException(e); throw new Error('embedded render load failed'); }
    const params = o && isObj(o.params) ? o.params : {};
    let pj;
    try { pj = JSON.stringify(params); } catch { pj = undefined; }
    const stateKey = (spec || 'widget') + '|' + (pj || '{}');
    const storeName = persistent ? '_embeddedState' : '_embeddedRuntimeState';
    if (!isObj(env[storeName])) env[storeName] = {};
    const store = env[storeName];
    const instId = (persistent ? (env._routeId || '') : 'rt') + '>' + stateKey;
    let childState = store[stateKey];
    if (!isObj(childState)) {
      childState = persistent && this.instStore.has(stateKey) ? JSON.parse(this.instStore.get(stateKey)) : {};
      store[stateKey] = childState;
    }
    const saved = { w: env.w, h: env.h, params: env.params, state: env.state, embedded: env.embedded,
      retained: env.retained, layerParent: env.layerParent, spec: env.spec, instanceId: env.instanceId };
    let layerParent, originX = 0, originY = 0;
    if (retained && o && typeof o.parent === 'string') {
      layerParent = { key: o.parent, owner: this.stackTop() };
      originX = R.offX + intProp(o, 'parentX', 0);
      originY = R.offY + intProp(o, 'parentY', 0);
    }
    env.w = w; env.h = h; env.params = params; env.state = childState; env.embedded = embedded;
    env.retained = retained; env.layerParent = layerParent; env.spec = spec || '';
    env.instanceId = Object.keys(params).length ? pj : undefined;
    const old = { clipOn: R.clipOn, clipX: R.clipX, clipY: R.clipY, clipW: R.clipW, clipH: R.clipH,
      offX: R.offX, offY: R.offY, antialias: R.antialias, paper: R.paper,
      tf: R.tf, style: R.style, saveBase: R.saveBase, depth: R.saves.length };
    R.paper = R.paperDefault;
    // ctx_scope_enter
    R.styleReset(); R.saveBase = R.saves.length; R.tfReset();
    let cx = old.offX + x, cy = old.offY + y, cw = w, ch = h;
    if (old.clipOn) {
      const x0 = Math.max(cx, old.clipX), y0 = Math.max(cy, old.clipY);
      const x1 = Math.min(cx + cw, old.clipX + old.clipW), y1 = Math.min(cy + ch, old.clipY + old.clipH);
      cx = x0; cy = y0; cw = x1 > x0 ? x1 - x0 : 0; ch = y1 > y0 ? y1 - y0 : 0;
    }
    R.clipOn = true; R.clipX = cx; R.clipY = cy; R.clipW = cw; R.clipH = ch;
    R.offX = old.offX + x; R.offY = old.offY + y;
    const oldOrigin = [this.layerOriginX, this.layerOriginY];
    this.layerOriginX = originX; this.layerOriginY = originY;
    const touch = isObj(env.input) && isObj(env.input.touch) ? env.input.touch : null;
    const drag = isObj(env.input) && isObj(env.input.drag) ? env.input.drag : null;
    let ot, od;
    if (touch) {
      ot = [touch.x, touch.y, touch.downX, touch.downY];
      touch.x = roundD((+ot[0] || 0) - R.offX); touch.y = roundD((+ot[1] || 0) - R.offY);
      touch.downX = roundD((+ot[2] || 0) - R.offX); touch.downY = roundD((+ot[3] || 0) - R.offY);
    }
    if (drag) {
      od = [drag.startX, drag.startY, drag.x, drag.y];
      drag.startX = roundD((+od[0] || 0) - R.offX); drag.startY = roundD((+od[1] || 0) - R.offY);
      drag.x = roundD((+od[2] || 0) - R.offX); drag.y = roundD((+od[3] || 0) - R.offY);
    }
    const owner = ownerToken(stateKey);
    let pushed = false;
    if (this.widgetStack.length < MAX_WIDGET_DEPTH) { this.widgetStack.push(owner); pushed = true; }
    let rc = 0;
    if (K.instance(instId, false, this.now())) {
      if (this.callOptional(child, 'init', env) !== 0) rc = -1;
      else K.instInited(instId);
    }
    const can = rc === 0 && this.hasOnInput(child) && this.inputIsLive();
    const gate = K.enter(owner, wantFocus, can);
    if (gate & 1) {
      if (this.callOnInput(child, this.eventsFromEnv('tap'), env, ROLE_CHILD) < 0) rc = -1;
    }
    if (rc === 0 && this.callRender(child, env) !== 0) rc = -1;
    if (K.leave(owner, rc === 0 && can)) {
      if (this.callOnInput(child, this.eventsFromEnv('tap'), env, ROLE_BUBBLE) < 0) rc = -1;
    }
    if (pushed && this.widgetStack.length > 0) this.widgetStack.pop();
    if (touch) { touch.x = ot[0]; touch.y = ot[1]; touch.downX = ot[2]; touch.downY = ot[3]; }
    if (drag) { drag.startX = od[0]; drag.startY = od[1]; drag.x = od[2]; drag.y = od[3]; }
    R.clipOn = old.clipOn; R.clipX = old.clipX; R.clipY = old.clipY; R.clipW = old.clipW; R.clipH = old.clipH;
    R.offX = old.offX; R.offY = old.offY; R.antialias = old.antialias; R.paper = old.paper;
    this.layerOriginX = oldOrigin[0]; this.layerOriginY = oldOrigin[1];
    R.tf = old.tf; R.style = old.style; R.saveBase = old.saveBase; R.saves.length = Math.min(R.saves.length, old.depth);
    for (const k in saved) env[k] = saved[k];
    if (rc !== 0) throw new Error('embedded render failed');
    return undefined;
  }
  resolveChild(spec) { return this.modules.findIndex(spec); }
  // input.c env_input_is_live
  inputIsLive() {
    const i = this.env.input;
    if (!isObj(i)) return false;
    const s = (v) => typeof v === 'string' && v.length > 0;
    if (s(i.hit) || s(i.pressed) || s(i.key) || s(i.text)) return true;
    if (isObj(i.touch) && (i.touch.active === true || i.touch.type === 'cancel')) return true;
    if (isObj(i.swipe) && i.swipe.active === true) return true;
    if (isObj(i.drag) && i.drag.active === true) return true;
    return false;
  }

  // widgets.c js_env_render_icon
  envRenderIcon(spec, o) {
    const R = this.R;
    if (spec == null) return undefined;
    spec = String(spec);
    o = isObj(o) ? o : {};
    const x = intProp(o, 'x', 0), y = intProp(o, 'y', 0), w = intProp(o, 'w', 64), h = intProp(o, 'h', 64);
    if (w <= 0 || h <= 0) return undefined;
    const p = this.modules.findIcon(spec);
    if (!p) return undefined;
    let fn;
    try { fn = this.modules.load(p); } catch (e) { this.dumpException(e); return undefined; }
    if (typeof fn !== 'function') return undefined;
    const r = R.tfRect(x, y, w, h);
    const old = { clipOn: R.clipOn, clipX: R.clipX, clipY: R.clipY, clipW: R.clipW, clipH: R.clipH,
      offX: R.offX, offY: R.offY, tf: R.tf, style: R.style, saveBase: R.saveBase, depth: R.saves.length,
      color: R.color, alpha: R.alpha, lineWidth: R.lineWidth, fontSize: R.fontSize, font: R.activeFont };
    let cx = r[0], cy = r[1], cw = r[2], ch = r[3];
    if (old.clipOn) {
      const x0 = Math.max(cx, old.clipX), y0 = Math.max(cy, old.clipY);
      const x1 = Math.min(cx + cw, old.clipX + old.clipW), y1 = Math.min(cy + ch, old.clipY + old.clipH);
      cx = x0; cy = y0; cw = x1 > x0 ? x1 - x0 : 0; ch = y1 > y0 ? y1 - y0 : 0;
    }
    R.clipOn = true; R.clipX = cx; R.clipY = cy; R.clipW = cw; R.clipH = ch;
    R.offX = r[0]; R.offY = r[1];
    R.styleReset(); R.saveBase = R.saves.length; R.tfReset();
    try { fn(this.ctx, { w: r[2], h: r[3] }); } catch (e) { this.dumpException(e); }
    R.clipOn = old.clipOn; R.clipX = old.clipX; R.clipY = old.clipY; R.clipW = old.clipW; R.clipH = old.clipH;
    R.offX = old.offX; R.offY = old.offY; R.tf = old.tf; R.style = old.style; R.saveBase = old.saveBase;
    R.saves.length = Math.min(R.saves.length, old.depth);
    R.color = old.color; R.alpha = old.alpha; R.lineWidth = old.lineWidth; R.fontSize = old.fontSize; R.activeFont = old.font;
    return undefined;
  }

  // widgets.c js_env_close
  envClose(spec, params) {
    const env = this.env;
    if (spec == null) return;
    let pj = '{}';
    try { pj = JSON.stringify(isObj(params) ? params : {}); } catch {}
    const key = String(spec) + '|' + pj;
    for (const persistent of [true, false]) {
      const store = env[persistent ? '_embeddedState' : '_embeddedRuntimeState'];
      const id = (persistent ? (env._routeId || '') : 'rt') + '>' + key;
      if (this.K.close(id)) {
        const p = this.resolveChild(String(spec));
        if (p) {
          let child; try { child = this.modules.load(p); } catch { child = null; }
          if (child && typeof child.destroy === 'function') {
            // call_child_destroy: the env the child was rendered with.
            const cp = isObj(params) ? params : {};
            const sv = { state: env.state, params: env.params, embedded: env.embedded, spec: env.spec, instanceId: env.instanceId };
            env.spec = String(spec);
            env.instanceId = Object.keys(cp).length ? pj : undefined;
            env.params = cp;
            env.state = isObj(store) && isObj(store[key]) ? store[key] : {};
            env.embedded = true;
            this.callOptional(child, 'destroy', env);
            Object.assign(env, sv);
          }
        }
        this.K.instGone(id, false);
      }
      if (isObj(store)) delete store[key];
    }
    this.instStore.delete(key);
    this.K.stateDirty(ROUTE, this.now());
  }

  // ---- env.layer (layers_env.c js_env_layer): cached page rasters --------------
  envLayer(key, rect, version, fn, opts) {
    const R = this.R;
    if (typeof fn !== 'function') return false;
    key = String(key);
    rect = isObj(rect) ? rect : {};
    const num = (k, d) => { const v = rect[k]; const n = +v; return v === undefined || !Number.isFinite(n) ? d : Math.trunc(n); };
    const x = num('x', 0) + R.offX, y = num('y', 0) + R.offY, w = num('w', this.W), h = num('h', this.H);
    const prefetch = isObj(opts) && !!opts.prefetch;
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > this.W || y + h > this.H) {
      if (prefetch) return false;
      fn(); return true;
    }
    const owner = (this.env.spec || '') + '#' + (this.env.instanceId || '') + '#' + this.stackTop();
    let vj; try { vj = JSON.stringify(version); } catch { vj = undefined; }
    const has = version !== undefined && version !== null && vj !== undefined;
    const vh = has ? fnv32(vj) : 0;
    let pg = this.pages.find(p => p.key === key && p.owner === owner);
    const fresh = !!pg && has && pg.has && pg.vh === vh && pg.w === w && pg.h === h;
    if (pg) { this.pages.splice(this.pages.indexOf(pg), 1); this.pages.push(pg); }
    const copyOut = (px, py) => { const out = new Uint32Array(w * h); for (let j = 0; j < h; j++) out.set(R.base.subarray((py + j) * this.W + px, (py + j) * this.W + px + w), j * w); return out; };
    const copyIn = (buf, px, py) => { for (let j = 0; j < h; j++) R.base.set(buf.subarray(j * w, j * w + w), (py + j) * this.W + px); };
    const getPage = () => {
      if (!pg) {
        if (this.pages.length >= LAYER_PAGES) this.pages.shift();
        pg = { key, owner }; this.pages.push(pg);
      }
      return pg;
    };
    if (prefetch) {
      if (fresh) return false;
      const under = copyOut(x, y);
      const z0 = this.zones.length;
      this.pageDraw(x, y, w, h, fn);
      const p = getPage();
      p.px = copyOut(x, y); p.zones = []; p.zonesKept = false; p.hasChildren = false;
      p.x = x; p.y = y; p.w = w; p.h = h; p.vh = vh; p.has = has;
      copyIn(under, x, y);
      this.zones.length = z0;
      return true;
    }
    if (fresh && pg.zonesKept && !pg.hasChildren && pg.x === x && pg.y === y) {
      copyIn(pg.px, x, y);
      for (const z of pg.zones) if (this.zones.length < MAX_HIT_ZONES) this.zones.push({ ...z });
      return false;
    }
    const z0 = this.zones.length;
    const kids0 = this.childRenders || 0;
    this.pageDraw(x, y, w, h, fn);
    const p = getPage();
    p.px = copyOut(x, y); p.zones = this.zones.slice(z0).map(z => ({ ...z })); p.zonesKept = true;
    p.hasChildren = (this.childRenders || 0) !== kids0;
    p.x = x; p.y = y; p.w = w; p.h = h; p.vh = vh; p.has = has;
    return true;
  }
  pageDraw(x, y, w, h, fn) {
    const R = this.R;
    const old = { clipOn: R.clipOn, clipX: R.clipX, clipY: R.clipY, clipW: R.clipW, clipH: R.clipH, color: R.color,
      alpha: R.alpha, lineWidth: R.lineWidth, fontSize: R.fontSize, antialias: R.antialias, font: R.activeFont,
      tf: { ...R.tf }, depth: R.saves.length, saveBase: R.saveBase };
    let cx = x, cy = y, cw = w, ch = h;
    if (old.clipOn) {
      const x0 = Math.max(cx, old.clipX), y0 = Math.max(cy, old.clipY);
      const x1 = Math.min(cx + cw, old.clipX + old.clipW), y1 = Math.min(cy + ch, old.clipY + old.clipH);
      cx = x0; cy = y0; cw = x1 > x0 ? x1 - x0 : 0; ch = y1 > y0 ? y1 - y0 : 0;
    }
    R.clipOn = true; R.clipX = cx; R.clipY = cy; R.clipW = cw; R.clipH = ch;
    try { fn(); } catch (e) { this.dumpException(e); }
    R.clipOn = old.clipOn; R.clipX = old.clipX; R.clipY = old.clipY; R.clipW = old.clipW; R.clipH = old.clipH;
    R.color = old.color; R.alpha = old.alpha; R.lineWidth = old.lineWidth; R.fontSize = old.fontSize;
    R.antialias = old.antialias; R.activeFont = old.font; R.tf = old.tf; R.saves.length = Math.min(R.saves.length, old.depth);
    R.saveBase = old.saveBase;
  }

  // ---- input objects (input.c) ---------------------------------------------------
  setInput(hit, active, x, y) { this.setInputKind(hit, active, x, y, null); }
  // set_env_input_kind
  setInputKind(hit, active, x, y, type) {
    const env = this.env, input = env.input;
    if (!isObj(input)) return;
    if (!isObj(input.touch)) input.touch = {};
    if (!isObj(input.swipe)) input.swipe = {};
    if (!isObj(input.drag)) input.drag = {};
    const touch = input.touch, swipe = input.swipe, drag = input.drag;
    active = !!active;
    touch.active = active; touch.down = false;
    const cancel = type === 'cancel';
    touch.type = (active || cancel) ? (type || 'tap') : undefined;
    touch.x = x | 0; touch.y = y | 0; touch.downX = x | 0; touch.downY = y | 0;
    touch.gestureId = this.K.gestureId();
    swipe.active = false; swipe.dir = undefined;
    drag.startX = 0; drag.startY = 0; drag.x = 0; drag.y = 0; drag.active = false; drag.ended = false;
    if (cancel) hit = null;
    input.hit = hit ? hit : undefined;
    input.pressed = active && hit ? hit : undefined;
    input.events = undefined;
    const kbd = !!hit && hit.startsWith('kbd:');
    if (kbd && (hit === 'kbd:escape' || hit === 'kbd:hide')) env._keyboardSuppressed = true;
    else if (active && !kbd) env._keyboardSuppressed = false;
    let key, text, code = 0;
    if (kbd) {
      const k = hit.slice(4);
      if (k === 'space') { text = ' '; code = 62; }
      else if (KBD_KEYS[k]) { key = KBD_KEYS[k][0]; code = KBD_KEYS[k][1] || 0; }
      else if (KBD_NONE.has(k)) { /* nothing */ }
      else if (k.startsWith('ctrl-') && k.length > 5) key = 'Control';
      else if (k) {
        text = k;
        if (k.length === 1 && k >= 'a' && k <= 'z') code = 29 + k.charCodeAt(0) - 97;
        else if (k.length === 1 && k >= 'A' && k <= 'Z') code = 29 + k.charCodeAt(0) - 65;
      }
    }
    const kev = kbd ? this.keyEvent : null;
    let rawCode = code, rawText = text;
    if (kev) {
      key = kev.key || undefined; text = kev.text || undefined;
      rawText = kev.rawText || text; code = kev.keyCode | 0; rawCode = kev.rawKeyCode | 0;
    }
    input.key = key; input.text = text; input.rawText = rawText;
    input.keyCode = code ? code : undefined; input.rawKeyCode = rawCode ? rawCode : undefined;
    input.sym = !!(kev && kev.sym); input.alt = !!(kev && kev.alt); input.ctrl = !!(kev && kev.ctrl);
    input.command = !!(kev && kev.command);
    input.altLatched = false; input.symLatched = false; input.ctrlLatched = false; input.commandLatched = false;
    if (kbd) { touch.active = false; touch.type = undefined; }
  }
  // set_env_swipe_input
  setSwipe(dir, sx, sy, ex, ey) {
    const env = this.env;
    this.setInput(null, 1, ex, ey);
    const t = env.input.touch;
    t.type = 'swipe'; t.startX = sx; t.startY = sy;
    env.input.swipe = Object.assign(env.input.swipe || {}, { active: true, dir: dir || '', startX: sx, startY: sy,
      x: ex, y: ey, dx: ex - sx, dy: ey - sy });
    if (dir === 'down' && env._keyboardRendered) { env._keyboardSuppressed = true; env.keyboardVisible = false; }
  }
  // set_env_drag_input
  setDrag(sx, sy, x, y, active, ended, pressed) {
    const env = this.env, input = env.input;
    const t = input.touch;
    t.active = false; t.down = !!active; t.type = undefined; t.x = x; t.y = y; t.downX = sx; t.downY = sy;
    t.gestureId = this.K.gestureId();
    input.swipe.active = false; input.swipe.dir = undefined;
    Object.assign(input.drag, { startX: sx, startY: sy, x, y, active: !!active, ended: !!ended });
    input.hit = undefined; input.pressed = pressed || undefined; input.events = undefined;
    input.key = undefined; input.text = undefined; input.rawText = undefined; input.keyCode = undefined; input.rawKeyCode = undefined;
    input.sym = false; input.alt = false; input.ctrl = false; input.command = false;
    input.altLatched = false; input.symLatched = false; input.ctrlLatched = false; input.commandLatched = false;
    env._keyboardSuppressed = false;
  }
  // set_env_press_feedback_input
  setPress(x, y, hit) {
    const input = this.env.input, t = input.touch;
    t.active = false; t.down = true; t.type = undefined; t.x = x; t.y = y; t.downX = x; t.downY = y;
    t.gestureId = this.K.gestureId();
    Object.assign(input.drag, { startX: x, startY: y, x, y, active: false, ended: false });
    input.hit = undefined; input.pressed = hit || undefined;
    input.key = undefined; input.text = undefined; input.rawText = undefined; input.keyCode = undefined; input.rawKeyCode = undefined;
  }
  // js_input_event_from_env
  eventFromEnv(kind) {
    const i = this.env.input;
    const pick = (src, names) => { const o = {}; if (!isObj(src)) return o; for (const n of names) if (n in src) o[n] = src[n]; return o; };
    const ev = { kind };
    for (const n of ['hit', 'pressed', 'key', 'text', 'rawText', 'keyCode', 'rawKeyCode', 'sym', 'alt', 'ctrl', 'command',
                     'altLatched', 'symLatched', 'ctrlLatched', 'commandLatched']) ev[n] = i[n];
    ev.touch = pick(i.touch, ['active', 'down', 'type', 'x', 'y', 'downX', 'downY', 'startX', 'startY', 'gestureId']);
    ev.swipe = pick(i.swipe, ['active', 'dir', 'startX', 'startY', 'x', 'y', 'dx', 'dy']);
    ev.drag = pick(i.drag, ['startX', 'startY', 'x', 'y', 'active', 'ended']);
    if (i.pinch !== undefined) ev.pinch = i.pinch;
    return ev;
  }
  eventsFromEnv(kind) { const a = [this.eventFromEnv(kind)]; this.env.input.events = a; return a; }

  // ---- zones (input.c) -----------------------------------------------------------
  zoneAt(x, y) {
    const lh = this.L.hit(x, y);          // a retained layer with a hit id is above every zone
    if (lh) return { id: lh.hit, owner: lh.owner };
    for (let i = this.zones.length - 1; i >= 0; i--) {
      const z = this.zones[i];
      if (z.w <= 0 || z.h <= 0 || !z.id) continue;
      if (x >= z.x && y >= z.y && x < z.x + z.w && y < z.y + z.h) return z;
    }
    return null;
  }
  ownerForId(id) { for (let i = this.zones.length - 1; i >= 0; i--) if (this.zones[i].id === id) return this.zones[i].owner; return null; }
  targetAt(x, y) { const z = this.zoneAt(x, y); return { hit: z ? z.id : '', owner: z ? z.owner : '', valid: true }; }
  eventOwner(hit, x, y, target) {
    if (target && target.valid) return target.owner;
    if (!hit) return null;
    let owner = null;
    if (x || y) { const z = this.zoneAt(x, y); owner = z ? z.owner : null; }
    if (owner == null) owner = this.ownerForId(hit);
    return owner;
  }
  kernelBegin(kind, hit, active, x, y, target) {           // begin_input_dispatch
    this.K.begin();
    this.K.event(kind || 'tap', hit || null, null, !!active, this.eventOwner(hit, x, y, target));
  }

  // ---- navigation (widgets.c) ------------------------------------------------------
  applyDefaultBack() {
    const d = this.K.back();
    if (d === 1) this.K.navRequest('pop', null, null);
    return this.handleNav();
  }
  handleNav() {
    let changed = 0;
    for (;;) {
      const n = this.K.navNext(this.routeStack.length + 1);
      if (!n) break;
      // The screen on display becomes the outgoing half of a page slide
      // (layers_nav_transition); the route change renders the incoming one.
      const sliding = !!n.ok && typeof n.slide === 'number' && (n.slide | 0) !== 0 && !changed && this.L.navTransition(n.slide | 0);
      if (n.op === 'pop') {
        if (!n.ok || !this.routeStack.length) continue;
        const prev = this.routeStack.pop();
        if (this.switchRoute(prev.path, prev.spec, prev.paramsJson, 'pop', prev.stateFile)) {
          changed++;
          if (sliding) this.renderFrame();
        }
      } else if (n.op === 'push') {
        if (!n.ok) { if (n.why) this.log('nav_refused=' + n.why + ' spec=' + (n.spec || '')); continue; }
        if (this.routeStack.length >= MAX_ROUTE_STACK) continue;
        let spec = n.spec, path = this.resolveChild(spec);
        if (!path) { this.log('route_missing=' + spec); spec = FALLBACK_SPEC; path = this.resolveChild(spec); if (!path) continue; }
        const prev = { spec: this.activeSpec, path: this.activePath, paramsJson: this.activeParams,
                       stateFile: this.env._stateFile };
        if (this.switchRoute(path, spec, n.params || '{}', 'cover')) {
          this.routeStack.push(prev);
          this.renderFrame();
          changed++;
        }
      }
    }
    return changed;
  }
  // widgets.c switch_route
  switchRoute(path, spec, paramsJson, how, stateFile) {
    const env = this.env, K = this.K;
    K.navigated();
    let mod;
    try { mod = this.modules.load(path); } catch (e) { this.dumpException(e); return false; }
    if (K.stateFlush(ROUTE)) this.saveState();
    const cur = env._routeId || '';
    if (K.screenLeave(cur, how, hasParams(this.activeParams))) {
      this.callOptional(this.mod, 'destroy', env);
      K.instGone(cur, true);
      this.parked.delete(cur);
    } else {
      this.parked.set(cur, this.timerOnce ? 0 : this.timerMs);
    }
    const next = routeId(spec, paramsJson);
    // state.c state_path_for_route with no host state_file hook (Kindle, iOS):
    // the first route keeps --state, every pushed route one file per spec,
    // so two parameterized pushes of one spec share their saved state.
    const file = stateFile || 'spec:' + (spec || '');
    const st = this.stateStore.get(file);
    env.spec = spec || '';
    env.state = st ? JSON.parse(st.state) : {};
    env._embeddedState = st ? JSON.parse(st.children) : {};
    env.params = (() => { try { const p = JSON.parse(paramsJson || '{}'); return isObj(p) ? p : {}; } catch { return {}; } })();
    env._routeId = next;
    env._stateFile = file;
    this.mod = mod; this.activeSpec = spec; this.activePath = path; this.activeParams = paramsJson || '{}';
    this.setInput(null, 0, 0, 0);
    this.timerMs = 0; this.timerOnce = false;
    if (K.instance(next, false, this.now())) {
      if (this.callOptional(mod, 'init', env) === 0) K.instInited(next);
    } else {
      this.timerMs = this.parked.get(next) || 0;
    }
    K.stateDirty(ROUTE, this.now());
    return true;
  }

  // ---- dispatch (input.c) ------------------------------------------------------------
  // dispatch_hit_input_kind (render_cleanup = 1)
  dispatchHit(hit, active, x, y, target, type) {
    type = type || 'tap';
    const K = this.K;
    this.kernelBegin(type, hit, active, x, y, target);
    const skip = K.skipTop();
    this.captureKbd(hit, active, x, y, type);
    this.setInputKind(hit || null, active, x, y, type);
    if (this.hasOnInput(this.mod) && !skip) {
      const events = this.eventsFromEnv(type);
      if (this.callOnInput(this.mod, events, this.env, ROLE_TOP) < 0) { this.setInput(null, 0, 0, 0); return -1; }
      let need = this.lastRender;
      if (this.applyDefaultBack() > 0) need = true;
      if (!need && this.pendingKbd) need = true;
      if (!need && K.needFrame()) need = true;
      if (!need) { this.setInput(null, 0, 0, 0); return 0; }
      this.renderPersist();
      this.setInput(null, 0, 0, 0);
      return 0;
    }
    const d = K.back();
    if (d === 1) { K.navRequest('pop', null, null); this.handleNav(); }
    this.renderFrame();
    const nav = this.handleNav();
    this.setInput(null, 0, 0, 0);
    if (nav > 0) this.renderFrame();
    this.persistIfDue();
    return 0;
  }
  // deliver_env_input
  deliver(kind) {
    if (this.hasOnInput(this.mod)) {
      const events = this.eventsFromEnv(kind);
      if (this.callOnInput(this.mod, events, this.env, ROLE_TOP) < 0) { this.setInput(null, 0, 0, 0); return -1; }
      let need = this.lastRender;
      if (this.handleNav() > 0) need = true;
      if (!need && this.K.needFrame()) need = true;
      if (!need) { this.setInput(null, 0, 0, 0); return 0; }
      const rc = this.renderFrame();
      this.setInput(null, 0, 0, 0);
      return rc;
    }
    this.renderFrame();
    this.handleNav();
    this.setInput(null, 0, 0, 0);
    return 0;
  }
  // dispatch_touch_swipe
  dispatchSwipe(dir, sx, sy, ex, ey, target) {
    this.kernelBegin('swipe', null, 1, sx, sy, target);
    this.setSwipe(dir, sx, sy, ex, ey);
    this.deliver('swipe');
    this.setInput(null, 0, 0, 0);
    this.renderPersist();
  }
  // dispatch_touch_drag
  dispatchDrag(sx, sy, x, y, ended, target) {
    const pressed = target && target.hit ? target.hit : null;
    this.kernelBegin(ended ? 'dragend' : 'drag', null, 1, x, y, target);
    this.setDrag(sx, sy, x, y, !ended, ended, pressed);
    return this.deliver('drag');
  }
  // dispatch_synthetic_swipe
  syntheticSwipe(dir) {
    const W = this.W, H = this.H, mx = Math.trunc(W / 4), my = Math.trunc(H / 4), cx = Math.trunc(W / 2), cy = Math.trunc(H / 2);
    let sx = cx, sy = cy, ex = cx, ey = cy;
    if (dir === 'left') { sx = W - mx; ex = mx; }
    else if (dir === 'right') { sx = mx; ex = W - mx; }
    else if (dir === 'up') { sy = H - my; ey = my; }
    else if (dir === 'down') { sy = my; ey = H - my; }
    else return -1;
    this.dispatchSwipe(dir, sx, sy, ex, ey, this.targetAt(sx, sy));
    return 0;
  }
  // dispatch_input_batch (render_cleanup = 1): the live touch path.
  // items: [{kind:'tap'|'hold'|'swipe'|'drag'|'dragend', hit, x, y, active, dir, sx, sy, target, pressed}]
  dispatchBatch(items) {
    if (!items.length) return 0;
    if (!this.hasOnInput(this.mod)) return 0;
    const K = this.K;
    K.begin();
    for (const ev of items) {
      const touchLive = ev.active || ev.kind === 'swipe' || ev.kind === 'drag' || ev.kind === 'dragend';
      K.event(ev.kind, ev.hit || null, null, !!touchLive, this.eventOwner(ev.hit, ev.x, ev.y, ev.target));
    }
    const skip = K.skipTop();
    for (const ev of items) this.captureKbd(ev.hit, ev.active, ev.x, ev.y, ev.kind);
    const events = [];
    for (const ev of items) {
      if (ev.kind === 'swipe') this.setSwipe(ev.dir, ev.sx, ev.sy, ev.x, ev.y);
      else if (ev.kind === 'drag' || ev.kind === 'dragend') this.setDrag(ev.sx, ev.sy, ev.x, ev.y, ev.kind === 'drag', ev.kind === 'dragend', ev.pressed);
      else this.setInputKind(ev.hit || null, ev.active, ev.x, ev.y, ev.kind);
      events.push(this.eventFromEnv(ev.kind));
    }
    this.env.input.events = events;
    let need = false;
    if (skip) need = true;
    else {
      if (this.callOnInput(this.mod, events, this.env, ROLE_TOP) < 0) { this.setInput(null, 0, 0, 0); return -1; }
      need = this.lastRender;
    }
    if (this.applyDefaultBack() > 0) need = true;
    if (!need && this.pendingKbd) need = true;
    if (!need && K.needFrame()) need = true;
    if (!need) { this.setInput(null, 0, 0, 0); return 0; }
    this.renderPersist();
    this.setInput(null, 0, 0, 0);
    return 0;
  }

  // ---- timers on a clock --------------------------------------------------------------
  armTimer() { this.nextTimer = this.timerMs > 0 ? this.now() + this.timerMs : 0; }   // tl_arm_timer
  tick() {                                          // tl_tick
    this.drainJobs();
    if (this.nextTimer > 0 && this.now() >= this.nextTimer) this.pendingRender = true;
    let wait = this.L.waitMs();
    if (this.pendingRender) { this.pendingRender = false; this.tlRender(); wait = this.L.waitMs(); }
    if (wait === 0 && this.L.frame()) this.present();
  }
  tlRender() { this.setInput(null, 0, 0, 0); this.renderPersist(); this.armTimer(); }

  // ---- the conformance timeline (kindle.c run_timeline) -------------------------------
  // Synchronous on the virtual clock. Returns {frames: [dataURL per event] | null}.
  runTimeline(tl, onEvent) {
    const dt = Math.max(1, (tl.clock && tl.clock.dt) | 0 || 16);
    const step = () => { this.vnow += dt; this.tick(); };
    const advanceTo = (target) => {
      let now = this.vnow;
      while (now < target) { now = now + dt < target ? now + dt : target; this.vnow = now; this.tick(); }
    };
    this.mark('open');
    this.tlRender();
    this.tick();
    const events = Array.isArray(tl.events) ? tl.events : [];
    for (let i = 0; i < events.length; i++) {
      const ev = events[i] || {};
      advanceTo(ev.t !== undefined ? (+ev.t | 0) : this.vnow);
      this.mark('e' + i);
      this.tlEvent(ev, step);
      this.armTimer();
      this.tick();
      if (onEvent) onEvent(i);
    }
    this.mark('end');
  }
  tlEvent(ev, step) {
    if (ev.tap !== undefined) {
      const seq = String(ev.tap);
      const sep = seq.indexOf(';') >= 0 ? ';' : ',';
      for (const s of seq.split(sep)) if (s) this.hitSeqStep(s);
    } else if (ev.tapAt !== undefined) {
      this.hitSeqStep((ev.tapAt[0] | 0) + ',' + (ev.tapAt[1] | 0));
    } else if (ev.key !== undefined) {
      const k = String(ev.key);
      this.dispatchHit('kbd:' + (TL_KEYS[k] || k), 0, 0, 0, null, 'tap');
    } else if (ev.swipe !== undefined) {
      this.syntheticSwipe(String(ev.swipe));
    } else if (ev.drag !== undefined) {
      const d = ev.drag, n = ev.steps !== undefined ? Math.max(1, ev.steps | 0) : 8;
      const end = ev.dragEnd === undefined ? true : !!ev.dragEnd;
      const sx = d[0] | 0, sy = d[1] | 0, ex = d[2] | 0, ey = d[3] | 0;
      const target = this.targetAt(sx, sy);
      for (let i = 1; i <= n; i++) {
        this.dispatchDrag(sx, sy, sx + Math.trunc((ex - sx) * i / n), sy + Math.trunc((ey - sy) * i / n), 0, target);
        step();
      }
      if (end) this.dispatchDrag(sx, sy, ex, ey, 1, target);
    } else if (ev.settle) {
      const max = ev.settleMax !== undefined ? ev.settleMax | 0 : 5000;
      // kindle.c tl_event: always one step (a due timer fires in it), then
      // more while a render is queued or the layers are busy.
      const t0 = this.vnow;
      while (this.vnow - t0 < max) { step(); if (!this.pendingRender && this.L.waitMs() < 0) break; }
    }
  }
  hitSeqStep(s) {                                  // dispatch_hit_seq_step
    const m = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(s);
    if (m) {
      const px = +m[1], py = +m[2];
      this.setInput(null, 0, 0, 0);
      this.renderFrame();
      const t = this.targetAt(px, py);
      return this.dispatchHit(t.hit || null, 1, px, py, t, 'tap');
    }
    return this.dispatchHit(s, 0, 0, 0, null, 'tap');
  }

  // timeline-state.json (kindle.c tl_dump_state) + files.written
  dumpState() {
    this.saveState();
    const env = this.env, children = {};
    for (const k of Object.keys(env._embeddedState || {})) if (!k.startsWith('input.keyboard@')) children[k] = env._embeddedState[k];
    return { state: env.state, children, cacheShared: env._cacheShared, route: this.routeSession || null,
             files: { written: [...this.written].sort() } };
  }

  // ---- the live loop (kindle.c interactive touch path) ----------------------------------
  startLive() {
    this.tlRender();
    this.scheduleTimer();
  }
  scheduleTimer() {
    clearTimeout(this.liveTimer);
    this.armTimer();
    if (this.nextTimer > 0) this.liveTimer = setTimeout(() => this.liveTick(), Math.max(0, this.nextTimer - this.now()));
    this.scheduleLayerFrame();
  }
  // A layer frame (an animation, a page settling) is composed without JS:
  // on the next animation frame on VSYNC, after the INK frame gap on INK.
  scheduleLayerFrame() {
    if (this.virtual || this.layerFrameQueued) return;
    const wait = this.L.waitMs();
    if (wait < 0 && !this.pendingRender) return;
    this.layerFrameQueued = true;
    const run = () => { this.layerFrameQueued = false; this.liveTick(); };
    if (wait > 0) setTimeout(run, wait);
    else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 16);
  }
  liveTick() {
    this.drainJobs();
    if (this.nextTimer > 0 && this.now() >= this.nextTimer) this.pendingRender = true;
    let wait = this.L.waitMs();
    if (this.pendingRender) { this.pendingRender = false; this.tlRender(); wait = this.L.waitMs(); }
    if (wait === 0 && this.L.frame()) this.present();
    this.scheduleTimer();
  }
  afterInput() { this.persistIfDue(); this.scheduleTimer(); }
  touchDown(x, y) {
    this.g = { sx: x, sy: y, x, y, target: this.targetAt(x, y) };
    this.K.touch(0, x, y, this.now(), this.g.target.hit || null);
    this.kernelBegin('press', this.g.target.hit || null, 1, x, y, this.g.target);
    this.setPress(x, y, this.g.target.hit || null);
    this.renderFrame();          // press feedback
    this.setInput(null, 0, 0, 0);
    this.afterInput();
  }
  touchMove(x, y) {
    const g = this.g; if (!g) return;
    g.x = x; g.y = y;
    const bits = this.K.touch(1, x, y, this.now());
    if (bits & 1) {
      if (this.hasOnInput(this.mod)) {
        this.dispatchBatch([{ kind: 'drag', sx: g.sx, sy: g.sy, x, y, active: 1, pressed: g.target.hit || null, target: g.target }]);
      } else this.dispatchDrag(g.sx, g.sy, x, y, 0, g.target);
      this.afterInput();
    }
  }
  touchUp(x, y) {
    const g = this.g; if (!g) return;
    this.g = null;
    if (x === undefined) { x = g.x; y = g.y; }
    const code = this.K.touch(2, x, y, this.now());
    const kind = code & 15, dir = ['left', 'right', 'up', 'down'][(code >> 4) & 3];
    const batch = this.hasOnInput(this.mod);
    if (kind === 4) {
      if (batch) this.dispatchBatch([{ kind: 'swipe', dir, sx: g.sx, sy: g.sy, x, y, active: 1, target: g.target }]);
      else this.dispatchSwipe(dir, g.sx, g.sy, x, y, g.target);
    } else if (kind === 1 || kind === 2) {
      let target = g.target;
      if (code & 256) {
        const now = this.targetAt(g.sx, g.sy);
        if (now.hit !== target.hit) target = now;
      }
      const k = kind === 2 ? 'hold' : 'tap';
      if (batch) this.dispatchBatch([{ kind: k, hit: target.hit || null, x: g.sx, y: g.sy, active: 1, target }]);
      else this.dispatchHit(target.hit || null, 1, g.sx, g.sy, target, k);
    } else if (kind === 3) {
      if (batch) this.dispatchBatch([{ kind: 'dragend', sx: g.sx, sy: g.sy, x, y, active: 1, pressed: g.target.hit || null, target: g.target }]);
      else this.dispatchDrag(g.sx, g.sy, x, y, 1, g.target);
    } else {
      this.setInput(null, 0, 0, 0);
      this.renderPersist();
    }
    this.afterInput();
  }
  touchCancel() {
    if (!this.g) return;
    const g = this.g; this.g = null;
    this.K.touch(3);
    this.dispatchHit(g.target.hit || null, 0, g.x, g.y, g.target, 'cancel');
    this.afterInput();
  }
  // A DOM key, delivered like Android dispatch_key: a key-event description
  // plus the kbd:<name> hit, through dispatch_hit_input_kind.
  key(e) {
    const MAP = { Escape: 'escape', Enter: 'enter', Backspace: 'backspace', ArrowLeft: 'left', ArrowRight: 'right',
      ArrowUp: 'up', ArrowDown: 'down', Tab: e.shiftKey ? 'backtab' : 'tab', PageUp: 'pageup', PageDown: 'pagedown',
      Home: 'home', End: 'end', Delete: 'delete', ' ': 'space' };
    let name = MAP[e.key];
    let text;
    if (!name) {
      if (e.key.length === 0 || (e.key.length > 1 && !/^[^\x00-\x7f]/.test(e.key))) return false;
      name = e.key; text = e.key;
    }
    const k = KBD_KEYS[name];
    const code = name === 'space' ? 62 : k ? (k[1] || 0) : (text && /^[a-zA-Z]$/.test(text) ? 29 + text.toLowerCase().charCodeAt(0) - 97 : 0);
    // Android: a printable key's name is its character ("a"), Enter etc. by name.
    this.keyEvent = { key: k ? k[0] : (name === 'space' ? ' ' : text), text: name === 'space' ? ' ' : (e.ctrlKey || e.metaKey ? undefined : text),
      rawText: name === 'space' ? ' ' : text, keyCode: code, rawKeyCode: code,
      alt: e.altKey, ctrl: e.ctrlKey, command: e.metaKey, sym: false };
    try { this.dispatchHit('kbd:' + name, 0, 0, 0, null, 'tap'); }
    finally { this.keyEvent = null; }
    this.afterInput();
    return true;
  }

  pngDataUrl() {
    const c = new OffscreenCanvas(this.W, this.H);
    c.getContext('2d').putImageData(this.R.image, 0, 0);
    return c;
  }
}
