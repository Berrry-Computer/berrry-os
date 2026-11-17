// gps-ir-cases.cjs -- build the test cases for tools/wine/gps-ir-test.c.
//
// Each case is one GPS program variant: pixel IR (+ vertex IR or a LAYOUT),
// the RASTER/BIND-derived variant inputs, and upstream wine-assembly's own
// vertex + fragment source for it (lib/d3d9-shader.js compileNativeIR wrapped
// by lib/gpu-stream-webgl.js Executor._program), ported to GLSL 330 core with
// upstream's own WebGL2 rewrite (gpu-backend.js shader300) + a #version swap.
// gps-ir-test generates ours from the same inputs (engine/wine/gps/
// gps_ir_glsl.c), compiles both, renders both and compares pixels.
//
// Sources of IR:
//   capture lines  (tools/wine/gps-ir-capture.cjs, $GPS_IR_CAPTURE): a real
//                  executor's program, upstream source as it linked it
//   raw lines      ($GPS_IR_RAW): IR blobs seen by IR.canonical /
//                  compileNativeIR; we derive variants and run upstream's
//                  _program on a stub executor
//   fuzz           seeded generators for core PS, legacy ps_1_4 and core VS
//                  IR (every opcode, modifier, mask, swizzle, texld form),
//                  plus mutated blobs for accept/reject parity
//
//   node tools/wine/gps-ir-cases.cjs --upstream build/wa-src-ir --out DIR
//        [--fuzz N] [--mutate N] FILE.jsonl...
//
// Case file DIR/NNNNN.case (text, one "key value" per line), with
// DIR/NNNNN.up.vs / .up.fs when upstream accepted it. Read-only with respect
// to upstream.
'use strict';
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const UP = path.resolve(opt('--upstream', 'build/wa-src-ir'));
const OUT = path.resolve(opt('--out', 'build/gps-ir-test/cases'));
const FUZZ = +opt('--fuzz', '0');
const MUTATE = +opt('--mutate', '0');
const files = args;

const SH = require(path.join(UP, 'lib/d3d9-shader.js'));
const { Executor } = require(path.join(UP, 'lib/gpu-stream-webgl.js'));
const P = Executor.prototype;

fs.mkdirSync(OUT, { recursive: true });
for (const f of fs.readdirSync(OUT)) if (/^\d+\.(case|up\.vs|up\.fs)$/.test(f)) fs.unlinkSync(path.join(OUT, f));

