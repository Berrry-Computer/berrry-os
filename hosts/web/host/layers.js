// The retained layer engine: a port of engine/layers/layer_model.c (the scene
// model: declare, animate, hit-test, liveness, page swipe, cadence, damage)
// and engine/layers/layer_cpu.c (the software compositor) for the web host.
//
// No DOM: the engine works on a framebuffer object {pixels: Uint32Array of
// 0xAABBGGRR words, w, h} -- the web Raster's base, the same pixels the
// canvas presents -- so the compositor is "Canvas2D" in the sense that it
// writes the ImageData the canvas shows. It runs under node too.
//
// Numbers follow the C engine's float32 arithmetic: model and present fields
// live in Float32Arrays (the SoA layout of layer_schema.h, shared with JS
// through env.layers.buffer() as on Android), and the interpolation math is
// rounded through Math.fround at each step the C code rounds, so present()
// and the conformance scene match the engine bit for bit on the cases we run.
//
// App GL (env.layers.gl): the resource tables and the command ring are
// here, as in layer_model.c; the executor (layer_app_gl.c on WebGL2) is
// gl.js, attached with setAppGL. A GL surface is a texture whose pixels the
// executor reads back after each batch, so the software compositor draws it
// like any other card texture.
//
// Not ported: the GLES compositor paths (gpu_*), the native touch
// mailbox (the C runner never posts touches either, so swipeArm says no on
// both), the pinch view tracker (track*: declared, never active).

const f = Math.fround;
const F_PI = f(Math.PI);

export const MAX_LAYERS = 16384;
export const FIELD_COUNT = 24;
export const PATCH_CAPACITY = 65536;
const ANIM_CAPACITY = 65536;
const TEXTURE_GENERATIONS = 1024;
const MAX_FRAME_SAMPLES = 128;
const MAX_SWIPE_LINKS = 8;
const KEY_LEN = 64, HIT_LEN = 64, OWNER_LEN = 256, LABEL_LEN = 96;
// layer_internal.h
export const GL_RESOURCE_CAP = 256;
export const GL_COMMAND_CAP = 8192;
export const GL_REPEAT_CAP = 512;
export const GL_UNIFORM_FLOAT_CAP = 32768;
export const GL_TIME_SLOT = GL_UNIFORM_FLOAT_CAP - 4;
// layer_engine.h
export const GL_OP = { CLEAR: 1, USE_PROGRAM: 2, BIND_BUFFER: 3, UNIFORM1: 4, UNIFORM2: 5, UNIFORM4: 6, DRAW: 7,
  ENABLE: 8, DISABLE: 9, UNIFORM_MAT4: 10, ATTRIB: 11, BIND_INDEX: 12, DRAW_ELEMENTS: 13, TEXTURE: 14, UNIFORM3: 15 };
export const GL_MODE = { TRIANGLES: 0, TRIANGLE_STRIP: 1, LINES: 2 };
export const GL_CAP = { DEPTH_TEST: 1, CULL_FACE: 2, BLEND: 3 };
export const GL_BLEND = { ALPHA: 0, ADDITIVE: 1, PREMULTIPLIED: 2 };
export const GL_TEX = { NEAREST: 1, REPEAT: 2 };
export const GL_TEXTURE_UNITS = 8;
export const GL_SAMPLED_CAP = 64;

export const FIELD = {
  POS_X: 0, POS_Y: 1, BOUNDS_W: 2, BOUNDS_H: 3, ANCHOR_X: 4, ANCHOR_Y: 5,
  MAT_0: 6, OPACITY: 22, TEX_ID: 23,
};
export const FIELD_NAMES = ['posX', 'posY', 'boundsW', 'boundsH', 'anchorX', 'anchorY',
  'mat0', 'mat1', 'mat2', 'mat3', 'mat4', 'mat5', 'mat6', 'mat7',
  'mat8', 'mat9', 'mat10', 'mat11', 'mat12', 'mat13', 'mat14', 'mat15', 'opacity', 'texId'];
export const EASE = { LINEAR: 0, IN_OUT: 1, SPRING: 2, OUT: 3 };
export const MASK = { CX: 1, CY: 2, SCALE: 4, ROTATION: 8, OPACITY: 16 };
export const METRIC = { NONE: 0, FPS: 1, PERF: 2 };
export const ICON = { NONE: 0, CHEVRON_LEFT: 1, CHEVRON_RIGHT: 2 };

const P_X = FIELD.POS_X, P_Y = FIELD.POS_Y, B_W = FIELD.BOUNDS_W, B_H = FIELD.BOUNDS_H;
const A_X = FIELD.ANCHOR_X, A_Y = FIELD.ANCHOR_Y, M0 = FIELD.MAT_0, OP = FIELD.OPACITY;
const MATRIX_MASK = (0xffff << M0) >>> 0;

const trunc = (s, n) => { s = s == null ? '' : String(s); return s.length > n - 1 ? s.slice(0, n - 1) : s; };
let textureUid = 0;

function eased(t, ease) {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  if (ease === EASE.IN_OUT) return f(f(t * t) * f(3 - f(2 * t)));
  if (ease === EASE.OUT) { const u = f(1 - t); return f(1 - f(f(u * u) * u)); }
  if (ease === EASE.SPRING) return f(1 - f(f(Math.exp(f(-6.5 * t))) * f(Math.cos(f(10 * t)))));
  return t;
}

function newAnim() { return { active: false, from: 0, to: 0, startMs: 0, durationMs: 0, ease: 0 }; }

function newLayer() {
  return {
    owner: '', key: '', hit: '', routeOwner: '', label: '',
    z: 0, w: 0, h: 0, radius: 0, fontSize: 0, metric: 0, icon: 0, filter: 0,
    fill: 0, border: 0, labelColor: 0,
    content: null, contentHash: null,
    model: new Float32Array(5), present: new Float32Array(5), seed: new Float32Array(5),
    seededMask: 0, movedMask: 0, soaOwnedMask: 0,
    anim: [newAnim(), newAnim(), newAnim(), newAnim(), newAnim()],
    parentSlot: -1, childCount: 0,
    clipEnabled: false, clipX: 0, clipY: 0, clipW: 0, clipH: 0,
    originX: 0, originY: 0, hasOrigin: false,
    seenGeneration: 0, activeIndex: -1,
    damageValid: false, damageForce: false, damageSig: null, damageBox: [0, 0, 0, 0],
  };
}

// The 0xAABBGGRR blend of layer_cpu.c blend(): float alpha, round half up.
function blend(dst, i, src, opacity) {
  let a = f(f(((src >>> 24) & 0xff) / 255) * opacity);
  if (a <= 0) return;
  if (a > 1) a = 1;
  const ia = f(1 - a);
  const d = dst[i];
  const r = Math.trunc(f(f(f((src & 0xff) * a) + f((d & 0xff) * ia)) + 0.5));
  const g = Math.trunc(f(f(f(((src >>> 8) & 0xff) * a) + f(((d >>> 8) & 0xff) * ia)) + 0.5));
  const b = Math.trunc(f(f(f(((src >>> 16) & 0xff) * a) + f(((d >>> 16) & 0xff) * ia)) + 0.5));
  dst[i] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
}

function rowEqual(a, ao, b, bo, w) {
  for (let i = 0; i < w; i++) if (a[ao + i] !== b[bo + i]) return false;
  return true;
}
function diffRect(a, b, w, h) {
  let y0 = 0;
  while (y0 < h && rowEqual(a, y0 * w, b, y0 * w, w)) y0++;
  if (y0 === h) return null;
  let y1 = h;
  while (y1 > y0 + 1 && rowEqual(a, (y1 - 1) * w, b, (y1 - 1) * w, w)) y1--;
  let x0 = w, x1 = 0;
  for (let y = y0; y < y1; y++) {
    const o = y * w;
    let i = 0;
    while (i < x0 && a[o + i] === b[o + i]) i++;
    if (i < x0) x0 = i;
    let j = w;
    while (j > x1 && a[o + j - 1] === b[o + j - 1]) j--;
    if (j > x1) x1 = j;
  }
  return [x0, y0, x1, y1];
}

export class LayerEngine {
  // fb: {pixels, w, h}; painter: {card(tex, layer)} draws a card texture.
  constructor(fb, painter) {
    this.fb = fb;
    this.painter = painter;
    this.layers = new Array(MAX_LAYERS);
    this.activeSlots = [];
    this.freeSlots = [];
    for (let i = 0; i < MAX_LAYERS; i++) this.freeSlots.push(MAX_LAYERS - 1 - i);
    this.map = new Map();
    this.order = [];
    this.orderDirty = true;
    const n = FIELD_COUNT * MAX_LAYERS;
    this.modelFields = new Float32Array(n);
    this.presentFields = new Float32Array(n);
    this.patchWords = new Uint32Array(PATCH_CAPACITY * 4);
    this.patchFloats = new Float32Array(this.patchWords.buffer);
    this.sharedControl = new Uint32Array(8);
    this.patchTail = 0;
    this.fieldAnims = [];                 // {slot, field, from, to, startMs, durationMs, ease}
    this.fieldAnimIndex = new Map();      // field*MAX+slot -> index
    this.textures = [];                   // the engine's texture list (head first)
    this.textureHandles = [];
    this.textureFree = [];
    this.textureGen = [];
    this.textureLive = 0;
    this.generation = 0;
    this.inRender = false;
    this.dirty = false;
    this.cadence = 'auto';
    this.inkMinFrameMs = 100;
    this.background = 0;
    // damage
    this.damageEnabled = true;
    this.damageStale = true;
    this.damageFull = false;
    this.damageAny = false;
    this.damageBox = [0, 0, 0, 0];
    this.lastDamage = [0, 0, 0, 0];
    this.lastDamageAny = false;
    this.swipeDamageSig = 0;
    this.swipeDamageBox = [0, 0, 0, 0];
    // compositor
    this.base = null; this.baseValid = false; this.baseVersion = 0;
    this.front = null; this.frontValid = false;
    // swipe
    this.swipeX = 0; this.swipeY = 0; this.swipeH = 0; this.swipeDirection = 0;
    this.swipeSampleX = 0; this.swipeSampleMs = 0; this.swipeVelocityX = 0; this.swipeHasSample = false;
    this.swipeDragging = false; this.swipeAnim = newAnim();
    this.swipeCommitPending = false; this.swipeTransitionActive = false;
    this.swipeSnapshotValid = false; this.swipeSnapshot = null; this.swipeIncoming = null;
    this.swipeIncomingCached = false; this.swipeCancelRepaint = false; this.swipeCleanupOnRender = false;
    this.swipeBaseReady = false; this.swipeSnapshotCards = false;
    this.swipeLinks = [];
    this.swipeBandY = 0; this.swipeBandH = 0; this.swipeBandDirs = 0; this.swipeBandFar = 0; this.swipeBandGeneration = 0;
    this.repaintRequested = false; this.renderWhenIdle = false;
    // fps
    this.fps = 0; this.frameP95Ms = 0; this.frameWorstMs = 0;
    this.fpsLastFrameMs = 0; this.fpsWindowStartMs = 0; this.fpsWindowFrames = 0;
    this.frameSamples = []; this.fpsLabel = 0; this.frameP95Label = 0; this.frameWorstLabel = 0;
    this.metricCountLabel = 0;
    // app GL (layer_model.c gl_*)
    this.glBuffers = []; this.glPrograms = []; this.glSurfaces = []; this.glUniforms = []; this.glSampled = [];
    this.glCommands = new Uint32Array(GL_COMMAND_CAP * 4);
    this.glUniformValues = new Float32Array(GL_UNIFORM_FLOAT_CAP);
    this.glControl = new Uint32Array(8);
    this.glCommandTail = 0;
    this.glRepeatCmds = new Uint32Array(GL_REPEAT_CAP * 4);
    this.glRepeatCount = 0; this.glRepeatEnabled = false; this.glTimeOriginMs = 0;
    this.glDirty = false; this.glFrameRan = false;
    this.appGL = null;                    // the executor (gl.js), null = no app GL
  }

