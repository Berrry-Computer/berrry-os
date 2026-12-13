// env.layers for the web host: a port of engine/layers_env.c. The bindings
// (same names, arities, defaults and coordinate rules as the C engine), the
// card painter (layer_surface.h over the web Raster), and the frame hooks
// runtime.c and the Kindle runner call: frameBegin/frameEnd around every JS
// frame, waitMs/frame for frames composed without JS (an animation tick, a
// swipe settling), the nav slide and the layer hit test.
//
// The compositor is the software one (layer_cpu.c, in layers.js): it writes
// the Raster's own pixels, which the canvas presents, so a page slide or a
// card animation is plain ImageData on the canvas.
//
// env.layers.gl records into the engine's command ring as layers_env.c does;
// the WebGL2 executor (gl.js) runs it when the host has one (appGl), else
// nothing drains it, as on the C runner. Not here: the
// native touch tracker (swipeArm/swipeResult/track*: the C runner has none
// either, so both sides answer the same).

import { LayerEngine, EASE, MASK, METRIC, ICON, FIELD_NAMES, MAX_LAYERS, FIELD_COUNT, PATCH_CAPACITY,
         GL_COMMAND_CAP, GL_UNIFORM_FLOAT_CAP, GL_OP, GL_MODE, GL_CAP, GL_BLEND, GL_TEXTURE_UNITS } from './layers.js';
import { setStraightAlpha, paperColor } from './ctx.js';

const f = Math.fround;
const VCLOCK_BASE_MS = 10000000;          // trace.c: monotonic_ms() under the virtual clock
const isObj = (v) => v !== null && typeof v === 'object';
// obj_num / arg_num: a JS number, else the default (strings are not numbers).
const onum = (o, k, d) => { const v = isObj(o) ? o[k] : undefined; return typeof v === 'number' ? v : d; };
const has = (o, k) => isObj(o) && typeof o[k] === 'number';
const anum = (a, i, d) => (i < a.length && typeof a[i] === 'number' ? a[i] : d);
const ci = (v) => (Number.isFinite(v) ? Math.trunc(v) : 0);              // (int) of a double
// dup_cstring: undefined/null -> null, else the string.
const ostr = (o, k) => { const v = isObj(o) ? o[k] : undefined; return v === undefined || v === null ? null : String(v); };
const astr = (a, i) => (i < a.length && a[i] !== undefined && a[i] !== null ? String(a[i]) : null);
const clampDir = (d) => { const v = ci(d); return v < -1 ? -1 : v > 1 ? 1 : v; };
const metricOf = (s) => (s === 'fps' ? METRIC.FPS : s === 'perf' ? METRIC.PERF : METRIC.NONE);
const iconOf = (s) => (s === 'chevron_left' ? ICON.CHEVRON_LEFT : s === 'chevron_right' ? ICON.CHEVRON_RIGHT : ICON.NONE);
const filterOf = (s) => (s === 'blur' ? 1 : 0);

// typed_bytes -> 0xAABBGGRR words (the engine's pixel order, little-endian).
function toWords(ta) {
  if (!ArrayBuffer.isView(ta)) return null;
  const n = ta.byteLength >>> 2;
  if (ta.byteOffset % 4 === 0) return new Uint32Array(ta.buffer, ta.byteOffset, n);
  return new Uint32Array(new Uint8Array(ta.buffer, ta.byteOffset, n * 4).slice().buffer);
}

export class LayersHost {
  constructor(host) {
    this.h = host;
    this.e = null;
    this.inFrame = false;
    this.lastFrameMs = 0;
    this.inkMs = 100;
    this.bgSent = null; this.bgLayers = null;
    this.kbdTex = 0;
    this.kbd = null;                          // r->kbd_overlay (valid when set)
  }

  mono() { const h = this.h; return h.virtual ? VCLOCK_BASE_MS + h.vnow : h.now(); }
  cadence() {                                // berrry_layers_cadence
    const c = this.h.o.cadence;
    if (c === 'ink' || c === 'vsync') return c;
    return this.h.W === 600 && this.h.H === 800 ? 'ink' : 'vsync';
  }
  fb() { const R = this.h.R; return { pixels: R.base, w: R.width, h: R.height }; }
  sync() { if (this.e) { const R = this.h.R; this.e.fb.pixels = R.base; this.e.fb.w = R.width; this.e.fb.h = R.height; } }