// ---- upstream's WebGL2 port (gpu-backend.js shader300), then 330 core ----
function shader300(source, fragment) {
  source = source.replace(/^\s*#version\s+100\s*\n/, '')
    .replace(/^\s*#extension\s+GL_(?:OES_standard_derivatives|EXT_frag_depth|EXT_shader_texture_lod)\s*:[^\n]*\n/gm, '')
    .replace(/\battribute\b/g, 'in').replace(/\bvarying\b/g, fragment ? 'in' : 'out')
    .replace(/\btexture2DProj\b/g, 'textureProj')
    .replace(/\b(?:texture2DLodEXT|textureCubeLodEXT)\b/g, 'textureLod')
    .replace(/\b(?:texture2DGradEXT|textureCubeGradEXT)\b/g, 'textureGrad')
    .replace(/\b(?:texture2D|textureCube)\b/g, 'texture')
    .replace(/\bgl_FragDepthEXT\b/g, 'gl_FragDepth');
  const color = fragment && /\bgl_FragColor\b/.test(source);
  if (color) source = source.replace(/\bgl_FragColor\b/g, 'wa_FragColor');
  return '#version 330 core\n' + (color ? 'out highp vec4 wa_FragColor;\n' : '') + source;
}

// ---- IR helpers ----
const u32 = (b, o) => b.readUInt32LE(o);
function irWrite(stage, version, flags, ins) {
  const b = Buffer.alloc(32 + ins.length * 128);
  b.writeUInt32LE(0x44534952, 0); b.writeUInt32LE(1, 4); b.writeUInt32LE(stage, 8); b.writeUInt32LE(version >>> 0, 12);
  b.writeUInt32LE(ins.length, 16); b.writeUInt32LE(ins.length + 2, 20); b.writeUInt32LE(b.length, 24); b.writeUInt32LE(flags, 28);
  ins.forEach((x, i) => {
    const at = 32 + i * 128;
    b.writeUInt32LE(x.op >>> 0, at); b.writeUInt32LE(i + 1, at + 4); b.writeUInt32LE(x.ops.length, at + 8); b.writeUInt32LE(x.co ? 1 : 0, at + 12);
    x.ops.forEach((o, j) => {
      const q = at + 16 + j * 16;
      b.writeUInt32LE(o.bank >>> 0, q); b.writeUInt32LE(o.index >>> 0, q + 4); b.writeUInt32LE(o.sel >>> 0, q + 8); b.writeUInt32LE(o.mod >>> 0, q + 12);
    });
  });
  return b;
}
const fbits = (x) => new Uint32Array(new Float32Array([x]).buffer)[0];
const lit = (x) => ({ bank: 255, index: fbits(x), sel: 0, mod: 0 });

// ---- stub executor: upstream's _program without GL ----
const LOGIC = (op) => op === 0 || op === 4 || op === 6 ? '' : op === 1 ? 'clear' : op === 16 || op === 11 ? 'set' : op === 13 ? 'cinv' : 'dst';
function upstreamProgram(ps, vsIR, layout, raster, slots, cubeMask, count) {
  const self = Object.create(P);
  let captured = null;
  Object.assign(self, {
    gl: { getExtension: () => ({}) }, isES: false, maxSamplers: 8, vsIR: true, binds: [], _stats: { programs: 0 },
    backend: { version: 2, createProgram(vs, fs, attrs) { captured = { vs, fs, attrs }; return {}; } },
  });
  self._fail = (rec, m) => { throw new Error(m); };
  self._unsupported = (rec, m) => { throw new Error(`unsupported: ${m}`); };
  for (const s of slots) self.binds[s.n] = { sampler: { u: s.u, v: s.v, min: s.min, mag: s.mag, mip: s.mip }, texture: { kind: s.kind } };
  const shader = { ir: new Uint8Array(ps), sources: new Map(), variants: new Map() };
  let vsh = null;
  if (vsIR && (vsIR.length < 32 || u32(vsIR, 8) !== 0 || u32(vsIR, 12) !== 0xfffe0200 || (u32(vsIR, 28) & ~1) !== 8))
    throw new Error('unsupported: vertex IR other than core vertex IR (stage 0, 0xfffe0200, flag 8)');
  if (vsIR) vsh = { ir: new Uint8Array(vsIR), vs: SH.compileNativeIR({ irVersion: 1, nativeBytes: new Uint8Array(vsIR) }) };
  // Upstream's _shader compiles the base variant with cubeMask 0, which
  // refuses a core texld naming a cube sampler (selector 3) at SHADER time
  // (see the report). Compile the base with the draw's mask instead, so the
  // translation itself is what gets compared.
  const base = self._compile(null, shader, cubeMask);
  Object.assign(shader, { compiled: base.compiled, samplers: base.samplers, varyings: base.varyings });
  self._program(null, shader, layout, raster, { cubeMask, logic: LOGIC(raster.logic_op), count, vs: vsh });
  return captured;
}

// LAYOUT payload <-> executor layout objects
function layoutObj(hex) {
  const b = Buffer.from(hex, 'hex'), n = u32(b, 4), stride = u32(b, 8), elems = [];
  for (let i = 0; i < n; i++) {
    const o = 12 + i * 8;
    elems.push({ type: b[o + 1], usage: b[o + 2], index: b[o + 3], offset: b.readUInt16LE(o + 4) });
  }
  const programmable = !elems.some((e) => e.usage === 9);
  if (programmable) {
    const el = elems.map((e) => ({ usage: e.usage, index: e.index, offset: e.offset, size: e.type === 4 ? 4 : e.type + 1, color: e.type === 4 }));
    return { stride, programmable: true, elems: el, attrs: [], sig: el.map((e) => `${e.usage}.${e.index}${e.color ? 'b' : e.size}@${e.offset}`).join(',') };
  }
  const name = (e) => (e.usage === 9 ? 'gps_pos' : e.usage === 10 ? `gps_c${e.index}` : `gps_t${e.index}`);
  const attrs = elems.map((e) => ({ name: name(e), usage: e.usage, index: e.index, offset: e.offset, size: e.type === 4 ? 4 : e.type + 1, color: e.type === 4 }));
  return { stride, attrs, sig: attrs.map((a) => `${a.name}${a.color ? 'b' : a.size}`).sort().join(','), pos: attrs[0] };
}
function layoutHex(elems) {
  const b = Buffer.alloc(12 + elems.length * 8);
  b.writeUInt32LE(7, 0); b.writeUInt32LE(elems.length, 4);
  let off = 0;
  elems.forEach((e, i) => {
    const o = 12 + i * 8;
    b[o] = 0; b[o + 1] = e.type; b[o + 2] = e.usage; b[o + 3] = e.index; b.writeUInt16LE(off, o + 4);
    off += e.type === 4 ? 4 : (e.type + 1) * 4;
  });
  b.writeUInt32LE(Math.max(4, (off + 3) & ~3), 8);
  return b.toString('hex');
}
// Pretransformed layouts: everything, or a sparse one.
const LAYOUT_FULL = layoutHex([{ type: 3, usage: 9, index: 0 }, { type: 4, usage: 10, index: 0 }, { type: 4, usage: 10, index: 1 },
  ...[0, 1, 2, 3, 4, 5, 6, 7].map((k) => ({ type: k & 1 ? 1 : 3, usage: 5, index: k }))]);
const LAYOUT_SPARSE = layoutHex([{ type: 3, usage: 9, index: 0 }, { type: 3, usage: 10, index: 1 }, { type: 2, usage: 5, index: 0 }, { type: 4, usage: 5, index: 2 }]);
const LAYOUT_POS = layoutHex([{ type: 3, usage: 9, index: 0 }]);

// ---- PS IR inspection: which texld forms each slot needs ----
function psSlots(ps) {
  const b = Buffer.from(ps), n = u32(b, 16), flags = u32(b, 28), core = !!(flags & 8);
  const need = {}; // n -> 'cube' | '2d' | 'any'
  for (let i = 0; i < n; i++) {
    const at = 32 + i * 128;
    if (u32(b, at) !== 66) continue;
    if (core) {
      const s = 16 + 2 * 16, st = u32(b, at + s + 4), sel = u32(b, at + s + 8), mod = u32(b, at + 16 + 16 + 12);
      need[st] = sel === 3 ? 'cube' : sel === 2 ? '2d' : mod ? '2d' : (need[st] || 'any');
    } else {
      const st = u32(b, at + 16 + 4), mod = u32(b, at + 32 + 12) & 15;
      need[st] = mod ? '2d' : (need[st] || 'any');
    }
  }
  return need;
}

// ---- case writer ----
let serial = 0;
const counts = {};
function emit(c) {
  const id = String(++serial).padStart(5, '0');
  const lines = [`tag ${c.tag}`, `ps ${c.ps}`, `vs ${c.vs || '-'}`, `layout ${c.layout}`,
    `raster ${c.raster.alpha_func} ${c.raster.fog_mode} ${c.raster.fog_flags} ${c.raster.depth_mode} ${c.raster.linear} ${c.raster.logic_op}`,
    `cube ${c.cubeMask}`, `count ${c.count ? 1 : 0}`];
  for (const s of c.slots) lines.push(`slot ${s.n} ${s.kind} ${s.u} ${s.v} ${s.min} ${s.mag} ${s.mip}`);
  lines.push(`expect ${c.up ? 'ok' : 'reject'}`);
  if (!c.up) lines.push(`why ${String(c.why).replace(/\s+/g, ' ').slice(0, 200)}`);
  fs.writeFileSync(path.join(OUT, `${id}.case`), lines.join('\n') + '\n');
  if (c.up) {
    fs.writeFileSync(path.join(OUT, `${id}.up.vs`), shader300(c.up.vs, false));
    fs.writeFileSync(path.join(OUT, `${id}.up.fs`), shader300(c.up.fs, true));
  }
  const k = `${c.tag.split(':')[0]} ${c.up ? 'ok' : 'reject'}`;
  counts[k] = (counts[k] || 0) + 1;
}

function derived(tag, ps, vs, layout, raster, slots, cubeMask, count) {
  let up = null, why = null;
  try { up = upstreamProgram(Buffer.from(ps, 'hex'), vs ? Buffer.from(vs, 'hex') : null, layoutObj(layout), raster, slots, cubeMask, count); }
  catch (e) { why = e.message; }
  emit({ tag, ps, vs, layout, raster, slots, cubeMask, count, up, why });
}

const RASTERS = [
  { alpha_func: 8, fog_mode: 0, fog_flags: 0, depth_mode: 1, linear: 0, logic_op: 0 },
  { alpha_func: 5, fog_mode: 1, fog_flags: 0, depth_mode: 1, linear: 1, logic_op: 0 },
  { alpha_func: 2, fog_mode: 2, fog_flags: 1, depth_mode: 2, linear: 0, logic_op: 7 },
  { alpha_func: 7, fog_mode: 3, fog_flags: 2, depth_mode: 0, linear: 1, logic_op: 13 },
  { alpha_func: 4, fog_mode: 2, fog_flags: 3, depth_mode: 2, linear: 1, logic_op: 1 },
  { alpha_func: 3, fog_mode: 0, fog_flags: 0, depth_mode: 1, linear: 0, logic_op: 11 },
  { alpha_func: 6, fog_mode: 1, fog_flags: 0, depth_mode: 1, linear: 0, logic_op: 16 },
  { alpha_func: 1, fog_mode: 0, fog_flags: 0, depth_mode: 1, linear: 0, logic_op: 9 },
];
// Sampler setups for a 2D slot: point wrap, linear+mip, borders, RT flip,
// shader-filtered (border + linear) with mip none/point/linear, mirror.
const SAMPLERS = [
  { kind: 1, u: 1, v: 1, min: 1, mag: 1, mip: 0 }, { kind: 1, u: 1, v: 2, min: 2, mag: 2, mip: 1 },
  { kind: 1, u: 4, v: 3, min: 1, mag: 1, mip: 0 }, { kind: 5, u: 3, v: 3, min: 2, mag: 2, mip: 0 },
  { kind: 1, u: 4, v: 4, min: 2, mag: 2, mip: 0 }, { kind: 1, u: 4, v: 1, min: 2, mag: 1, mip: 2 },
  { kind: 1, u: 2, v: 4, min: 1, mag: 2, mip: 1 }, { kind: 5, u: 4, v: 4, min: 2, mag: 2, mip: 2 },
  { kind: 1, u: 3, v: 1, min: 2, mag: 2, mip: 2 }, { kind: 1, u: 4, v: 4, min: 1, mag: 1, mip: 2 },
];

let rng = 0x2545f491;
const rand = () => { rng ^= rng << 13; rng >>>= 0; rng ^= rng >>> 17; rng ^= rng << 5; rng >>>= 0; return rng / 4294967296; };
const ri = (n) => Math.floor(rand() * n);
const pick = (a) => a[ri(a.length)];

// Variants of one pixel IR: k-th raster + sampler setups.
function psVariants(tag, ps, vs, layout, nVariants) {
  const need = psSlots(Buffer.from(ps, 'hex'));
  for (let k = 0; k < nVariants; k++) {
    const raster = RASTERS[(serial + k) % RASTERS.length];
    let cubeMask = 0;
    const slots = [];
    for (const n of Object.keys(need).map(Number)) {
      const cube = need[n] === 'cube' || (need[n] === 'any' && ri(4) === 0);
      if (cube) { cubeMask |= 1 << n; slots.push({ n, kind: 2, u: 3, v: 3, min: 2, mag: 2, mip: ri(3) }); }
      else slots.push({ n, ...SAMPLERS[(serial + k + n) % SAMPLERS.length] });
    }
    derived(tag, ps, vs, layout, raster, slots, cubeMask, k === 2);
  }
}

// ---- fuzz generators ----
const swz = () => (rand() < 0.4 ? 0xe4 : ri(256));
const maskv = () => 1 + ri(15);
function fuzzCorePS() {
  const version = pick([0xffff0101, 0xffff0104, 0xffff0200]), stages = version === 0xffff0200 ? 8 : 6;
  const flags = pick([8, 8, 12]);
  const kinds = {};
  const ins = [];
  const src = () => {
    const r = rand();
    if (r < 0.35) return { bank: 0, index: ri(rand() < 0.9 ? 6 : 32), sel: swz(), mod: ri(2) };
    if (r < 0.5) return { bank: 1, index: ri(2), sel: swz(), mod: ri(2) };
    if (r < 0.7) return { bank: 3, index: ri(stages), sel: swz(), mod: ri(2) };
    if (r < 0.95) return { bank: 2, index: ri(16), sel: swz(), mod: ri(2) };
    return { bank: 2, index: 16 + ri(12), sel: swz(), mod: ri(2) };
  };
  const dst = () => { const m = maskv(); return { bank: 0, index: ri(rand() < 0.9 ? 6 : 32), sel: m, mod: 0 }; };
  for (let k = ri(3); k > 0; k--) ins.push({ op: 81, ops: [{ bank: 2, index: ri(16), sel: 15, mod: 0 }, ...[0, 1, 2, 3].map(() => lit(pick([0, -0, 0.5, 1, -1, 0.25, 1e-3, 3.75, -2.5, 1 / 3])))] });
  const ARITY = { 1: 1, 2: 2, 4: 3, 5: 2, 6: 1, 8: 2, 9: 2, 10: 2, 11: 2, 18: 3, 88: 3 };
  for (let k = 3 + ri(10); k > 0; k--) {
    const r = rand();
    if (r < 0.2) {
      const st = ri(stages);
      if (!kinds[st]) kinds[st] = pick(['2d', '2d', 'cube', 'any']);
      const sel = kinds[st] === 'cube' ? 3 : kinds[st] === '2d' ? pick([0, 2]) : 0;
      const coord = rand() < 0.7 ? { bank: 3, index: ri(stages), sel: swz(), mod: kinds[st] === 'cube' ? 0 : pick([0, 0, 9, 10]) }
        : { bank: 0, index: ri(6), sel: swz(), mod: kinds[st] === 'cube' ? 0 : pick([0, 9, 10]) };
      ins.push({ op: 66, ops: [dst(), coord, { bank: 10, index: st, sel, mod: 0 }] });
    } else if (r < 0.25) {
      const m = maskv();
      ins.push({ op: 65, ops: [rand() < 0.5 ? { bank: 0, index: ri(6), sel: m, mod: 0 } : { bank: 3, index: ri(stages), sel: m, mod: 0 }] });
    } else if (r < 0.28) {
      ins.push({ op: 1, ops: [{ bank: 9, index: 0, sel: 1, mod: 0 }, src()] });
    } else {
      const op = pick(Object.keys(ARITY).map(Number));
      ins.push({ op, ops: [dst(), ...Array.from({ length: ARITY[op] }, src)] });
    }
  }
  ins.push({ op: 4, ops: [{ bank: 0, index: 0, sel: pick([15, 7, 8]), mod: 0 }, src(), src(), src()] });
  return irWrite(1, version, flags, ins);
}
function fuzzLegacyPS() {
  const ins = [], used = new Set();
  const dst = (texld) => {
    const shift = pick([0, 0, 0, 1, 2, 3, 13, 14, 15]);
    return { bank: 0, index: ri(6), sel: texld ? 15 : maskv(), mod: (rand() < 0.3 ? 1 : 0) | shift << 8 };
  };
  const src = () => {
    const r = rand(), mod = pick([0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8]);
    if (r < 0.4) return { bank: 0, index: ri(6), sel: swz(), mod };
    if (r < 0.55) return { bank: 1, index: ri(2), sel: swz(), mod };
    if (r < 0.8) return { bank: 2, index: ri(8), sel: swz(), mod };
    return { bank: 3, index: ri(6), sel: swz(), mod };
  };
  if (rand() < 0.4) ins.push({ op: 81, ops: [{ bank: 2, index: ri(8), sel: 15, mod: 0 }, lit(0.5), lit(-0.25), lit(1), lit(0.125)] });
  for (let k = ri(3); k > 0; k--) {
    const d = dst(true);
    if (used.has(d.index)) continue;
    used.add(d.index);
    ins.push({ op: 66, ops: [d, { bank: pick([3, 3, 0]), index: ri(6), sel: pick([228, 244]), mod: pick([0, 0, 9, 10]) }] });
  }
  if (rand() < 0.3) ins.push({ op: 65, ops: [{ bank: pick([0, 3]), index: ri(6), sel: 15, mod: 0 }] });
  const OPS = { 1: 1, 2: 2, 3: 2, 4: 3, 5: 2, 8: 2, 9: 2, 18: 3, 80: 3, 88: 3 };
  for (let k = 2 + ri(8); k > 0; k--) {
    if (rand() < 0.05) { ins.push({ op: 0, ops: [] }); continue; }
    const op = pick(Object.keys(OPS).map(Number));
    const d = dst(false);
    const x = { op, ops: [d, ...Array.from({ length: OPS[op] }, src)] };
    ins.push(x);
    if (rand() < 0.3) {
      const op2 = pick([1, 2, 5, 4]);
      d.sel = 7;
      ins.push({ op: op2, co: 1, ops: [{ ...dst(false), sel: 8 }, ...Array.from({ length: OPS[op2] }, src)] });
    }
  }
  ins.push({ op: 1, ops: [{ bank: 0, index: 0, sel: pick([15, 15, 8, 7]), mod: rand() < 0.5 ? 1 : 0 }, src()] });
  return irWrite(1, 0xffff0104, pick([0, 1, 1, 3]), ins);
}
function fuzzCoreVS() {
  const ins = [], decl = [];
  const usages = [[0, 0], [10, 0], [5, 0], [3, 0], [5, 1], [10, 1]];
  const nIn = 2 + ri(4);
  for (let r = 0; r < nIn; r++) {
    const [u, ix] = usages[r];
    ins.push({ op: 31, ops: [{ bank: 254, index: u, sel: ix, mod: 0 }, { bank: 1, index: r, sel: 15, mod: 0 }] });
    decl.push(r);
  }
  ins.push({ op: 1, ops: [{ bank: 4, index: 0, sel: 15, mod: 0 }, { bank: 1, index: 0, sel: 0xe4, mod: 0 }] });
  for (let k = ri(3); k > 0; k--) ins.push({ op: 81, ops: [{ bank: 2, index: ri(48), sel: 15, mod: 0 }, ...[0, 1, 2, 3].map(() => lit(pick([0, 1, -1, 0.5, 2, 0.75, 1e-2])))] });
  let addr = false;
  if (rand() < 0.4) {
    ins.push({ op: 46, ops: [{ bank: 3, index: 0, sel: pick([1, 3, 15]), mod: 0 }, { bank: 1, index: decl[1], sel: swz(), mod: 0 }] });
    addr = true;
  }
  const src = () => {
    const r = rand();
    if (r < 0.3) return { bank: 0, index: ri(rand() < 0.9 ? 8 : 32), sel: swz(), mod: ri(2) };
    if (r < 0.55) return { bank: 1, index: pick(decl), sel: swz(), mod: ri(2) };
    if (r < 0.85 || !addr) return { bank: 2, index: ri(rand() < 0.8 ? 16 : 256), sel: swz(), mod: ri(2) };
    if (r < 0.9) return { bank: 3, index: 0, sel: swz(), mod: ri(2) };
    return { bank: 2, index: ri(40), sel: swz(), mod: ri(2) | 256 | ri(4) << 11 };
  };
  const dst = () => {
    const r = rand(), m = maskv(), mod = rand() < 0.2 ? 1 : 0;
    if (r < 0.5) return { bank: 0, index: ri(8), sel: m, mod };
    if (r < 0.65) return { bank: 5, index: ri(2), sel: m, mod };
    if (r < 0.9) return { bank: 6, index: ri(8), sel: m, mod };
    if (r < 0.95) return { bank: 4, index: 1, sel: m, mod };
    return { bank: 4, index: 2, sel: m, mod };
  };
  const ARITY = { 1: 1, 2: 2, 4: 3, 5: 2, 6: 1, 7: 1, 8: 2, 9: 2, 10: 2, 11: 2, 12: 2, 13: 2, 14: 1, 15: 1, 19: 1 };
  for (let k = 3 + ri(12); k > 0; k--) {
    const op = pick(Object.keys(ARITY).map(Number));
    ins.push({ op, ops: [dst(), ...Array.from({ length: ARITY[op] }, src)] });
  }
  return irWrite(0, 0xfffe0200, pick([8, 9]), ins);
}
const PS_SIMPLE = irWrite(1, 0xffff0200, 8, [
  { op: 2, ops: [{ bank: 0, index: 0, sel: 15, mod: 0 }, { bank: 1, index: 0, sel: 0xe4, mod: 0 }, { bank: 3, index: 0, sel: 0xe4, mod: 1 }] },
  { op: 4, ops: [{ bank: 0, index: 0, sel: 15, mod: 0 }, { bank: 1, index: 1, sel: 0xe4, mod: 0 }, { bank: 3, index: 1, sel: 0x1b, mod: 0 }, { bank: 0, index: 0, sel: 0xe4, mod: 0 }] },
  { op: 4, ops: [{ bank: 0, index: 0, sel: 15, mod: 0 }, { bank: 3, index: 2, sel: 0xe4, mod: 0 }, { bank: 3, index: 3, sel: 0x39, mod: 0 }, { bank: 0, index: 0, sel: 0xe4, mod: 0 }] },
  { op: 4, ops: [{ bank: 0, index: 0, sel: 15, mod: 0 }, { bank: 3, index: 4, sel: 0xe4, mod: 0 }, { bank: 3, index: 5, sel: 0x93, mod: 1 }, { bank: 0, index: 0, sel: 0xe4, mod: 0 }] },
  { op: 4, ops: [{ bank: 0, index: 0, sel: 15, mod: 0 }, { bank: 3, index: 6, sel: 0xe4, mod: 0 }, { bank: 3, index: 7, sel: 0x4e, mod: 0 }, { bank: 0, index: 0, sel: 0xe4, mod: 0 }] },
]);
// Programmed layout for a VS's DCLs (COLOR usage as D3DCOLOR).
function vsLayout(vs) {
  const b = Buffer.from(vs), n = u32(b, 16), el = [];
  for (let i = 0; i < n; i++) {
    const at = 32 + i * 128;
    if (u32(b, at) !== 31 || u32(b, at + 8) !== 2) continue;
    const usage = u32(b, at + 16 + 4), index = u32(b, at + 16 + 8);
    if (u32(b, at + 16) !== 254 || usage > 13 || index > 15) continue;
    if (el.some((e) => e.usage === usage && e.index === index)) continue;
    el.push({ type: usage === 10 ? 4 : pick([1, 2, 3]), usage, index });
  }
  if (!el.length) el.push({ type: 3, usage: 0, index: 0 });
  return layoutHex(el);
}
function stageOf(hex) { return Buffer.from(hex.slice(0, 64), 'hex').readUInt32LE(8); }
function mutate(buf) {
  const b = Buffer.from(buf), n = u32(b, 16);
  const r = ri(10);
  if (r === 0) b.writeUInt32LE(pick([0xffff0102, 0xffff0200, 0xfffe0101, 0xffff0300]), 12);
  else if (r === 1) b.writeUInt32LE(pick([0, 1, 2, 4, 9, 12, 13, 16]), 28);
  else if (n) {
    const at = 32 + ri(n) * 128;
    const field = pick([0, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 60, 72]);
    const vals = [0, 1, 2, 3, 4, 5, 6, 9, 10, 15, 16, 31, 32, 255, 256, 1024, 2048, 6144, 0x900, 0xd00, 65533];
    b.writeUInt32LE(pick(vals), at + field);
  }
  return b;
}

// ---- inputs ----
const vsPool = [];
for (const f of files) {
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    const j = JSON.parse(line);
    if (j.upstream) {
      // a real executor's program: its variant, its source
      emit({ tag: j.tag, ps: j.ps, vs: j.vs, layout: j.layout, raster: j.raster, slots: j.slots, cubeMask: j.cubeMask,
        count: j.count, up: j.upstream });
      continue;
    }
    if (!j.ir) continue;
    if (stageOf(j.ir) === 0) {
      vsPool.push(j.ir);
      const ps = PS_SIMPLE.toString('hex');
      derived(`${j.tag}:vs`, ps, j.ir, vsLayout(Buffer.from(j.ir, 'hex')), RASTERS[serial % 2], [], 0, false);
    } else {
      psVariants(j.tag, j.ir, null, pick([LAYOUT_FULL, LAYOUT_FULL, LAYOUT_SPARSE, LAYOUT_POS]), 3);
    }
  }
}
for (let i = 0; i < FUZZ; i++) {
  psVariants('fuzz-core-ps', fuzzCorePS().toString('hex'), null, pick([LAYOUT_FULL, LAYOUT_SPARSE]), 2);
  psVariants('fuzz-ps14', fuzzLegacyPS().toString('hex'), null, pick([LAYOUT_FULL, LAYOUT_SPARSE]), 2);
  const vs = fuzzCoreVS();
  derived('fuzz-core-vs', PS_SIMPLE.toString('hex'), vs.toString('hex'), vsLayout(vs), RASTERS[i % 2], [], 0, false);
  if (i % 4 === 0) psVariants('fuzz-core-vs+ps', fuzzCorePS().toString('hex'), vs.toString('hex'), vsLayout(vs), 1);
}
for (let i = 0; i < MUTATE; i++) {
  const which = ri(3);
  if (which === 2) {
    const vs = mutate(fuzzCoreVS());
    let layout = LAYOUT_POS;
    try { layout = vsLayout(vs); } catch (_) {}
    derived('mutate-vs', PS_SIMPLE.toString('hex'), vs.toString('hex'), layout, RASTERS[0], [], 0, false);
  } else {
    const ps = mutate(which ? fuzzCorePS() : fuzzLegacyPS());
    let need = {};
    try { need = psSlots(ps); } catch (_) {}
    const slots = Object.keys(need).map(Number).filter((n) => n < 8).map((n) => ({ n, ...SAMPLERS[0] }));
    derived(which ? 'mutate-core-ps' : 'mutate-ps14', ps.toString('hex'), null, LAYOUT_FULL, RASTERS[0], slots, 0, false);
  }
}
console.log(`cases ${serial} in ${OUT}`);
for (const k of Object.keys(counts).sort()) console.log(`  ${k}: ${counts[k]}`);