  get count() { return this.activeSlots.length; }

  // ---- cadence ----
  setCadence(c) { this.cadence = c === 'ink' || c === 'vsync' ? c : 'auto'; this.damageStale = true; this.dirty = true; }
  cadenceNow() {
    if (this.cadence === 'ink' || this.cadence === 'vsync') return this.cadence;
    return this.fb && this.fb.w === 600 && this.fb.h === 800 ? 'ink' : 'vsync';
  }
  ink() { return this.cadenceNow() === 'ink'; }
  setBackground(abgr) { abgr >>>= 0; if (this.background !== abgr) { this.background = abgr; this.dirty = true; } }

  // ---- lookup ----
  find(owner, key) {
    owner = owner == null ? '' : String(owner); key = key == null ? '' : String(key);
    const slot = this.map.get(trunc(owner, OWNER_LEN) + 'ÿ' + trunc(key, KEY_LEN));
    if (slot === undefined) return -1;
    const l = this.layers[slot];
    return l.owner === owner && l.key === key ? slot : -1;
  }
  slot(owner, key) { return this.find(owner, key); }

  idx(field, slot) { return field * MAX_LAYERS + slot; }

  syncLegacy(slot) {
    const l = this.layers[slot], p = this.presentFields, m = this.modelFields;
    const I = (fl) => fl * MAX_LAYERS + slot;
    if (!(l.soaOwnedMask & (1 << P_X))) p[I(P_X)] = m[I(P_X)] = l.present[0];
    if (!(l.soaOwnedMask & (1 << P_Y))) p[I(P_Y)] = m[I(P_Y)] = l.present[1];
    p[I(B_W)] = m[I(B_W)] = l.w;
    p[I(B_H)] = m[I(B_H)] = l.h;
    if (!p[I(A_X)] && !p[I(A_Y)]) {
      p[I(A_X)] = m[I(A_X)] = 0.5;
      p[I(A_Y)] = m[I(A_Y)] = 0.5;
    }
    if (!((l.soaOwnedMask >>> 0) & MATRIX_MASK)) {
      const a = f(f(l.present[3] * F_PI) / 180);
      const c = f(f(Math.cos(a)) * l.present[2]), s = f(f(Math.sin(a)) * l.present[2]);
      for (let k = 0; k < 16; k++) p[I(M0 + k)] = m[I(M0 + k)] = (k % 5 === 0) ? 1 : 0;
      p[I(M0)] = m[I(M0)] = c;
      p[I(M0 + 1)] = m[I(M0 + 1)] = s;
      p[I(M0 + 4)] = m[I(M0 + 4)] = -s;
      p[I(M0 + 5)] = m[I(M0 + 5)] = c;
    }
    if (!(l.soaOwnedMask & (1 << OP))) p[I(OP)] = m[I(OP)] = l.present[4];
  }

  // ---- textures ----
  releaseTexture(t) {
    if (!t || --t.refs > 0) return;
    const i = this.textures.indexOf(t);
    if (i >= 0) this.textures.splice(i, 1);
  }
  textureById(id) {
    if (!(id > 0)) return null;
    const slot = (id - 1) % MAX_LAYERS;
    if (slot >= this.textureHandles.length) return null;
    const t = this.textureHandles[slot];
    return t && t.handle === id ? t : null;
  }
  textureAttach(t) {
    let slot;
    if (this.textureFree.length) {
      slot = this.textureFree.pop();
      this.textureGen[slot] = (this.textureGen[slot] + 1) % TEXTURE_GENERATIONS;
    } else if (this.textureHandles.length < MAX_LAYERS) {
      slot = this.textureHandles.length;
      this.textureHandles.push(null);
      this.textureGen[slot] = 0;
    } else return 0;
    t.handle = slot + 1 + this.textureGen[slot] * MAX_LAYERS;
    this.textureHandles[slot] = t;
    this.textureLive++;
    return t.handle;
  }
  freeTexture(id) {
    const t = this.textureById(id);
    if (!t) return false;
    const slot = (id - 1) % MAX_LAYERS;
    this.textureHandles[slot] = null;
    this.textureFree.push(slot);
    this.textureLive--;
    t.handle = 0;
    this.releaseTexture(t);
    this.dirty = true;
    return true;
  }
  textureValid(id) { return !!this.textureById(id); }
  textureCount() { return this.textures.length; }
  textureRgba(w, h, pixels) {
    if (!pixels || w <= 0 || h <= 0 || pixels.length < w * h ||
        (this.textureHandles.length >= MAX_LAYERS && !this.textureFree.length)) return 0;
    const t = { uid: ++textureUid, pixels: new Uint32Array(pixels.subarray(0, w * h)), w, h, refs: 1, version: 0, handle: 0 };
    this.textureAttach(t);
    t.signature = 'p' + t.handle;
    this.textures.unshift(t);
    return t.handle;
  }
  textureUpdateRgba(id, w, h, pixels) {
    if (!pixels || w <= 0 || h <= 0 || pixels.length < w * h) return 0;
    const t = this.textureById(id);
    if (!t || t.glSurface) return 0;
    if (t.pixels && t.w === w && t.h === h) {
      let same = true;
      for (let i = 0; i < w * h; i++) if (t.pixels[i] !== pixels[i]) { same = false; break; }
      if (same) return id;
      t.pixels.set(pixels.subarray(0, w * h));
    } else {
      t.pixels = new Uint32Array(pixels.subarray(0, w * h)); t.w = w; t.h = h;
    }
    t.version = (t.version + 1) >>> 0;
    this.dirty = true;
    return id;
  }
  textureUpload(id) { const t = this.textureById(id); if (!t || t.glSurface) return false; this.dirty = true; return true; }

  // ---- app GL resources (layer_model.c layer_engine_gl_*) ----
  setAppGL(x) { this.appGL = x || null; }
  glCreateBuffer(owner, values) {
    if (!values || !values.length || this.glBuffers.length >= GL_RESOURCE_CAP) return 0;
    this.glBuffers.push({ owner: owner || '', values: new Float32Array(values), indices: null, gpu: null, gpuDirty: true });
    this.glDirty = this.dirty = true;
    return this.glBuffers.length;
  }
  glUpdateBuffer(id, data) {
    if (!(id > 0) || id > this.glBuffers.length || !data || !data.length) return false;
    const b = this.glBuffers[id - 1];
    if (b.indices) { if (!(data instanceof Uint16Array)) return false; b.indices = new Uint16Array(data); }
    else { if (!(data instanceof Float32Array)) return false; b.values = new Float32Array(data); }
    b.gpuDirty = true;
    this.glDirty = this.dirty = true;
    return true;
  }
  glCreateIndexBuffer(owner, indices) {
    if (!indices || !indices.length || this.glBuffers.length >= GL_RESOURCE_CAP) return 0;
    this.glBuffers.push({ owner: owner || '', values: null, indices: new Uint16Array(indices), gpu: null, gpuDirty: true });
    this.glDirty = this.dirty = true;
    return this.glBuffers.length;
  }
  glCreateProgram(owner, vs, fs) {
    if (vs == null || fs == null || this.glPrograms.length >= GL_RESOURCE_CAP) return 0;
    this.glPrograms.push({ owner: owner || '', vertexSource: String(vs), fragmentSource: String(fs), gpu: null, failed: false });
    this.glDirty = this.dirty = true;
    return this.glPrograms.length;
  }
  glCreateSurface(owner, w, h, depth) {
    if (w <= 0 || h <= 0 || this.glSurfaces.length >= GL_RESOURCE_CAP ||
        (this.textureHandles.length >= MAX_LAYERS && !this.textureFree.length)) return null;
    const t = { uid: ++textureUid, pixels: new Uint32Array(w * h), w, h, refs: 1, version: 0, handle: 0 };
    this.textureAttach(t);
    t.signature = 'g' + t.handle;
    this.textures.unshift(t);
    this.glSurfaces.push({ owner: owner || '', w, h, depth: !!depth, texture: t, fbo: null, tex: null, depthRb: null });
    t.glSurface = this.glSurfaces.length;
    this.glDirty = this.dirty = true;
    return { surface: t.glSurface, texture: t.handle };
  }
  glUniform(owner, program, name) {
    if (!(program > 0) || program > this.glPrograms.length || !name || this.glUniforms.length >= GL_RESOURCE_CAP) return 0;
    this.glUniforms.push({ owner: owner || '', name: trunc(name, 64), program, location: null, resolved: false, attrib: false });
    return this.glUniforms.length;
  }
  glAttrib(owner, program, name) {
    const id = this.glUniform(owner, program, name);
    if (id) this.glUniforms[id - 1].attrib = true;
    return id;
  }
  glCommit(head) {
    head >>>= 0;
    let pending = (head - this.glCommandTail) >>> 0;
    if (pending > GL_COMMAND_CAP) pending = GL_COMMAND_CAP;
    this.glControl[1] = head;
    if (pending > 0) this.glDirty = this.dirty = true;
    else this.glDirty = this.dirty;
    return pending;
  }
  glRepeat(on) {
    this.glRepeatEnabled = !!on;
    if (!on) { this.glRepeatCount = 0; this.glTimeOriginMs = 0; }
    return true;
  }
  // The executor's turn, before the frame's damage is collected: drain new
  // commands, else replay the repeating batch on VSYNC (LayerGLAngle.m gl_tick).
  glPending() {
    if (!this.appGL) return false;
    return this.glDirty || (this.glRepeatEnabled && this.glRepeatCount > 0 && !this.ink());
  }
  runAppGL(now) {
    const x = this.appGL;
    if (!x) return;
    let drew = false;
    if (this.glDirty) drew = x.drain(this);
    else if (this.glRepeatEnabled && this.glRepeatCount > 0 && !this.ink()) drew = x.replay(this, now);
    if (drew) this.glFrameRan = true;
  }
  setTexture(owner, key, id) {
    const t = this.textureById(id);
    if (!t) return false;
    const slot = this.find(owner, key);
    if (slot < 0) return false;
    const l = this.layers[slot];
    if (l.content !== t) { this.releaseTexture(l.content); l.content = t; t.refs++; }
    this.modelFields[this.idx(FIELD.TEX_ID, slot)] = this.presentFields[this.idx(FIELD.TEX_ID, slot)] = id;
    this.dirty = true;
    return true;
  }
  cardSignature(l) {
    return [l.w, l.h, l.radius, l.fontSize, l.icon, l.fill, l.border, l.labelColor, l.label].join('\u0001');
  }
  rebuildTexture(l) {
    const sig = this.cardSignature(l);
    for (const cached of this.textures) {
      if (cached.signature !== sig) continue;
      cached.refs++;
      this.releaseTexture(l.content);
      l.content = cached;
      return;
    }
    const t = { uid: ++textureUid, pixels: new Uint32Array(l.w * l.h), w: l.w, h: l.h, refs: 1, version: 0,
                handle: 0, signature: sig };
    this.textures.unshift(t);
    if (this.painter) this.painter.card(t, l);
    this.releaseTexture(l.content);
    l.content = t;
  }