  // layers_get: the engine, created on first use.
  get() {
    if (this.e) { this.sync(); return this.e; }
    const h = this.h;
    const e = new LayerEngine(this.fb(), { card: (t, l) => this.paintCard(t, l) });
    e.setCadence(this.cadence());
    e.setBackground(paperColor(h.paperDefault, 0xffffffff));
    e.inkMinFrameMs = this.inkMs;
    e.setAppGL(this.appGL());
    this.e = e;
    if (this.inFrame) e.beginRender();
    return e;
  }
  appGL() { const x = this.h.o.appGL; return x && x.ready() ? x : null; }
  reset() { this.e = null; this.bgLayers = null; this.kbdTex = 0; }

  // LAYER_OX/OY: widget-local -> layer space.
  ox() { return this.h.R.offX - (this.h.layerOriginX || 0); }
  oy() { return this.h.R.offY - (this.h.layerOriginY || 0); }
  owner() { return this.h.stackTop(); }

  // ---- surface: draw into a texture with the Raster (target_push/pop) ----
  withTarget(pixels, w, h, fn) {
    const R = this.h.R;
    const t = { base: R.base, width: R.width, height: R.height, clipOn: R.clipOn, clipX: R.clipX, clipY: R.clipY,
                clipW: R.clipW, clipH: R.clipH, alpha: R.alpha };
    R.base = pixels; R.width = w; R.height = h;
    R.clipOn = false; R.alpha = 1;
    const straight = setStraightAlpha(true);
    try { return fn(); }
    finally {
      R.base = t.base; R.width = t.width; R.height = t.height;
      R.clipOn = t.clipOn; R.clipX = t.clipX; R.clipY = t.clipY; R.clipW = t.clipW; R.clipH = t.clipH;
      R.alpha = t.alpha;
      setStraightAlpha(straight);
    }
  }
  // raster.c fill_polygon (integer points, the chevron).
  fillPolygonInt(pts, n, color) {
    const R = this.h.R;
    let minY = pts[1], maxY = pts[1];
    for (let i = 1; i < n; i++) { const y = pts[i * 2 + 1]; if (y < minY) minY = y; if (y > maxY) maxY = y; }
    if (minY < 0) minY = 0;
    if (maxY >= R.height) maxY = R.height - 1;
    for (let y = minY; y <= maxY; y++) {
      const nodes = [];
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const yi = pts[i * 2 + 1], yj = pts[j * 2 + 1], xi = pts[i * 2], xj = pts[j * 2];
        if ((yi < y && yj >= y) || (yj < y && yi >= y)) nodes.push(xi + Math.trunc((y - yi) * (xj - xi) / ((yj - yi) || 1)));
      }
      nodes.sort((a, b) => a - b);
      for (let i = 0; i + 1 < nodes.length; i += 2) R.fillRect(nodes[i], y, nodes[i + 1] - nodes[i] + 1, 1, color);
    }
  }
  // layer_model.c fill_chevron
  chevron(w, h, right, color) {
    const R = this.h.R;
    const cx = Math.trunc(w / 2), cy = Math.trunc(h / 2);
    const s = w < h ? w : h, r = Math.trunc(s / 2);
    let lw = Math.round(f(s / 12)); if (lw < 2) lw = 2;
    const ihw = f(lw / 2);
    const vy = Math.floor(f(r * f(0.8))), hx = Math.floor(f(r * f(0.45)));
    const x1 = cx + hx, y1 = cy - vy, x2 = cx - hx, y2 = cy;
    const dx = f(x2 - x1), dy = f(y2 - y1);
    let len = f(Math.sqrt(f(f(dx * dx) + f(dy * dy)))); if (len < 1) len = 1;
    const nx = f(f(f(-dy) / len) * ihw), ny = f(f(dx / len) * ihw);
    const rnd = (v) => Math.round(f(v)) - (f(v) < 0 && f(v) % 1 === -0.5 ? 1 : 0);   // roundf: half away from zero
    const q = [rnd(x1 + nx), rnd(y1 + ny), rnd(x2 + nx), rnd(y2 + ny), rnd(x2 - nx), rnd(y2 - ny), rnd(x1 - nx), rnd(y1 - ny)];
    const top = [], bottom = [];
    for (let i = 0; i < 4; i++) {
      const x = q[i * 2], y = q[i * 2 + 1];
      top.push(right ? 2 * cx - x : x, y);
      bottom.push(right ? 2 * cx - x : x, 2 * cy - y);
    }
    this.fillPolygonInt(top, 4, color);
    this.fillPolygonInt(bottom, 4, color);
    R.fillCircle(cx + (right ? hx : -hx), cy, Math.ceil(ihw), color);
  }
  // layer_model.c rebuild_texture's drawing half.
  paintCard(t, l) {
    const R = this.h.R;
    this.withTarget(t.pixels, l.w, l.h, () => {
      if (l.icon === ICON.CHEVRON_LEFT || l.icon === ICON.CHEVRON_RIGHT) {
        this.chevron(l.w, l.h, l.icon === ICON.CHEVRON_RIGHT, l.labelColor);
      } else {
        let r = l.radius;
        if (r < 0) r = 0;
        if (r * 2 > l.w) r = Math.trunc(l.w / 2);
        if (r * 2 > l.h) r = Math.trunc(l.h / 2);
        R.fillRoundRect(0, 0, l.w, l.h, r, l.border);
        if (l.w > 6 && l.h > 6) R.fillRoundRect(3, 3, l.w - 6, l.h - 6, r > 3 ? r - 3 : 0, l.fill);
      }
      if (!l.icon && l.label) {
        const size = R.fontSize, font = R.activeFont;
        R.fontSize = Math.trunc(l.fontSize + 0.5); R.activeFont = 'regular';
        const mw = R.textWidth(l.label), mh = R.textHeight();
        R.drawText(Math.trunc((l.w - mw) / 2), Math.trunc((l.h - mh) / 2), l.label, l.labelColor);
        R.fontSize = size; R.activeFont = font;
      }
    });
  }

  // obj_color: a number is packed 0xAABBGGRR, a string a CSS color.
  color(o, k, fallback) {
    const R = this.h.R;
    const v = isObj(o) ? o[k] : undefined;
    if (typeof v === 'number') return Number.isFinite(v) ? (Math.trunc(v) >>> 0) : 0;
    if (typeof v === 'string') {
      let c = paperColor(R.paper, R.colorParse(v));
      if (v === 'transparent' || v === 'none') c = 0;
      else if (v[0] === '#' && v.length === 9 && /^[0-9a-fA-F]{2}/.test(v.slice(7))) c = ((c & 0x00ffffff) | (parseInt(v.slice(7, 9), 16) << 24)) >>> 0;
      return c >>> 0;
    }
    return paperColor(R.paper, R.colorParse(fallback)) >>> 0;
  }

  // ---- env.layers (install_env_layers) ----
  install(env) {
    const L = this, H = this.h;
    const fns = {
      buffer() {
        const e = L.get();
        const fields = {};
        FIELD_NAMES.forEach((n, i) => { fields[n] = i; });
        return { patches: e.patchWords, present: e.presentFields, control: e.sharedControl,
                 capacity: MAX_LAYERS, fieldCount: FIELD_COUNT, patchCapacity: PATCH_CAPACITY, fields };
      },
      slot(key) {
        const e = L.get();
        if (arguments.length < 1) return -1;
        const k = astr(arguments, 0);
        return k != null ? e.slot(L.owner(), k) : -1;
      },
      commit(head) {
        const e = L.get();
        const h = typeof head === 'number' ? (ci(head) >>> 0) : e.sharedControl[0];
        e.sharedControl[0] = h;
        return e.commit(h);
      },
      configure(key, o) {
        const e = L.get();
        if (arguments.length < 2 || !isObj(o)) return false;
        const k = astr(arguments, 0);
        const c = { parentKey: ostr(o, 'parent'), parentOwner: ostr(o, 'parentOwner'),
                    anchorX: f(onum(o, 'anchorX', 0.5)), anchorY: f(onum(o, 'anchorY', 0.5)), matrix: null, clip: null };
        if (isObj(o.matrix)) { c.matrix = []; for (let i = 0; i < 16; i++) c.matrix.push(f(+o.matrix[i] || 0)); }
        if (isObj(o.clip)) c.clip = { x: f(onum(o.clip, 'x', 0)), y: f(onum(o.clip, 'y', 0)), w: f(onum(o.clip, 'w', 0)), h: f(onum(o.clip, 'h', 0)) };
        return k != null ? e.configure(L.owner(), k, c) : false;
      },
      texture(w, h, bytes) {
        const e = L.get();
        if (arguments.length < 3) return 0;
        const px = toWords(bytes);
        return px ? e.textureRgba(ci(anum(arguments, 0, 0)), ci(anum(arguments, 1, 0)), px) : 0;
      },
      useTexture(key, id) {
        const e = L.get();
        if (arguments.length < 2) return false;
        const k = astr(arguments, 0);
        return k != null ? e.setTexture(L.owner(), k, ci(anum(arguments, 1, 0))) : false;
      },
      paint(w, h, fn, priorId) { return L.paint(arguments); },
      upload(id) { const e = L.get(); return arguments.length < 1 ? false : e.textureUpload(ci(anum(arguments, 0, 0))); },
      freeTexture(id) { const e = L.get(); return arguments.length < 1 ? false : e.freeTexture(ci(anum(arguments, 0, 0))); },
      card(key, o) {
        const e = L.get();
        if (arguments.length < 2 || !isObj(o)) return false;
        const k = astr(arguments, 0);
        const ox = L.ox(), oy = L.oy();
        const c = { w: ci(onum(o, 'w', 120)), h: ci(onum(o, 'h', 72)), radius: ci(onum(o, 'radius', 16)),
                    fontSize: ci(onum(o, 'fontSize', 24)), z: ci(onum(o, 'z', 0)),
                    metric: metricOf(ostr(o, 'metric')), icon: iconOf(ostr(o, 'icon')), filter: filterOf(ostr(o, 'filter')),
                    fill: L.color(o, 'fill', '#ffffff'), border: L.color(o, 'border', '#111111'),
                    labelColor: L.color(o, 'labelColor', '#111111'), label: ostr(o, 'label'), hit: ostr(o, 'hit'),
                    routeOwner: L.owner(), originX: f(ox), originY: f(oy), hasOrigin: true };
        const at = { cx: f(onum(o, 'cx', c.w * 0.5) + ox), cy: f(onum(o, 'cy', c.h * 0.5) + oy),
                     scale: f(onum(o, 'scale', 1)), rotation: f(onum(o, 'rotation', 0)), opacity: f(onum(o, 'opacity', 1)),
                     mask: MASK.CX | MASK.CY | MASK.SCALE | MASK.ROTATION | MASK.OPACITY,
                     seedMask: (has(o, 'cx') ? MASK.CX : 0) | (has(o, 'cy') ? MASK.CY : 0) | (has(o, 'scale') ? MASK.SCALE : 0) |
                               (has(o, 'rotation') ? MASK.ROTATION : 0) | (has(o, 'opacity') ? MASK.OPACITY : 0) };
        return k != null ? e.card(L.owner(), k, c, at) : false;
      },
      grid(prefix, count, o) {
        const e = L.get();
        if (arguments.length < 3 || !isObj(o)) return 0;
        const p = astr(arguments, 0);
        const card = { w: ci(onum(o, 'w', 8)), h: ci(onum(o, 'h', 8)), radius: ci(onum(o, 'radius', 0)),
                       fontSize: ci(onum(o, 'fontSize', 24)), z: ci(onum(o, 'z', 0)), metric: 0, icon: 0,
                       filter: filterOf(ostr(o, 'filter')), fill: L.color(o, 'fill', '#ffffff'),
                       border: L.color(o, 'border', '#111111'), labelColor: L.color(o, 'labelColor', '#111111'),
                       label: ostr(o, 'label'), hit: null, routeOwner: L.owner(), originX: 0, originY: 0, hasOrigin: false };
        const at = { cx: 0, cy: 0, scale: f(onum(o, 'scale', 1)), rotation: f(onum(o, 'rotation', 0)),
                     opacity: f(onum(o, 'opacity', 1)), mask: MASK.SCALE | MASK.ROTATION | MASK.OPACITY, seedMask: 0 };
        const x = f(onum(o, 'x', 0) + L.ox()), y = f(onum(o, 'y', 0) + L.oy());
        const cw = f(onum(o, 'cellW', card.w)), ch = f(onum(o, 'cellH', card.h));
        return p != null ? e.cardGrid(L.owner(), p, ostr(o, 'hitPrefix'), ci(anum(arguments, 1, 0)),
                                      ci(onum(o, 'columns', 1)), x, y, cw, ch, card, at) : 0;
      },
      to(key, o) {
        const e = L.get();
        if (arguments.length < 2 || !isObj(o)) return false;
        const k = astr(arguments, 0);
        const t = { mask: 0, cx: f(onum(o, 'cx', 0) + L.ox()), cy: f(onum(o, 'cy', 0) + L.oy()),
                    scale: f(onum(o, 'scale', 1)), rotation: f(onum(o, 'rotation', 0)), opacity: f(onum(o, 'opacity', 1)),
                    durationMs: ci(onum(o, 'duration', 300)) };
        if (has(o, 'cx')) t.mask |= MASK.CX;
        if (has(o, 'cy')) t.mask |= MASK.CY;
        if (has(o, 'scale')) t.mask |= MASK.SCALE;
        if (has(o, 'rotation')) t.mask |= MASK.ROTATION;
        if (has(o, 'opacity')) t.mask |= MASK.OPACITY;
        const ease = ostr(o, 'ease');
        t.ease = ease === 'spring' ? EASE.SPRING : ease === 'linear' ? EASE.LINEAR : EASE.IN_OUT;
        return k != null ? e.to(L.owner(), k, t, L.mono()) : false;
      },
      present(key) {
        const e = L.get();
        if (arguments.length < 1) return null;
        const k = astr(arguments, 0);
        const p = k != null ? e.present(L.owner(), k) : null;
        if (!p) return null;
        return { cx: f(p.cx) - L.ox(), cy: f(p.cy) - L.oy(), scale: p.scale, rotation: p.rotation, opacity: p.opacity };
      },
      swipe(dx, y, h, timeMs, prevDx, prevTimeMs) {
        const e = L.get();
        const a = arguments;
        if (a.length < 1) return false;
        const d = f(anum(a, 0, 0));
        const yy = a.length >= 2 ? ci(anum(a, 1, 0)) + H.R.offY : 0;
        const hh = a.length >= 3 ? ci(anum(a, 2, H.H)) : H.H;
        const now = L.mono();
        let sample = Math.trunc(anum(a, 3, now)), prev = f(anum(a, 4, d)), prevMs = Math.trunc(anum(a, 5, sample));
        if (sample <= 0 || Math.abs(now - sample) > 10000) { sample = now; prevMs = now; prev = d; }
        return e.swipe(d, yy, hh, sample, prev, prevMs);
      },
      swipeReveal(dir, pageKey) {
        const e = L.get();
        if (arguments.length < 1) return 0;
        const d = clampDir(anum(arguments, 0, 0));
        let ok = 0;
        if (arguments.length >= 2 && typeof pageKey === 'string') {
          const p = H.findPage(pageKey);
          L.sync();
          if (p && p.px && p.x === 0 && p.w === H.W && e.swipeRevealBand(d, p.px, p.w, p.h)) ok = 2;
        }
        if (!ok) ok = e.swipeReveal(d) ? 1 : 0;
        return ok;
      },
      swipeEnd(dir) { const e = L.get(); return arguments.length < 1 ? false : !!e.swipeEnd(clampDir(anum(arguments, 0, 0)), L.mono()); },
      swipeArm() { L.get(); return false; },
      swipeResult() { L.get(); return 0; },
      swipeBand(y, h, dirs, far) {
        const e = L.get();
        if (arguments.length < 2) return undefined;
        e.swipeBand(ci(anum(arguments, 0, 0)) + H.R.offY, ci(anum(arguments, 1, 0)), ci(anum(arguments, 2, 3)), ci(anum(arguments, 3, 0)));
        return undefined;
      },
      track() { L.get(); return false; },
      trackState() { L.get(); return null; },
      trackRebase() { L.get(); return false; },
      swipeHeader(fromKey, toKey, direction, lift) {
        const e = L.get();
        if (arguments.length < 4) return false;
        const a = astr(arguments, 0), b = astr(arguments, 1);
        return a != null && b != null ? e.swipeHeader(L.owner(), a, b, ci(anum(arguments, 2, 0)), f(anum(arguments, 3, 0))) : false;
      },
      swipeMove(key, fromCx, fromCy, toCx, toCy, fromOp, toOp, fromScale, toScale) {
        const e = L.get();
        const a = arguments;
        if (a.length < 5) return false;
        const k = astr(a, 0);
        const ox = L.ox(), oy = L.oy();
        return k != null ? e.swipeMove(L.owner(), k, f(anum(a, 1, 0) + ox), f(anum(a, 2, 0) + oy), f(anum(a, 3, 0) + ox),
                                       f(anum(a, 4, 0) + oy), f(anum(a, 5, 1)), f(anum(a, 6, 1)), f(anum(a, 7, 1)), f(anum(a, 8, 1))) : false;
      },
      discard(prefix) { const e = L.get(); if (arguments.length < 1) return 0; const p = astr(arguments, 0); return p != null ? e.discardPrefix(L.owner(), p) : 0; },
      keep(prefix) { const e = L.get(); if (arguments.length < 1) return 0; const p = astr(arguments, 0); return p != null ? e.keepPrefix(L.owner(), p) : 0; },
      clear() { const e = L.get(); e.clearOwner(L.owner()); return undefined; },
      stats() {
        const e = L.e;
        const d = e ? e.damage() : null;
        return { count: e ? e.count : 0, capacity: MAX_LAYERS, textures: e ? e.textureCount() : 0,
                 textureIds: e ? e.textureLive : 0, animating: e ? e.needsFrame() : false,
                 fps: e ? e.fps : 0, p95Ms: e ? e.frameP95Ms : 0, worstMs: e ? e.frameWorstMs : 0, gpu: !!L.appGL(),
                 activeAnimations: e ? e.activeAnims() : 0, drawCalls: 0, instanceBatches: 0, instances: 0,
                 presentFps: 0, animateFps: 0, updateHz: 0, cadence: e ? e.cadenceNow() : L.cadence(), compositor: 'cpu',
                 damage: d ? { x: d.x, y: d.y, w: d.w, h: d.h } : null };
      },
      debugHit(hit, x, y) {
        const e = L.get();
        if (arguments.length < 3) return null;
        return e.debugHit(astr(arguments, 0) || '', ci(+x), ci(+y));
      },
      cadence() { return L.e ? L.e.cadenceNow() : L.cadence(); },
      settling() { return L.e ? L.e.settling() : false; },
      whenIdle() { const e = L.get(); e.whenIdle(); return undefined; },
    };
    const LEN = { buffer: 0, slot: 1, commit: 1, configure: 2, texture: 3, useTexture: 2, paint: 4, upload: 1, freeTexture: 1,
      card: 2, grid: 3, to: 2, present: 1, swipe: 6, swipeReveal: 1, swipeEnd: 1, swipeArm: 4, swipeResult: 0, swipeBand: 4,
      track: 1, trackState: 0, trackRebase: 3, swipeHeader: 4, swipeMove: 9, discard: 1, keep: 1, clear: 0, stats: 0,
      debugHit: 3, cadence: 0, settling: 0, whenIdle: 0 };
    const layers = {};
    for (const k in LEN) { layers[k] = fns[k]; Object.defineProperty(layers[k], 'length', { value: LEN[k] }); }
    // App GL (layers_env.c js_gl_*): the ring is recorded here, gl.js runs it.
    let glShared = null;
    const gl = {
      createBuffer() {
        const e = L.get(), a = arguments[0];
        if (arguments.length < 1 || !ArrayBuffer.isView(a) || a.byteLength < 4 || a.byteLength % 4) return 0;
        const v = new Float32Array(new Uint8Array(a.buffer, a.byteOffset, a.byteLength).slice().buffer);
        return e.glCreateBuffer(L.owner(), v);
      },
      createIndexBuffer() {
        const e = L.get(), a = arguments[0];
        if (arguments.length < 1 || !(a instanceof Uint16Array) || a.length < 1) return 0;
        return e.glCreateIndexBuffer(L.owner(), a.slice());
      },
      updateBuffer() {
        const e = L.get();
        if (arguments.length < 2 || !ArrayBuffer.isView(arguments[1])) return false;
        return e.glUpdateBuffer(ci(anum(arguments, 0, 0)), arguments[1]);
      },
      createProgram() {
        const e = L.get();
        if (arguments.length < 2) return 0;
        const vs = astr(arguments, 0), fs = astr(arguments, 1);
        return vs !== null && fs !== null ? e.glCreateProgram(L.owner(), vs, fs) : 0;
      },
      createSurface() {
        const e = L.get();
        if (arguments.length < 2) return null;
        const w = ci(anum(arguments, 0, 0)), h = ci(anum(arguments, 1, 0));
        const o = arguments[2], depth = !!(o && typeof o === 'object' && o.depth);
        const r = e.glCreateSurface(L.owner(), w, h, depth);
        return r ? { surface: r.surface, texture: r.texture, w, h, depth } : null;
      },
      attrib() {
        const e = L.get();
        if (arguments.length < 2) return 0;
        const name = astr(arguments, 1);
        return name ? e.glAttrib(L.owner(), ci(anum(arguments, 0, 0)), name) : 0;
      },
      uniform() {
        const e = L.get();
        if (arguments.length < 2) return 0;
        const name = astr(arguments, 1);
        return name ? e.glUniform(L.owner(), ci(anum(arguments, 0, 0)), name) : 0;
      },
      buffer() {
        const e = L.get();
        if (!glShared || glShared.e !== e) {
          glShared = { e, out: { commands: e.glCommands, uniforms: e.glUniformValues, control: e.glControl,
            commandCapacity: GL_COMMAND_CAP, uniformCapacity: GL_UNIFORM_FLOAT_CAP, timeSlot: GL_UNIFORM_FLOAT_CAP - 4,
            ops: Object.assign({}, GL_OP), modes: Object.assign({}, GL_MODE), caps: Object.assign({}, GL_CAP),
            blends: Object.assign({}, GL_BLEND), textureUnits: GL_TEXTURE_UNITS } };
        }
        return glShared.out;
      },
      commit() {
        const e = L.get();
        const head = arguments.length && typeof arguments[0] === 'number' ? (anum(arguments, 0, 0) >>> 0) : e.glControl[0];
        e.glControl[0] = head;
        return e.glCommit(head);
      },
      repeat() {
        const e = L.get();
        return e.glRepeat(arguments.length ? !!arguments[0] : true);
      },
    };
    const GL = { createBuffer: 1, createProgram: 2, createSurface: 2, createIndexBuffer: 1, updateBuffer: 2, uniform: 2, attrib: 2, buffer: 0, commit: 1, repeat: 1 };
    for (const k in GL) Object.defineProperty(gl[k], 'length', { value: GL[k] });
    layers.gl = gl;
    env.layers = layers;
  }

  // paint(w, h, fn(ctx), priorId): fn draws with the ordinary ctx into a
  // transparent w x h buffer.
  paint(a) {
    const e = this.get(), H = this.h, R = H.R;
    if (a.length < 3 || typeof a[2] !== 'function') return 0;
    const w = ci(anum(a, 0, 0)), h = ci(anum(a, 1, 0)), prior = ci(anum(a, 3, 0));
    if (w <= 0 || h <= 0 || w > 8192 || h > 8192) return 0;
    const temp = new Uint32Array(w * h);
    const saved = { color: R.color, lineWidth: R.lineWidth, fontSize: R.fontSize, antialias: R.antialias, paper: R.paper,
                    font: R.activeFont, offX: R.offX, offY: R.offY, tf: R.tf, style: R.style, saveBase: R.saveBase,
                    depth: R.saves.length };
    let threw = false, err;
    this.withTarget(temp, w, h, () => {
      R.offX = 0; R.offY = 0; R.lineWidth = 1;
      R.styleReset(); R.saveBase = R.saves.length; R.tfReset();     // ctx_scope_enter
      try { a[2](H.ctx); } catch (x) { threw = true; err = x; }
    });
    R.tf = saved.tf; R.style = saved.style; R.saveBase = saved.saveBase; R.saves.length = Math.min(R.saves.length, saved.depth);
    R.offX = saved.offX; R.offY = saved.offY; R.color = saved.color; R.lineWidth = saved.lineWidth;
    R.fontSize = saved.fontSize; R.activeFont = saved.font; R.antialias = saved.antialias; R.paper = saved.paper;
    const cur = this.e || e;
    const id = prior && cur.textureValid(prior) ? cur.textureUpdateRgba(prior, w, h, temp) : cur.textureRgba(w, h, temp);
    if (threw) throw err;
    return id;
  }

  // ---- frames ----
  frameBegin() {
    this.inFrame = true;
    const e = this.e;
    if (!e) return;
    this.sync();
    e.restoreBase();
    e.beginRender();
  }
  frameEnd() {
    this.inFrame = false;
    const e = this.e;
    if (!e) return;
    e.endRender();
    this.sync();
    const now = this.mono();
    this.lastFrameMs = now;
    e.captureAndComposite(now);
  }
  // render_frame_contents: THEME.bg as the screen background.
  background(bg) {
    if (this.e && (bg !== this.bgSent || this.bgLayers !== this.e)) { this.bgLayers = this.e; this.e.setBackground(bg); }
    this.bgSent = bg;
  }
  // berrry_layers_wait_ms: -1 nothing to do, 0 a frame is due, N ms until one.
  waitMs() {
    const e = this.e;
    if (!e) return -1;
    if (e.takeRepaint()) this.h.pendingRender = true;
    if (!e.needsFrame()) return -1;
    if (e.ink() && this.inkMs > 0) {
      const due = this.lastFrameMs + this.inkMs - this.mono();
      return due > 0 ? due : 0;
    }
    return 0;
  }
  // berrry_layers_frame: compose without JS. true when pixels changed.
  frame() {
    const e = this.e;
    if (!e) return false;
    this.sync();
    const now = this.mono();
    this.lastFrameMs = now;
    return !!e.animateAndComposite(now);
  }
  // layers_nav_transition: the screen on display slides out, the route
  // change renders the incoming one, the engine settles the pair. VSYNC only.
  navTransition(direction) {
    const H = this.h;
    if (!direction || this.cadence() !== 'vsync' || H.o.navSlide === false) return false;
    const e = this.get();
    if (e.settling()) return false;
    const now = this.mono();
    let started = false;
    if (e.swipe(0, 0, H.H, now, 0, now)) {
      if (e.swipeReveal(direction)) { e.swipeEnd(direction, now); started = true; }
      else e.swipeEnd(0, now);
    }
    return started;
  }
  // layers_lift_base_rect: the overlay keyboard, lifted above every card.
  liftKeyboard(x, y, w, h) {
    const H = this.h, R = H.R, e = this.e;
    this.kbd = [x, y, w, h];
    if (w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > R.width || y + h > R.height) return;
    if (!e || e.count === 0) return;
    const px = new Uint32Array(w * h);
    for (let j = 0; j < h; j++) px.set(R.base.subarray((y + j) * R.width + x, (y + j) * R.width + x + w), j * w);
    this.kbdTex = this.kbdTex && e.textureValid(this.kbdTex) ? e.textureUpdateRgba(this.kbdTex, w, h, px) : e.textureRgba(w, h, px);
    const all = MASK.CX | MASK.CY | MASK.SCALE | MASK.ROTATION | MASK.OPACITY;
    const card = { w, h, radius: 0, fontSize: 0, z: 1 << 20, metric: 0, icon: 0, filter: 0, fill: 0xffffffff, border: 0xffffffff,
                   labelColor: 0, label: null, hit: null, routeOwner: '', originX: 0, originY: 0, hasOrigin: false };
    const at = { cx: f(x + f(w * 0.5)), cy: f(y + f(h * 0.5)), scale: 1, rotation: 0, opacity: 1, mask: all, seedMask: all };
    if (this.kbdTex && e.card('#keyboard', 'kbd', card, at)) e.setTexture('#keyboard', 'kbd', this.kbdTex);
  }
  // layers_hit: a retained layer with a hit id draws above every zone; the
  // keyboard sits above every layer.
  hit(x, y) {
    const k = this.kbd;
    if (k && x >= k[0] && y >= k[1] && x < k[0] + k[2] && y < k[1] + k[3]) return null;
    if (!this.e) return null;
    const r = this.e.hitTest(x, y);
    return r && r.hit ? r : null;
  }
  // %.6g as trace.c buf_num writes it.
  static num(v) {
    if (!Number.isFinite(v)) return 'null';
    if (v === Math.trunc(v) && Math.abs(v) < 9e15) return String(v === 0 ? 0 : v);
    // printf rounds an exact tie (592.8125 -> 592.812) to even; toExponential
    // and toFixed round it up. Find ties from the exact expansion and nudge.
    let r = v;
    const exact = Math.abs(v).toExponential(60), digits = exact[0] + exact.slice(2, 62);
    if (/^50*$/.test(digits.slice(6)) && +digits[5] % 2 === 0) {
      const ex0 = +exact.split('e')[1];
      r = Math.sign(v) * +(digits.slice(0, 6) + 'e' + (ex0 - 5));   // truncated: the even neighbour
    }
    const ex = +r.toExponential(5).split('e')[1];
    if (ex < -4 || ex >= 6) {
      let [m, x] = r.toExponential(5).split('e');
      m = m.replace(/\.?0+$/, '');
      const n = +x;
      return m + 'e' + (n < 0 ? '-' : '+') + String(Math.abs(n)).padStart(2, '0');
    }
    return r.toFixed(Math.max(0, 5 - ex)).replace(/\.?0+$/, '');
  }
  sceneJson() { return this.e ? this.e.sceneJson(LayersHost.num) : '"layers":[]'; }
}