  // ---- liveness ----
  releaseSlot(slot) {
    const l = this.layers[slot];
    if (!l) return;
    const ai = l.activeIndex;
    if (ai < 0 || ai >= this.count || this.activeSlots[ai] !== slot) return;
    this.map.delete(l.owner + 'ÿ' + l.key);
    if (l.parentSlot >= 0) this.layers[l.parentSlot].childCount--;
    if (l.childCount > 0) {
      for (const s of this.activeSlots) {
        const c = this.layers[s];
        if (c.parentSlot === slot) { c.parentSlot = -1; c.damageForce = true; }
      }
      this.dirty = true;
    }
    for (let fl = 0; fl < FIELD_COUNT; fl++) {
      const fi = fl * MAX_LAYERS + slot;
      this.dropFieldAnim(fi);
      this.modelFields[fi] = this.presentFields[fi] = 0;
    }
    this.releaseTexture(l.content);
    const last = this.activeSlots[this.count - 1];
    this.activeSlots[ai] = last;
    this.layers[last].activeIndex = ai;
    this.activeSlots.pop();
    this.freeSlots.push(slot);
    if (l.damageValid) this.damageAdd(l.damageBox);
    this.layers[slot] = null;
    this.orderDirty = true;
    this.dirty = true;
  }
  dropFieldAnim(fi) {
    const ai = this.fieldAnimIndex.get(fi);
    if (ai === undefined) return;
    this.fieldAnimIndex.delete(fi);
    const moved = this.fieldAnims.pop();
    if (ai < this.fieldAnims.length) {
      this.fieldAnims[ai] = moved;
      this.fieldAnimIndex.set(moved.field * MAX_LAYERS + moved.slot, ai);
    }
  }
  beginRender() {
    if (this.swipeCleanupOnRender) {
      this.swipeCleanupOnRender = false;
      this.swipeIncomingCached = false;
      this.swipeTransitionActive = false;
      this.swipeSnapshotValid = false;
      this.swipeX = 0;
      this.swipeLinks = [];
    }
    this.generation++;
    if (this.generation <= 0) this.generation = 1;
    this.inRender = true;
  }
  endRender() {
    for (let i = this.count - 1; i >= 0; i--) {
      const slot = this.activeSlots[i];
      if (this.layers[slot].seenGeneration === this.generation) continue;
      this.releaseSlot(slot);
    }
    if (this.swipeBandH && this.swipeBandGeneration !== this.generation) this.swipeBandH = 0;
    this.inRender = false;
    if (!this.count && !this.swipeVisible()) { this.baseValid = false; this.dirty = false; }
  }
  keepPrefix(owner, prefix) {
    if (!prefix) return 0;
    let kept = 0;
    for (const s of this.activeSlots) {
      const l = this.layers[s];
      if (l.owner !== owner || !l.key.startsWith(prefix)) continue;
      l.seenGeneration = this.generation; kept++;
    }
    return kept;
  }
  discardPrefix(owner, prefix) {
    if (!prefix) return 0;
    let removed = 0;
    for (let i = this.count - 1; i >= 0; i--) {
      const s = this.activeSlots[i], l = this.layers[s];
      if (l.owner !== owner || !l.key.startsWith(prefix)) continue;
      this.releaseSlot(s); removed++;
    }
    return removed;
  }
  clearOwner(owner) {
    for (let i = this.count - 1; i >= 0; i--) {
      const s = this.activeSlots[i];
      if (owner != null && this.layers[s].owner !== owner) continue;
      this.releaseSlot(s);
    }
    this.swipeX = 0; this.swipeSampleX = 0; this.swipeVelocityX = 0; this.swipeSampleMs = 0;
    this.swipeHasSample = false; this.swipeAnim.active = false; this.swipeDragging = false;
    this.swipeCommitPending = false; this.swipeBandH = 0; this.swipeBaseReady = false;
    this.swipeTransitionActive = false; this.swipeSnapshotValid = false; this.swipeY = this.swipeH = 0;
    this.swipeCancelRepaint = false; this.repaintRequested = false; this.renderWhenIdle = false;
    this.swipeCleanupOnRender = false; this.swipeIncomingCached = false; this.swipeLinks = [];
  }

  // ---- declare ----
  cardHash(c) {
    return [c.w, c.h, c.radius, c.fontSize, c.metric, c.icon, c.filter, c.fill >>> 0, c.border >>> 0,
            c.labelColor >>> 0, c.label == null ? '' : String(c.label)].join('\u0001');
  }
  // c: {w,h,radius,fontSize,z,metric,icon,filter,fill,border,labelColor,label,hit,routeOwner,
  //     originX,originY,hasOrigin}; initial: {cx,cy,scale,rotation,opacity,mask,seedMask} | null
  card(owner, key, c, initial, hash) {
    if (owner == null || !key || !c || !(c.w > 0) || !(c.h > 0)) return false;
    let idx = this.find(owner, key);
    const created = idx < 0;
    if (created) {
      if (!this.freeSlots.length) return false;
      idx = this.freeSlots.pop();
      const l = newLayer();
      l.owner = trunc(owner, OWNER_LEN); l.key = trunc(key, KEY_LEN);
      l.model[2] = l.present[2] = 1;
      l.model[4] = l.present[4] = 1;
      l.activeIndex = this.count;
      this.layers[idx] = l;
      this.activeSlots.push(idx);
      this.map.set(l.owner + 'ÿ' + l.key, idx);
      this.orderDirty = true;
      for (const fl of [M0, M0 + 5, M0 + 10, M0 + 15]) {
        this.modelFields[fl * MAX_LAYERS + idx] = 1;
        this.presentFields[fl * MAX_LAYERS + idx] = 1;
      }
    }
    const l = this.layers[idx];
    l.seenGeneration = this.generation;
    if (c.hasOrigin) {
      if (!created && l.hasOrigin && l.parentSlot < 0 && (l.originX !== c.originX || l.originY !== c.originY)) {
        const d = [f(c.originX - l.originX), f(c.originY - l.originY)];
        for (let k = 0; k < 2; k++) {
          if (d[k] === 0) continue;
          l.model[k] = f(l.model[k] + d[k]); l.present[k] = f(l.present[k] + d[k]); l.seed[k] = f(l.seed[k] + d[k]);
          l.anim[k].from = f(l.anim[k].from + d[k]); l.anim[k].to = f(l.anim[k].to + d[k]);
        }
        this.dirty = true;
      }
      l.originX = f(c.originX); l.originY = f(c.originY); l.hasOrigin = true;
    }
    l.hit = trunc(c.hit, HIT_LEN);
    l.routeOwner = trunc(c.routeOwner, OWNER_LEN);
    if (l.z !== c.z) this.orderDirty = true;
    l.z = c.z;
    const h = hash || this.cardHash(c);
    if (created || h !== l.contentHash) {
      l.w = c.w; l.h = c.h; l.radius = c.radius;
      l.fontSize = c.fontSize > 0 ? c.fontSize : 24;
      l.metric = c.metric; l.icon = c.icon; l.filter = c.filter;
      l.fill = c.fill >>> 0; l.border = c.border >>> 0; l.labelColor = c.labelColor >>> 0;
      l.label = trunc(c.label, LABEL_LEN);
      if (l.metric === METRIC.FPS && this.fpsLabel > 0) l.label = this.fpsLabel + ' FPS  0 UPD';
      else if (l.metric === METRIC.PERF && this.fpsLabel > 0)
        l.label = this.count + 'L  ' + this.fpsLabel + ' FPS  0 UPD  P95 ' + this.frameP95Label + 'ms';
      l.contentHash = h;
      this.rebuildTexture(l);
      this.dirty = true;
    }
    if (initial) {
      const vals = [initial.cx, initial.cy, initial.scale, initial.rotation, initial.opacity].map(f);
      for (let k = 0; k < 5; k++) {
        if (!(initial.mask & (1 << k))) continue;
        const declared = (initial.seedMask & (1 << k)) !== 0;
        const changed = !(l.seededMask & (1 << k)) || l.seed[k] !== vals[k];
        const driven = (l.movedMask & (1 << k)) || (l.soaOwnedMask & soaBitsForLegacy(k));
        l.seed[k] = vals[k];
        l.seededMask |= 1 << k;
        if (!created && !(declared && changed && !driven)) continue;
        l.model[k] = l.present[k] = vals[k];
        l.anim[k].active = false;
        if (!created) this.dirty = true;
      }
    }
    this.syncLegacy(idx);
    return true;
  }
  cardGrid(owner, prefix, hitPrefix, count, columns, x, y, cellW, cellH, card, initial) {
    if (owner == null || !prefix || !card || count < 0 || columns < 1) return 0;
    if (count > MAX_LAYERS) count = MAX_LAYERS;
    if (count > 64 && count <= this.freeSlots.length) {
      const win = this.freeSlots.splice(this.freeSlots.length - count, count);
      win.sort((a, b) => b - a);
      this.freeSlots.push(...win);
    }
    const hash = this.cardHash(card);
    let made = 0;
    for (let i = 0; i < count; i++) {
      const c = Object.assign({}, card, { hit: hitPrefix ? hitPrefix + i : card.hit, z: card.z + i });
      const at = Object.assign({ cx: 0, cy: 0, scale: 0, rotation: 0, opacity: 0, mask: 0, seedMask: 0 }, initial || {});
      at.cx = f(x + f(f((i % columns) + 0.5) * cellW));
      at.cy = f(y + f(f(Math.trunc(i / columns) + 0.5) * cellH));
      at.mask |= MASK.CX | MASK.CY;
      if (!this.card(owner, prefix + i, c, at, hash)) break;
      made++;
    }
    return made;
  }

  // ---- animate ----
  advanceLayer(l, now) {
    let changed = false;
    for (let k = 0; k < 5; k++) {
      const a = l.anim[k];
      if (!a.active) continue;
      const t = a.durationMs > 0 ? f(f(now - a.startMs) / a.durationMs) : 1;
      if (t >= 1) { l.present[k] = a.to; a.active = false; }
      else l.present[k] = f(a.from + f(f(a.to - a.from) * eased(t, a.ease)));
      changed = true;
    }
    return changed;
  }
  to(owner, key, t, now) {
    const idx = this.find(owner, key);
    if (idx < 0) return false;
    const l = this.layers[idx];
    this.advanceLayer(l, now);
    const duration = this.ink() ? 0 : t.durationMs;
    const vals = [t.cx, t.cy, t.scale, t.rotation, t.opacity].map(f);
    for (let k = 0; k < 5; k++) {
      if (!(t.mask & (1 << k))) continue;
      l.soaOwnedMask &= ~soaBitsForLegacy(k);
      l.movedMask |= 1 << k;
      l.model[k] = vals[k];
      const a = l.anim[k];
      if (duration <= 0) { l.present[k] = vals[k]; a.active = false; }
      else { a.from = l.present[k]; a.to = vals[k]; a.startMs = now; a.durationMs = duration; a.ease = t.ease; a.active = true; }
    }
    this.syncLegacy(idx);
    this.dirty = true;
    return true;
  }
  present(owner, key) {
    const i = this.find(owner, key);
    if (i < 0) return null;
    const p = this.presentFields, I = (fl) => fl * MAX_LAYERS + i;
    const m0 = p[I(M0)], m1 = p[I(M0 + 1)];
    return { cx: p[I(P_X)], cy: p[I(P_Y)], scale: f(Math.sqrt(f(f(m0 * m0) + f(m1 * m1)))),
             rotation: f(f(f(Math.atan2(m1, m0)) * 180) / F_PI), opacity: p[I(OP)] };
  }
  configure(owner, key, c) {
    const slot = this.find(owner, key);
    if (slot < 0) return false;
    const l = this.layers[slot];
    let parent = -1;
    if (c.parentKey) {
      const po = c.parentOwner != null ? c.parentOwner : owner;
      parent = this.find(po, c.parentKey);
      if (parent === slot) return false;
      for (let p = parent, depth = 0; p >= 0 && depth < 64; depth++) {
        if (p === slot) return false;
        p = this.layers[p].parentSlot;
      }
    }
    if (l.parentSlot !== parent) {
      if (l.parentSlot >= 0) this.layers[l.parentSlot].childCount--;
      if (parent >= 0) this.layers[parent].childCount++;
    }
    l.parentSlot = parent;
    this.modelFields[this.idx(A_X, slot)] = this.presentFields[this.idx(A_X, slot)] = c.anchorX;
    this.modelFields[this.idx(A_Y, slot)] = this.presentFields[this.idx(A_Y, slot)] = c.anchorY;
    l.soaOwnedMask |= (1 << A_X) | (1 << A_Y);
    if (c.matrix) {
      for (let i = 0; i < 16; i++) {
        this.modelFields[this.idx(M0 + i, slot)] = this.presentFields[this.idx(M0 + i, slot)] = c.matrix[i];
        l.soaOwnedMask |= 1 << (M0 + i);
      }
    }
    l.clipEnabled = !!c.clip;
    l.clipX = c.clip ? f(c.clip.x) : 0; l.clipY = c.clip ? f(c.clip.y) : 0;
    l.clipW = c.clip ? f(c.clip.w) : 0; l.clipH = c.clip ? f(c.clip.h) : 0;
    this.dirty = true;
    return true;
  }

  // ---- PATCH ring (env.layers.buffer / commit) ----
  commit(head) {
    head >>>= 0;
    let pending = (head - this.patchTail) >>> 0;
    if (pending > PATCH_CAPACITY) pending = PATCH_CAPACITY;
    this.sharedControl[1] = head;
    if (pending > 0) this.dirty = true;
    return pending;
  }
  drainPatches(now) {
    const head = this.sharedControl[1];
    let pending = (head - this.patchTail) >>> 0;
    if (pending > PATCH_CAPACITY) {
      this.sharedControl[3] += pending - PATCH_CAPACITY;
      this.patchTail = (head - PATCH_CAPACITY) >>> 0;
      pending = PATCH_CAPACITY;
    }
    while (this.patchTail !== head) {
      const b = (this.patchTail & (PATCH_CAPACITY - 1)) * 4;
      this.applyPatch(this.patchWords[b], this.patchFloats[b + 1], this.patchFloats[b + 2], this.patchWords[b + 3], now);
      this.patchTail = (this.patchTail + 1) >>> 0;
    }
    this.sharedControl[2] = this.patchTail;
    return pending;
  }
  applyPatch(slotField, to, duration, ease, now) {
    const slot = slotField & 0xffff, field = (slotField >>> 16) & 0xff;
    if (slot >= MAX_LAYERS || field >= FIELD_COUNT) return;
    const l = this.layers[slot];
    if (!l || l.activeIndex < 0 || this.activeSlots[l.activeIndex] !== slot) return;
    const fi = field * MAX_LAYERS + slot;
    this.modelFields[fi] = to;
    l.soaOwnedMask |= 1 << field;
    let ai = this.fieldAnimIndex.get(fi);
    if (duration <= 0 || this.ink()) {
      this.presentFields[fi] = to;
      if (ai !== undefined) this.dropFieldAnim(fi);
      return;
    }
    if (ai === undefined) {
      if (this.fieldAnims.length >= ANIM_CAPACITY) { this.presentFields[fi] = to; return; }
      ai = this.fieldAnims.length;
      this.fieldAnims.push({});
      this.fieldAnimIndex.set(fi, ai);
    }
    this.fieldAnims[ai] = { slot, field, from: this.presentFields[fi], to: f(to), startMs: now, durationMs: f(duration),
                            ease: ease <= EASE.SPRING ? ease : EASE.IN_OUT };
  }
  advanceFieldAnims(now) {
    let changed = false;
    for (let i = this.fieldAnims.length - 1; i >= 0; i--) {
      const a = this.fieldAnims[i];
      const fi = a.field * MAX_LAYERS + a.slot;
      const t = a.durationMs > 0 ? f(f(now - a.startMs) / a.durationMs) : 1;
      const done = t >= 1;
      this.presentFields[fi] = done ? a.to : f(a.from + f(f(a.to - a.from) * eased(t, a.ease)));
      changed = true;
      if (done) this.dropFieldAnim(fi);
    }
    return changed;
  }

  anyActive() {
    if (this.swipeDragging || this.swipeAnim.active || this.swipeCommitPending || this.swipeTransitionActive) return true;
    if (this.fieldAnims.length > 0) return true;
    if (this.sharedControl[1] !== this.patchTail) return true;
    for (const s of this.activeSlots) for (const a of this.layers[s].anim) if (a.active) return true;
    return false;
  }
  needsFrame() { return this.dirty || this.anyActive() || this.glPending(); }
  activeAnims() { return this.fieldAnims.length; }

  // ---- order + geometry ----
  layerOrder() {
    if (this.orderDirty) {
      this.order = this.activeSlots.slice().sort((a, b) => (this.layers[a].z - this.layers[b].z) || (a - b));
      this.orderDirty = false;
    }
    return this.order;
  }
  project(slot, lx, ly, depth = 0) {
    const p = this.presentFields, I = (fl) => fl * MAX_LAYERS + slot;
    const w = p[I(B_W)], h = p[I(B_H)];
    const x = f(lx - f(p[I(A_X)] * w)), y = f(ly - f(p[I(A_Y)] * h));
    const M = (k) => p[I(M0 + k)];
    const qx = f(f(f(M(0) * x) + f(M(4) * y)) + M(12));
    const qy = f(f(f(M(1) * x) + f(M(5) * y)) + M(13));
    let qw = f(f(f(M(3) * x) + f(M(7) * y)) + M(15));
    if (Math.abs(qw) < 1e-6) qw = qw < 0 ? f(-1e-6) : f(1e-6);
    const px = f(p[I(P_X)] + f(qx / qw)), py = f(p[I(P_Y)] + f(qy / qw));
    const parent = this.layers[slot].parentSlot;
    if (parent >= 0 && depth < 64) return this.project(parent, px, py, depth + 1);
    return [px, py];
  }
  unproject(slot, sx, sy, depth = 0) {
    const parent = this.layers[slot].parentSlot;
    if (parent >= 0 && depth < 64) {
      const q = this.unproject(parent, sx, sy, depth + 1);
      if (!q) return null;
      sx = q[0]; sy = q[1];
    }
    const p = this.presentFields, I = (fl) => fl * MAX_LAYERS + slot;
    const M = (k) => p[I(M0 + k)];
    const a = M(0), b = M(4), c = M(12), d = M(1), ff = M(5), g = M(13), h = M(3), i = M(7), j = M(15);
    const mul = (u, v) => f(u * v), sub = (u, v) => f(u - v), add = (u, v) => f(u + v);
    const A = sub(mul(ff, j), mul(g, i)), B = sub(mul(c, i), mul(b, j)), C = sub(mul(b, g), mul(c, ff));
    const D = sub(mul(g, h), mul(d, j)), E = sub(mul(a, j), mul(c, h)), F = sub(mul(c, d), mul(a, g));
    const G = sub(mul(d, i), mul(ff, h)), H = sub(mul(b, h), mul(a, i)), II = sub(mul(a, ff), mul(b, d));
    const det = add(add(mul(a, A), mul(b, D)), mul(c, G));
    if (Math.abs(det) < 1e-8) return null;
    const x = f(sx - p[I(P_X)]), y = f(sy - p[I(P_Y)]);
    const qx = add(add(mul(A, x), mul(B, y)), C), qy = add(add(mul(D, x), mul(E, y)), F);
    const qw = add(add(mul(G, x), mul(H, y)), II);
    if (Math.abs(qw) < 1e-8) return null;
    return [f(f(qx / qw) + f(p[I(A_X)] * p[I(B_W)])), f(f(qy / qw) + f(p[I(A_Y)] * p[I(B_H)]))];
  }
  insideClips(slot, sx, sy) {
    for (let p = slot, depth = 0; p >= 0 && depth < 64; p = this.layers[p].parentSlot, depth++) {
      const l = this.layers[p];
      if (!l.clipEnabled) continue;
      const q = this.unproject(p, sx, sy);
      if (!q) return false;
      if (q[0] < l.clipX || q[1] < l.clipY || q[0] >= f(l.clipX + l.clipW) || q[1] >= f(l.clipY + l.clipH)) return false;
    }
    return true;
  }
  pointInLayer(slot, x, y) {
    const l = this.layers[slot];
    if (!l.hit || this.presentFields[this.idx(OP, slot)] <= f(0.02)) return false;
    if (!this.insideClips(slot, x, y)) return false;
    const q = this.unproject(slot, x, y);
    if (!q) return false;
    return q[0] >= 0 && q[0] < l.w && q[1] >= 0 && q[1] < l.h;
  }
  // -> {hit, owner} | null
  hitTest(x, y) {
    const order = this.layerOrder();
    for (let i = order.length - 1; i >= 0; i--) {
      if (!this.pointInLayer(order[i], x, y)) continue;
      const l = this.layers[order[i]];
      return { hit: l.hit, owner: l.routeOwner };
    }
    return null;
  }
  debugHit(hit, x, y) {
    const order = this.layerOrder();
    let out = '';
    for (let i = order.length - 1; i >= 0; i--) {
      const slot = order[i], l = this.layers[slot];
      if (l.hit !== hit) continue;
      const q = this.unproject(slot, x, y);
      out += l.owner + '|' + l.key + ' order=' + i + ' opacity=' + this.presentFields[this.idx(OP, slot)].toFixed(2) +
        ' clip=' + (this.insideClips(slot, x, y) ? 1 : 0) + ' local=' + (q ? '' : '(no)') +
        (q ? q[0] : -1).toFixed(0) + ',' + (q ? q[1] : -1).toFixed(0) + ' size=' + l.w + 'x' + l.h + '\n';
    }
    return out;
  }
  // Every tappable layer, back to front (layer_engine_hit_layers).
  hitLayers() {
    const out = [];
    for (const slot of this.layerOrder()) {
      const l = this.layers[slot];
      if (!l.hit || this.presentFields[this.idx(OP, slot)] <= f(0.02)) continue;
      const pts = [this.project(slot, 0, 0), this.project(slot, l.w, 0), this.project(slot, 0, l.h), this.project(slot, l.w, l.h)];
      let x0 = pts[0][0], y0 = pts[0][1], x1 = x0, y1 = y0;
      for (const q of pts) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); }
      const rx = Math.round(x0), ry = Math.round(y0);
      out.push({ hit: l.hit, owner: l.routeOwner, x: rx, y: ry, w: Math.round(x1) - rx, h: Math.round(y1) - ry });
    }
    return out;
  }

  // ---- the scene, as engine/trace.c dump_scene writes it ----
  sceneJson(num) {
    const parts = [];
    const p = this.presentFields;
    const hex = (c) => '#' + [c & 0xff, (c >>> 8) & 0xff, (c >>> 16) & 0xff, (c >>> 24) & 0xff]
      .map(v => v.toString(16).padStart(2, '0')).join('');
    for (const slot of this.layerOrder()) {
      const l = this.layers[slot], I = (fl) => fl * MAX_LAYERS + slot;
      let s = '{"key":' + JSON.stringify(l.key) + ',"owner":' + JSON.stringify(l.owner);
      if (l.hit) s += ',"hit":' + JSON.stringify(l.hit);
      s += ',"z":' + l.z;
      s += ',"x":' + num(p[I(P_X)]) + ',"y":' + num(p[I(P_Y)]) + ',"w":' + num(p[I(B_W)]) + ',"h":' + num(p[I(B_H)]);
      s += ',"ax":' + num(p[I(A_X)]) + ',"ay":' + num(p[I(A_Y)]);
      let ident = true;
      for (let k = 0; k < 16; k++) if (Math.abs(f(p[I(M0 + k)] - ((k % 5 === 0) ? 1 : 0))) > f(1e-6)) ident = false;
      if (!ident) {
        const m = [];
        for (let k = 0; k < 16; k++) m.push(num(p[I(M0 + k)]));
        s += ',"m":[' + m.join(',') + ']';
      }
      s += ',"o":' + num(p[I(OP)]);
      if (l.clipEnabled) s += ',"clip":[' + [l.clipX, l.clipY, l.clipW, l.clipH].map(num).join(',') + ']';
      if (l.parentSlot >= 0) s += ',"parent":' + JSON.stringify(this.layers[l.parentSlot].key);
      if (l.radius) s += ',"radius":' + l.radius;
      if (l.fill) s += ',"fill":"' + hex(l.fill) + '"';
      if (l.border) s += ',"border":"' + hex(l.border) + '"';
      if (l.label) s += ',"label":' + JSON.stringify(l.label) + ',"font":' + l.fontSize;
      if (l.content) s += ',"tex":{"w":' + l.content.w + ',"h":' + l.content.h + ',"v":' + l.content.version + '}';
      parts.push(s + '}');
    }
    return '"layers":[' + parts.join(',') + ']';
  }

  // ---- swipe ----
  swipeVisible() { return this.swipeDragging || this.swipeAnim.active || this.swipeCommitPending || this.swipeTransitionActive; }
  settling() { return this.swipeVisible(); }
  whenIdle() { if (!this.settling()) { this.repaintRequested = true; return; } this.renderWhenIdle = true; }
  takeRepaint() { if (!this.repaintRequested) return false; this.repaintRequested = false; return true; }
  swipe(dx, y, h, sampleMs, prevDx, prevMs) {
    if (this.swipeTransitionActive && !this.swipeDragging) return false;
    const limit = this.fb.w;
    dx = f(dx);
    if (dx < -limit) dx = -limit;
    if (dx > limit) dx = limit;
    this.swipeAnim.active = false;
    if (!this.swipeDragging) { this.swipeLinks = []; this.swipeSnapshotCards = false; }
    let raw = 0;
    const dt = sampleMs - prevMs;
    if (dt > 0 && dt <= 50) {
      raw = f(f(dx - f(prevDx)) / dt);
      const maxV = limit > 0 ? f(limit / 24) : 0;
      if (raw < -maxV) raw = -maxV;
      if (raw > maxV) raw = maxV;
    } else if (this.swipeHasSample && sampleMs > this.swipeSampleMs && sampleMs - this.swipeSampleMs <= 50) {
      raw = f(f(dx - this.swipeSampleX) / (sampleMs - this.swipeSampleMs));
    }
    if (!this.swipeHasSample || f(raw * this.swipeVelocityX) <= 0) this.swipeVelocityX = raw;
    else this.swipeVelocityX = f(f(this.swipeVelocityX * f(0.6)) + f(raw * f(0.4)));
    this.swipeSampleX = dx;
    this.swipeSampleMs = sampleMs;
    if (!this.swipeHasSample) this.swipeX = this.ink() ? 0 : dx;
    this.swipeHasSample = true;
    this.swipeDragging = true;
    if (y < 0) y = 0;
    if (h < 1) h = this.fb.h;
    if (y + h > this.fb.h) h = this.fb.h - y;
    this.swipeY = y; this.swipeH = h;
    this.dirty = true;
    return true;
  }
  captureSnapshot() {
    const w = this.fb.w, h = this.swipeH;
    if (w <= 0 || h <= 0) return false;
    this.swipeSnapshot = this.fb.pixels.slice(this.swipeY * w, (this.swipeY + h) * w);
    this.swipeSnapshotValid = true;
    return true;
  }
  swipeReveal(direction) {
    if (!this.swipeDragging || !direction) return 0;
    if (this.swipeTransitionActive || this.swipeCommitPending) return 1;
    if (!this.captureSnapshot()) return 0;
    this.swipeDirection = direction < 0 ? -1 : 1;
    this.swipeCommitPending = true;
    this.swipeBaseReady = false;
    this.dirty = true;
    return 1;
  }
  swipeRevealBand(direction, band, w, h) {
    if (!band || !this.swipeDragging || !direction) return false;
    if (this.swipeTransitionActive || this.swipeCommitPending) return false;
    if (w !== this.fb.w || h !== this.swipeH) return false;
    if (this.count && !this.baseValid) return false;
    if (!this.ensureBase() || !this.captureSnapshot()) return false;
    const fbp = this.fb.pixels;
    if (!this.count) this.base.set(fbp);
    for (let y = 0; y < h; y++) {
      const row = band.subarray(y * w, y * w + w);
      fbp.set(row, (this.swipeY + y) * w);
      this.base.set(row, (this.swipeY + y) * w);
    }
    this.baseValid = true; this.baseVersion++;
    this.swipeDirection = direction < 0 ? -1 : 1;
    this.swipeCommitPending = false;
    this.swipeTransitionActive = true;
    this.swipeIncomingCached = true;
    this.swipeBaseReady = true;
    this.damageFull = true;
    this.dirty = true;
    return true;
  }
  swipeEnd(direction, now) {
    if (direction && !this.swipeSnapshotValid) { if (!this.captureSnapshot()) direction = 0; }
    this.advanceSwipe(now);
    this.swipeDragging = false;
    this.swipeHasSample = false;
    this.swipeVelocityX = 0;
    this.swipeCancelRepaint = direction === 0 && this.swipeTransitionActive;
    if (!direction && this.swipeCommitPending && !this.swipeTransitionActive) {
      this.swipeCommitPending = false; this.swipeBaseReady = false; this.swipeSnapshotValid = false;
    }
    if (direction) this.swipeDirection = direction;
    const A = this.swipeAnim;
    A.from = this.swipeX;
    A.to = direction ? -direction * this.fb.w : 0;
    A.startMs = now;
    const remaining = Math.abs(f(A.to - A.from));
    const fraction = this.fb.w > 0 ? f(remaining / this.fb.w) : 1;
    let duration = Math.trunc(f(150 + f(150 * fraction)));
    if (duration < 150) duration = 150;
    if (duration > 300) duration = 300;
    if (this.ink()) duration = 0;
    A.durationMs = duration;
    A.ease = EASE.OUT;
    A.active = Math.abs(f(A.to - A.from)) > 0.5;
    if (direction && !this.swipeTransitionActive && !this.swipeCommitPending) {
      this.swipeCommitPending = true; this.swipeBaseReady = false;
    }
    if (direction && this.swipeCommitPending) this.repaintRequested = true;
    if (!A.active && !direction) {
      this.swipeX = 0;
      if (this.swipeCancelRepaint) { this.swipeCancelRepaint = false; this.repaintRequested = true; }
    }
    this.dirty = true;
    return true;
  }
  swipeBand(y, h, dirs, far) {
    if (y < 0) { h += y; y = 0; }
    if (y + h > this.fb.h) h = this.fb.h - y;
    this.swipeBandY = y; this.swipeBandH = h > 0 ? h : 0;
    this.swipeBandDirs = dirs; this.swipeBandFar = far > 0 ? far : 72;
    this.swipeBandGeneration = this.generation;
  }
  swipeHeader(owner, fromKey, toKey, direction, lift) {
    if (!direction) return false;
    const fi = this.find(owner, fromKey), ti = this.find(owner, toKey);
    if (fi < 0 || ti < 0) return false;
    let link = this.swipeLinks.find(k => !k.moveOne && k.owner === owner && k.fromKey === fromKey && k.toKey === toKey);
    if (!link) {
      if (this.swipeLinks.length >= MAX_SWIPE_LINKS) return false;
      link = {}; this.swipeLinks.push(link);
    }
    Object.assign(link, { owner, fromKey, toKey, fromCy: this.layers[fi].model[1], toCy: this.layers[ti].model[1],
                          lift: Math.abs(f(lift)), direction: direction < 0 ? -1 : 1, moveOne: false });
    this.applySwipeHeaderAtX();
    return true;
  }
  swipeMove(owner, key, fcx, fcy, tcx, tcy, fop, top, fsc, tsc) {
    const li = this.find(owner, key);
    if (li < 0) return false;
    let link = this.swipeLinks.find(k => k.moveOne && k.owner === owner && k.toKey === key);
    if (!link) {
      if (this.swipeLinks.length >= MAX_SWIPE_LINKS) return false;
      link = {}; this.swipeLinks.push(link);
    }
    for (const k of Object.keys(link)) delete link[k];
    Object.assign(link, { owner, toKey: key, fromCx: f(fcx), fromCy: f(fcy), toCx: f(tcx), toCy: f(tcy),
                          fromOpacity: f(fop), toOpacity: f(top), fromScale: f(fsc), toScale: f(tsc), moveOne: true });
    const l = this.layers[li];
    l.model[0] = tcx; l.model[1] = tcy; l.model[2] = tsc; l.model[4] = top;
    this.applySwipeHeaderAtX();
    return true;
  }
  applySwipeHeader(progress) {
    if (!this.swipeLinks.length) return;
    progress = progress < 0 ? 0 : progress > 1 ? 1 : progress;
    const lerp = (a, b) => f(a + f(f(b - a) * progress));
    for (const k of this.swipeLinks) {
      if (k.moveOne) {
        const li = this.find(k.owner, k.toKey);
        if (li < 0) continue;
        const l = this.layers[li];
        l.anim[0].active = l.anim[1].active = l.anim[2].active = l.anim[4].active = false;
        l.present[0] = lerp(k.fromCx, k.toCx); l.present[1] = lerp(k.fromCy, k.toCy);
        l.present[2] = lerp(k.fromScale, k.toScale); l.present[4] = lerp(k.fromOpacity, k.toOpacity);
        this.syncLegacy(li);
        continue;
      }
      const fi = this.find(k.owner, k.fromKey), ti = this.find(k.owner, k.toKey);
      if (fi < 0 || ti < 0) continue;
      const fr = this.layers[fi], to = this.layers[ti];
      fr.anim[1].active = fr.anim[4].active = false;
      to.anim[1].active = to.anim[4].active = false;
      fr.present[1] = f(k.fromCy - f(f(k.lift * k.direction) * progress));
      fr.present[4] = f(1 - progress);
      to.present[1] = f(k.toCy + f(f(k.lift * k.direction) * f(1 - progress)));
      to.present[4] = progress;
      this.syncLegacy(fi); this.syncLegacy(ti);
    }
    this.dirty = true;
  }
  applySwipeHeaderAtX() {
    const w = this.fb ? this.fb.w : 0;
    this.applySwipeHeader(w > 0 ? f(Math.abs(this.swipeX) / w) : 0);
  }
  advanceSwipe(now) {
    this.advanceSwipeInner(now);
    if (this.renderWhenIdle && !this.settling()) { this.renderWhenIdle = false; this.repaintRequested = true; }
  }
  advanceSwipeInner(now) {
    if (this.swipeDragging && this.ink()) { this.swipeX = 0; this.applySwipeHeaderAtX(); return; }
    if (this.swipeDragging && this.swipeHasSample) {
      const age = now - this.swipeSampleMs;
      let lead = 0;
      if (age >= 0 && age <= 40) { lead = f(age + 4); if (lead > 12) lead = 12; }
      let pred = f(this.swipeVelocityX * lead);
      const maxP = f(this.fb.w * f(0.06));
      if (pred < -maxP) pred = -maxP;
      if (pred > maxP) pred = maxP;
      let x = f(this.swipeSampleX + pred);
      const limit = this.fb.w;
      if (x < -limit) x = -limit;
      if (x > limit) x = limit;
      this.swipeX = x;
      this.applySwipeHeaderAtX();
      return;
    }
    const A = this.swipeAnim;
    if (!A.active) return;
    if (this.swipeCommitPending) { A.startMs = now; return; }
    const t = A.durationMs > 0 ? f(f(now - A.startMs) / A.durationMs) : 1;
    if (t >= 1) {
      this.swipeX = A.to;
      this.applySwipeHeaderAtX();
      this.swipeLinks = [];
      A.active = false;
      if (this.swipeTransitionActive && !this.swipeCancelRepaint && this.swipeIncomingCached) {
        this.swipeIncomingCached = false;
        this.repaintRequested = true;
        this.swipeCleanupOnRender = true;
        return;
      }
      if (this.swipeTransitionActive && !this.swipeCancelRepaint) {
        this.swipeTransitionActive = false; this.swipeSnapshotValid = false; this.swipeX = 0;
      }
      if (this.swipeCancelRepaint) {
        this.swipeCancelRepaint = false; this.repaintRequested = true; this.swipeCleanupOnRender = true;
      }
      return;
    }
    this.swipeX = f(A.from + f(f(A.to - A.from) * eased(t, A.ease)));
    this.applySwipeHeaderAtX();
  }

  // ---- damage ----
  damageAdd(box) {
    if (box[2] <= box[0] || box[3] <= box[1]) return;
    if (!this.damageAny) { this.damageBox = box.slice(); this.damageAny = true; return; }
    const d = this.damageBox;
    if (box[0] < d[0]) d[0] = box[0];
    if (box[1] < d[1]) d[1] = box[1];
    if (box[2] > d[2]) d[2] = box[2];
    if (box[3] > d[3]) d[3] = box[3];
  }
  screenBox(slot) {
    const l = this.layers[slot];
    if (!l.content || this.presentFields[this.idx(OP, slot)] <= f(0.001)) return [0, 0, 0, 0];
    const q = [this.project(slot, 0, 0), this.project(slot, 0, l.h), this.project(slot, l.w, 0), this.project(slot, l.w, l.h)];
    let minx = q[0][0], maxx = minx, miny = q[0][1], maxy = miny;
    for (const p of q) { minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]); miny = Math.min(miny, p[1]); maxy = Math.max(maxy, p[1]); }
    let x0 = Math.floor(minx), x1 = Math.ceil(maxx), y0 = Math.floor(miny), y1 = Math.ceil(maxy);
    if (x0 < 0) x0 = 0;
    if (y0 < 0) y0 = 0;
    if (x1 > this.fb.w) x1 = this.fb.w;
    if (y1 > this.fb.h) y1 = this.fb.h;
    if (x1 <= x0 || y1 <= y0) return [0, 0, 0, 0];
    return [x0, y0, x1, y1];
  }
  damageSig(slot) {
    const l = this.layers[slot], t = l.content, p = this.presentFields;
    const parts = [t ? t.uid : 0, t ? t.signature : '', t ? t.version : 0, l.w, l.h, l.z, p[this.idx(OP, slot)]];
    const FIELDS = [P_X, P_Y, B_W, B_H, A_X, A_Y, M0, M0 + 1, M0 + 3, M0 + 4, M0 + 5, M0 + 7, M0 + 12, M0 + 13, M0 + 15];
    for (let a = slot, depth = 0; a >= 0 && depth < 64; a = this.layers[a].parentSlot, depth++) {
      const A = this.layers[a];
      for (const fl of FIELDS) parts.push(p[fl * MAX_LAYERS + a]);
      parts.push(A.parentSlot, A.clipEnabled ? 1 : 0);
      if (A.clipEnabled) parts.push(A.clipX, A.clipY, A.clipW, A.clipH);
    }
    return parts.join(',');
  }
  collectDamage() {
    const full = this.damageFull || this.damageStale || !this.damageEnabled;
    for (const slot of this.activeSlots) {
      const l = this.layers[slot];
      if (this.glFrameRan && l.content && l.content.glSurface) l.damageForce = true;
      const sig = this.damageSig(slot);
      if (!full && l.damageValid && !l.damageForce && sig === l.damageSig) continue;
      const box = this.screenBox(slot);
      if (!full) {
        if (l.damageValid) this.damageAdd(l.damageBox);
        this.damageAdd(box);
      }
      l.damageBox = box; l.damageSig = sig; l.damageValid = true; l.damageForce = false;
    }
    const visible = this.swipeVisible();
    let swipeSig = 0;
    const viewport = [0, this.swipeY, this.fb.w, this.swipeY + this.swipeH];
    if (visible) swipeSig = [Math.round(this.swipeX), this.swipeDirection,
      (this.swipeTransitionActive ? 1 : 0) | (this.swipeSnapshotValid ? 2 : 0), this.swipeY, this.swipeH].join(',');
    if (swipeSig !== this.swipeDamageSig) {
      this.damageAdd(this.swipeDamageBox);
      if (visible) this.damageAdd(viewport);
    }
    if (visible && this.damageAny) this.damageAdd(viewport);
    this.swipeDamageSig = swipeSig;
    this.swipeDamageBox = visible ? viewport : [0, 0, 0, 0];
    if (full) this.damageFull = true;
    this.damageStale = false;
    this.glFrameRan = false;
  }
  takeDamage() {
    let out, any = false;
    if (this.damageFull) { out = [0, 0, this.fb.w, this.fb.h]; any = true; }
    else if (this.damageAny) { out = this.damageBox.slice(); any = true; }
    else out = [0, 0, 0, 0];
    this.lastDamage = out; this.lastDamageAny = any;
    this.frontValid = false;
    this.damageFull = false; this.damageAny = false;
    return any ? out : null;
  }
  damage() {
    if (!this.lastDamageAny) return null;
    const d = this.lastDamage;
    return { x: d[0], y: d[1], w: d[2] - d[0], h: d[3] - d[1] };
  }

  // ---- fps (sample_fps) ----
  sampleFps(now) {
    if (this.fpsLastFrameMs && now - this.fpsLastFrameMs < 4) return false;
    let interval = this.fpsLastFrameMs ? now - this.fpsLastFrameMs : 0;
    if (interval > 500) { this.fpsWindowStartMs = now; this.fpsWindowFrames = 0; this.frameSamples = []; interval = 0; }
    if (interval > 0 && this.frameSamples.length < MAX_FRAME_SAMPLES) this.frameSamples.push(interval);
    this.fpsLastFrameMs = now;
    if (!this.fpsWindowStartMs) this.fpsWindowStartMs = now;
    this.fpsWindowFrames++;
    const elapsed = now - this.fpsWindowStartMs;
    if (elapsed < 500) return false;
    const n = this.frameSamples.length;
    this.fps = elapsed > 0 ? f(f(n * 1000) / elapsed) : 0;
    if (n > 0) {
      const ordered = this.frameSamples.slice().sort((a, b) => a - b);
      let i = Math.trunc((n * 95 + 99) / 100) - 1;
      if (i < 0) i = 0;
      if (i >= n) i = n - 1;
      this.frameP95Ms = ordered[i];
      this.frameWorstMs = ordered[n - 1];
    }
    this.fpsWindowStartMs = now; this.fpsWindowFrames = 0; this.frameSamples = [];
    const rounded = Math.floor(f(this.fps + 0.5)), p95 = Math.floor(this.frameP95Ms + 0.5), worst = Math.floor(this.frameWorstMs + 0.5);
    if (rounded === this.fpsLabel && p95 === this.frameP95Label && worst === this.frameWorstLabel &&
        this.count === this.metricCountLabel) return false;
    this.fpsLabel = rounded; this.frameP95Label = p95; this.frameWorstLabel = worst; this.metricCountLabel = this.count;
    let changed = false;
    for (const s of this.activeSlots) {
      const l = this.layers[s];
      if (l.metric === METRIC.FPS) l.label = rounded + ' FPS  0 UPD';
      else if (l.metric === METRIC.PERF) l.label = this.count + 'L  ' + rounded + ' FPS  0 UPD  P95 ' + p95 + 'ms';
      else continue;
      this.rebuildTexture(l);
      changed = true;
    }
    return changed;
  }

  // ---- the software compositor (layer_cpu.c) ----
  ensureBase() {
    const n = this.fb.w * this.fb.h;
    if (!this.base || this.base.length !== n) {
      this.base = new Uint32Array(n); this.front = null; this.frontValid = false; this.baseValid = false;
    }
    return true;
  }
  restoreBase() { if (this.ensureBase() && this.baseValid) this.fb.pixels.set(this.base); }
  advanceModel(now) {
    this.runAppGL(now);
    this.sampleFps(now);
    this.drainPatches(now);
    this.advanceFieldAnims(now);
    for (const s of this.activeSlots) { this.advanceLayer(this.layers[s], now); this.syncLegacy(s); }
    this.dirty = false;
  }
  compositeLayer(slot, rect) {
    const l = this.layers[slot];
    const opacity = this.presentFields[this.idx(OP, slot)];
    if (!l.content || !l.content.pixels || opacity <= f(0.001)) return;
    const box = this.screenBox(slot);
    if (box[2] <= box[0]) return;
    const x0 = Math.max(box[0], rect[0]), y0 = Math.max(box[1], rect[1]);
    const x1 = Math.min(box[2], rect[2]), y1 = Math.min(box[3], rect[3]);
    if (x1 <= x0 || y1 <= y0) return;
    const tex = l.content.pixels, tw = l.content.w, th = l.content.h, fbp = this.fb.pixels, W = this.fb.w;
    // A GL surface is stretched over its card, as a GL compositor samples it
    // (an app may render at a lower resolution than the card): nearest
    // texel, the mapping berrry_gl_read uses when a CPU compositor bakes it.
    if (l.content.glSurface && (tw !== l.w || th !== l.h)) { this.compositeScaled(slot, rect, x0, y0, x1, y1, opacity); return; }
    // Fast path: no parent, no clip, a pure translate (+ the card's own
    // anchor): one texel per pixel, the same mapping as the general path.
    const p = this.presentFields, I = (fl) => fl * MAX_LAYERS + slot;
    const simple = l.parentSlot < 0 && !l.clipEnabled && p[I(M0)] === 1 && p[I(M0 + 5)] === 1 &&
      p[I(M0 + 1)] === 0 && p[I(M0 + 4)] === 0 && p[I(M0 + 3)] === 0 && p[I(M0 + 7)] === 0 && p[I(M0 + 15)] === 1;
    if (simple) {
      const ox = f(f(p[I(P_X)] + p[I(M0 + 12)]) - f(p[I(A_X)] * p[I(B_W)]));
      const oy = f(f(p[I(P_Y)] + p[I(M0 + 13)]) - f(p[I(A_Y)] * p[I(B_H)]));
      for (let y = y0; y < y1; y++) {
        const sy = Math.trunc(f(f(y + 0.5) - oy));
        if (sy < 0 || sy >= l.h || sy >= th) continue;
        for (let x = x0; x < x1; x++) {
          const sx = Math.trunc(f(f(x + 0.5) - ox));
          if (sx < 0 || sx >= l.w || sx >= tw) continue;
          const s = tex[sy * tw + sx], a = s >>> 24;
          if (a === 255 && opacity === 1) fbp[y * W + x] = s;
          else if (a) blend(fbp, y * W + x, s, opacity);
        }
      }
      return;
    }
    const sep = this.separable(slot, x0, x1, y0, y1);
    if (sep) {
      for (let y = y0; y < y1; y++) {
        const qy = sep.rows[y - y0];
        if (qy !== qy) continue;
        const sy = Math.trunc(qy);
        if (sy < 0 || sy >= l.h || sy >= th) continue;
        for (let x = x0; x < x1; x++) {
          const qx = sep.cols[x - x0];
          if (qx !== qx) continue;
          const sx = Math.trunc(qx);
          if (sx >= 0 && sx < l.w && sx < tw) {
            const s = tex[sy * tw + sx];
            if ((s >>> 24) === 255 && opacity === 1) fbp[y * W + x] = s;
            else blend(fbp, y * W + x, s, opacity);
          }
        }
      }
      return;
    }
    const walk = this.chainWalker(slot), q = [0, 0];
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (!walk(x + 0.5, y + 0.5, q)) continue;           // insideClips + unproject
        const sx = Math.trunc(q[0]), sy = Math.trunc(q[1]);
        if (sx >= 0 && sx < l.w && sy >= 0 && sy < l.h && sx < tw && sy < th) {
          const s = tex[sy * tw + sx];
          if ((s >>> 24) === 255 && opacity === 1) fbp[y * W + x] = s;
          else blend(fbp, y * W + x, s, opacity);
        }
      }
    }
  }

  // insideClips(slot) && unproject(slot) for many points: the same float
  // operations in the same order, with each level's inverse worked out once
  // instead of per pixel. walk(sx, sy, out) -> false when clipped or singular.
  chainWalker(slot) {
    const { lv, singular } = this.chainLevels(slot);
    const n = lv.length, mul = (u, v) => f(u * v), add = (u, v) => f(u + v);
    return (sx, sy, out) => {
      if (singular) return false;
      for (let k = 0; k < n; k++) {
        const v = lv[k];
        const x = f(sx - v.px), y = f(sy - v.py);
        const qw = add(add(mul(v.G, x), mul(v.H, y)), v.II);
        if (Math.abs(qw) < 1e-8) return false;
        sx = f(f(add(add(mul(v.A, x), mul(v.B, y)), v.C) / qw) + v.ax);
        sy = f(f(add(add(mul(v.D, x), mul(v.E, y)), v.F) / qw) + v.ay);
        if (v.clip && (sx < v.cx0 || sy < v.cy0 || sx >= v.cx1 || sy >= v.cy1)) return false;
      }
      out[0] = sx; out[1] = sy;
      return true;
    };
  }
  // The walk of a chain with no rotation, skew or perspective at any level
  // (cofactors B = D = G = H = 0) splits per axis: x' needs only x, y' only y,
  // and each clip test splits too. Same float operations, the cross terms
  // being exact zeros. -> {cols: Float64Array (NaN = out), rows} or null.
  separable(slot, x0, x1, y0, y1) {
    const { lv, singular } = this.chainLevels(slot);
    if (singular) return null;
    for (const v of lv) if (v.B !== 0 || v.D !== 0 || v.G !== 0 || v.H !== 0 || Math.abs(v.II) < 1e-8) return null;
    const mul = (u, v) => f(u * v), add = (u, v) => f(u + v);
    const axis = (s, X) => {
      for (const v of lv) {
        const d = f(s - (X ? v.px : v.py));
        s = X ? f(f(add(add(mul(v.A, d), 0), v.C) / v.II) + v.ax) : f(f(add(add(0, mul(v.E, d)), v.F) / v.II) + v.ay);
        if (v.clip && (X ? (s < v.cx0 || s >= v.cx1) : (s < v.cy0 || s >= v.cy1))) return NaN;
      }
      return s;
    };
    const cols = new Float64Array(x1 - x0), rows = new Float64Array(y1 - y0);
    for (let x = x0; x < x1; x++) cols[x - x0] = axis(x + 0.5, true);
    for (let y = y0; y < y1; y++) rows[y - y0] = axis(y + 0.5, false);
    return { cols, rows };
  }
  chainLevels(slot) {
    const chain = [];
    for (let s = slot, d = 0; s >= 0 && d < 65; s = this.layers[s].parentSlot, d++) chain.unshift(s);
    const p = this.presentFields, mul = (u, v) => f(u * v), sub = (u, v) => f(u - v), add = (u, v) => f(u + v);
    const lv = [];
    let singular = false;
    for (const s of chain) {
      const I = (fl) => fl * MAX_LAYERS + s, M = (k) => p[I(M0 + k)], L = this.layers[s];
      const a = M(0), b = M(4), c = M(12), d = M(1), ff = M(5), g = M(13), h = M(3), i = M(7), j = M(15);
      const A = sub(mul(ff, j), mul(g, i)), B = sub(mul(c, i), mul(b, j)), C = sub(mul(b, g), mul(c, ff));
      const D = sub(mul(g, h), mul(d, j)), E = sub(mul(a, j), mul(c, h)), F = sub(mul(c, d), mul(a, g));
      const G = sub(mul(d, i), mul(ff, h)), H = sub(mul(b, h), mul(a, i)), II = sub(mul(a, ff), mul(b, d));
      const det = add(add(mul(a, A), mul(b, D)), mul(c, G));
      if (Math.abs(det) < 1e-8) singular = true;
      lv.push({ A, B, C, D, E, F, G, H, II, px: p[I(P_X)], py: p[I(P_Y)], ax: f(p[I(A_X)] * p[I(B_W)]), ay: f(p[I(A_Y)] * p[I(B_H)]),
                clip: L.clipEnabled, cx0: L.clipX, cy0: L.clipY, cx1: f(L.clipX + L.clipW), cy1: f(L.clipY + L.clipH) });
    }
    return { lv, singular };
  }
  compositeScaled(slot, rect, x0, y0, x1, y1, opacity) {
    const l = this.layers[slot], t = l.content, tex = t.pixels, tw = t.w, th = t.h, fbp = this.fb.pixels, W = this.fb.w;
    const p = this.presentFields, I = (fl) => fl * MAX_LAYERS + slot;
    if (l.parentSlot < 0 && !l.clipEnabled && p[I(M0)] === 1 && p[I(M0 + 5)] === 1 && p[I(M0 + 1)] === 0 &&
        p[I(M0 + 4)] === 0 && p[I(M0 + 3)] === 0 && p[I(M0 + 7)] === 0 && p[I(M0 + 15)] === 1) {
      const ox = f(f(p[I(P_X)] + p[I(M0 + 12)]) - f(p[I(A_X)] * p[I(B_W)]));
      const oy = f(f(p[I(P_Y)] + p[I(M0 + 13)]) - f(p[I(A_Y)] * p[I(B_H)]));
      const col = new Int32Array(x1 - x0);
      for (let x = x0; x < x1; x++) {
        const lx = Math.trunc(f(f(x + 0.5) - ox));
        col[x - x0] = lx < 0 || lx >= l.w ? -1 : Math.trunc(lx * tw / l.w);
      }
      for (let y = y0; y < y1; y++) {
        const ly = Math.trunc(f(f(y + 0.5) - oy));
        if (ly < 0 || ly >= l.h) continue;
        const row = Math.trunc(ly * th / l.h) * tw, d = y * W;
        for (let x = x0; x < x1; x++) {
          const cx = col[x - x0];
          if (cx < 0) continue;
          const s = tex[row + cx];
          if ((s >>> 24) === 255 && opacity === 1) fbp[d + x] = s;
          else if (s >>> 24) blend(fbp, d + x, s, opacity);
        }
      }
      return;
    }
    const sep = this.separable(slot, x0, x1, y0, y1);
    if (sep) {
      const col = new Int32Array(x1 - x0);
      for (let x = x0; x < x1; x++) {
        const qx = sep.cols[x - x0], lx = Math.trunc(qx);
        col[x - x0] = qx !== qx || lx < 0 || lx >= l.w ? -1 : Math.trunc(lx * tw / l.w);
      }
      for (let y = y0; y < y1; y++) {
        const qy = sep.rows[y - y0], ly = Math.trunc(qy);
        if (qy !== qy || ly < 0 || ly >= l.h) continue;
        const row = Math.trunc(ly * th / l.h) * tw, d = y * W;
        for (let x = x0; x < x1; x++) {
          const cx = col[x - x0];
          if (cx < 0) continue;
          const s = tex[row + cx];
          if ((s >>> 24) === 255 && opacity === 1) fbp[d + x] = s;
          else blend(fbp, d + x, s, opacity);
        }
      }
      return;
    }
    const walk = this.chainWalker(slot), q = [0, 0];
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        if (!walk(x + 0.5, y + 0.5, q)) continue;
        const lx = Math.trunc(q[0]), ly = Math.trunc(q[1]);
        if (lx < 0 || lx >= l.w || ly < 0 || ly >= l.h) continue;
        const s = tex[Math.trunc(ly * th / l.h) * tw + Math.trunc(lx * tw / l.w)];
        if ((s >>> 24) === 255 && opacity === 1) fbp[y * W + x] = s;
        else blend(fbp, y * W + x, s, opacity);
      }
    }
  }
  composeSwipe() {
    if (!this.swipeVisible()) return false;
    const w = this.fb.w, fbp = this.fb.pixels, h = this.swipeH;
    if (w <= 0 || h <= 0) return false;
    const incoming = fbp.slice(this.swipeY * w, (this.swipeY + h) * w);
    const outX = Math.round(this.swipeX), inX = outX + this.swipeDirection * w;
    const bg = this.background || 0xffffffff;
    const blit = (dst, dOff, src, sOff, offset) => {
      const dx = offset > 0 ? offset : 0, sx = offset < 0 ? -offset : 0;
      let count = w - dx;
      if (w - sx < count) count = w - sx;
      if (count > 0) dst.set(src.subarray(sOff + sx, sOff + sx + count), dOff + dx);
    };
    for (let row = 0; row < h; row++) {
      const d = (this.swipeY + row) * w;
      fbp.fill(bg, d, d + w);
      if (this.swipeTransitionActive && this.swipeSnapshotValid && this.swipeSnapshot) {
        blit(fbp, d, this.swipeSnapshot, row * w, outX);
        blit(fbp, d, incoming, row * w, inX);
      } else blit(fbp, d, incoming, row * w, outX);
    }
    return true;
  }
  composeDamage(holds) {             // 0 last frame, 1 base, 2 new base
    this.collectDamage();
    const frontWasValid = this.frontValid;
    const W = this.fb.w, H = this.fb.h, fbp = this.fb.pixels;
    const rect = this.takeDamage();
    if (!rect) {
      this.frontValid = frontWasValid;
      if (holds === 2 && this.front) fbp.set(this.front);
      return false;
    }
    if (holds === 0 && this.baseValid) {
      for (let y = rect[1]; y < rect[3]; y++) fbp.set(this.base.subarray(y * W + rect[0], y * W + rect[2]), y * W + rect[0]);
    } else if (holds === 2 && this.front) {
      for (let y = 0; y < H; y++) {
        if (y < rect[1] || y >= rect[3]) { fbp.set(this.front.subarray(y * W, y * W + W), y * W); continue; }
        if (rect[0] > 0) fbp.set(this.front.subarray(y * W, y * W + rect[0]), y * W);
        if (rect[2] < W) fbp.set(this.front.subarray(y * W + rect[2], y * W + W), y * W + rect[2]);
      }
    }
    for (const slot of this.layerOrder()) {
      const b = this.layers[slot].damageBox;
      if (b[2] <= rect[0] || b[0] >= rect[2] || b[3] <= rect[1] || b[1] >= rect[3]) continue;
      this.compositeLayer(slot, rect);
    }
    this.composeSwipe();
    const full = rect[0] <= 0 && rect[1] <= 0 && rect[2] >= W && rect[3] >= H;
    if (full || frontWasValid) {
      if (!this.front) this.front = new Uint32Array(W * H);
      for (let y = rect[1]; y < rect[3]; y++) this.front.set(fbp.subarray(y * W + rect[0], y * W + rect[2]), y * W + rect[0]);
      this.frontValid = true;
    }
    return true;
  }
  // The end of a JS frame: fb holds the layer-free base the widget drew.
  captureAndComposite(now) {
    if (!this.count && !this.swipeVisible()) { this.frontValid = false; return; }
    this.ensureBase();
    const W = this.fb.w, H = this.fb.h, fbp = this.fb.pixels;
    const incremental = this.front && this.frontValid && this.baseValid && this.damageEnabled;
    if (incremental) {
      const d = diffRect(fbp, this.base, W, H);
      if (d) {
        for (let y = d[1]; y < d[3]; y++) this.base.set(fbp.subarray(y * W + d[0], y * W + d[2]), y * W + d[0]);
        this.damageAdd(d);
      }
    } else {
      this.base.set(fbp);
      this.baseValid = true;
      this.damageFull = true;
    }
    if (this.swipeCommitPending) { this.swipeCommitPending = false; this.swipeTransitionActive = true; }
    this.advanceSwipe(now);
    this.advanceModel(now);
    this.composeDamage(incremental ? 2 : 1);
  }
  // A frame with no JS: the clock moved (animations, a swipe settling).
  animateAndComposite(now) {
    if (!this.baseValid) return false;
    this.advanceSwipe(now);
    this.advanceModel(now);
    return this.composeDamage(0);
  }
}

function soaBitsForLegacy(k) {
  if (k === 0) return 1 << P_X;
  if (k === 1) return 1 << P_Y;
  if (k === 2 || k === 3) return MATRIX_MASK;
  if (k === 4) return 1 << OP;
  return 0;
}
