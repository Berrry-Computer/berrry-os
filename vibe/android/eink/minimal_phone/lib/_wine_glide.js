// _wine_glide.js -- the guest's 3dfx Glide 2 output (the glide_submit host
// import), ported from wine-assembly at the pinned site version (v695):
//   lib/glide-host.js       Bridge: open/close, packet bounds, present
//   lib/glide-software.js   Device: packets -> native draws, textures, LFB
//   lib/glide-backend.js    packet constants, texture layout/decode, colors
//   lib/d3d9-software-backend.js  the slice of its Device a Glide draw uses
//   lib/d3d-shader-ir.js    IR.read (the read-only projection of WAT IR)
// Only the software path: JS converts packets and textures, and every pixel
// is shaded and rasterised by the wasm's own D3D shader VM and quad
// rasteriser (d3d_software_*), exactly as the web's ?glide-renderer=software.
// No WebGL, no render worker.
//
//   var Glide = require('_wine_glide');
//   var g = Glide.createBridge({ exports: () => e, mem: () => u8, log, onPresent, onClose });
//   imports.glide_submit = g.submit;            // (opcode, packetWA, length) -> u32
//   g.surface()  -> {w, h, bpp: 32, bits, stride, topDown} over the front buffer
//                   (BGRA in wasm memory, the layout of a 32 bpp DIB), or null
//
// The color buffers live in guest memory, so the front buffer is shown by
// pointing a 32 bpp surface at it; nothing is copied per frame unless the
// guest set a display gamma (then one converted copy per composed frame).
'use strict';

// ---- glide-backend.js --------------------------------------------------------
var STATE_BYTES = 256, DUAL_STATE_BYTES = STATE_BYTES + 80, VERTEX_BYTES = 60,
  TEXTURE_BYTES = 4 * 1024 * 1024;

function fail(reason) { throw new Error('Glide software: ' + reason); }
function invalid(reason) { throw new Error('D3D9 software: ' + reason); }
function inList(v, list) { return list.indexOf(v) >= 0; }

function gammaTable(op, bytes, previous, scalar) {
  if (!(scalar > 0)) scalar = 1;
  var table = previous ? previous.slice() : new Uint8Array(768), c, i;
  if (!previous) for (c = 0; c < 3; c++) for (i = 0; i < 256; i++)
    table[c * 256 + i] = Math.round(255 * Math.pow(i / 255, 1 / scalar));
  var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (op === 14) {
    if (bytes.length !== 12) fail('RGB gamma packet length');
    for (c = 0; c < 3; c++) {
      var value = view.getFloat32(c * 4, true);
      if (!isFinite(value) || value <= 0) fail('RGB gamma factor');
      for (i = 0; i < 256; i++) table[c * 256 + i] = Math.round(255 * Math.pow(i / 255, 1 / value));
    }
  } else {
    if (bytes.length < 4) fail('truncated packet');
    var count = view.getUint32(0, true);
    if (count > 256 || bytes.length !== 4 + count * 3) fail('gamma table packet length');
    for (c = 0; c < 3; c++) table.set(bytes.subarray(4 + c * count, 4 + (c + 1) * count), c * 256);
  }
  return table;
}
var COLOR_ORDER = [[1, 2, 3, 0], [3, 2, 1, 0], [0, 1, 2, 3], [2, 1, 0, 3]];
function color(value, format) {
  var b = [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
  var idx = COLOR_ORDER[format || 0];
  if (!idx) fail('color format ' + format);
  return [b[idx[0]] / 255, b[idx[1]] / 255, b[idx[2]] / 255, b[idx[3]] / 255];
}
function dimensions(lod, aspect) {
  if (lod < 0 || lod > 8 || aspect < 0 || aspect > 6) fail('texture dimensions');
  var n = 256 >> lod;
  return [Math.max(1, n >> Math.max(0, aspect - 3)), Math.max(1, n >> Math.max(0, 3 - aspect))];
}
function textureLayout(small, large, aspect, format, mask) {
  if (small < large || small > 8 || large < 0 || !inList(mask, [1, 2, 3])) fail('texture LOD/mask');
  var result = [], offset = 0;
  for (var lod = large; lod <= small; lod++) {
    if (!(mask & (lod & 1 ? 2 : 1))) continue;
    var d = dimensions(lod, aspect), size = d[0] * d[1] * (format < 8 ? 1 : 2);
    result.push({ lod: lod, width: d[0], height: d[1], offset: offset, size: size });
    offset += size;
  }
  return { levels: result, size: Math.max(8, (offset + 7) & ~7) };
}
var TEX_FORMATS = [0, 2, 3, 4, 5, 8, 10, 11, 12, 13, 14];
function decodeTexture(data, format, palette) {
  var count = data.length / (format < 8 ? 1 : 2), out = new Uint8Array(count * 4);
  if (!inList(format, TEX_FORMATS)) fail('texture format ' + format);
  for (var i = 0; i < count; i++) {
    var x = format < 8 ? data[i] : data[i * 2] | (data[i * 2 + 1] << 8);
    var r = 255, g = 255, b = 255, a = 255, p;
    if (format === 0 || format === 8) {
      r = Math.round((((x >> 5) & 7) * 255) / 7);
      g = Math.round((((x >> 2) & 7) * 255) / 7);
      b = (x & 3) * 85;
      if (format === 8) a = x >> 8;
    } else if (format === 2) a = x;
    else if (format === 3) r = g = b = x;
    else if (format === 4) { r = g = b = (x & 15) * 17; a = (x >> 4) * 17; }
    else if (format === 5 || format === 14) {
      p = palette[x & 255];
      r = (p >>> 16) & 255; g = (p >>> 8) & 255; b = p & 255;
      if (format === 14) a = x >> 8;
    } else if (format === 10) {
      r = Math.round(((x >> 11) * 255) / 31);
      g = Math.round((((x >> 5) & 63) * 255) / 63);
      b = Math.round(((x & 31) * 255) / 31);
    } else if (format === 11) {
      r = Math.round((((x >> 10) & 31) * 255) / 31);
      g = Math.round((((x >> 5) & 31) * 255) / 31);
      b = Math.round(((x & 31) * 255) / 31);
      a = x & 32768 ? 255 : 0;
    } else if (format === 12) {
      r = ((x >> 8) & 15) * 17; g = ((x >> 4) & 15) * 17; b = (x & 15) * 17; a = (x >> 12) * 17;
    } else if (format === 13) { r = g = b = x & 255; a = x >> 8; }
    var o = i * 4;
    out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a;
  }
  return out;
}
var TMU1_WORDS = [32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 46, 47, 48, 49, 50, 51, 60];
function secondTMU(bytes) {
  if (bytes.byteLength < DUAL_STATE_BYTES) fail('truncated packet');
  var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), state = [];
  for (var i = 0; i < 64; i++) state.push(0);
  for (i = 0; i < TMU1_WORDS.length; i++) state[TMU1_WORDS[i]] = view.getUint32(256 + i * 4, true);
  return state;
}
function tmuNeedsLocal(s) {
  var p = [[s[46], s[47]], [s[48], s[49]]];
  for (var i = 0; i < 2; i++) {
    var fn = p[i][0], factor = p[i][1];
    if (fn === 1 || fn === 2 || fn >= 4 || (fn === 3 && inList(factor, [1, 3, 9, 11]))) return true;
  }
  return false;
}
function tmuNeedsOther(s) {
  var p = [[s[46], s[47]], [s[48], s[49]]];
  for (var i = 0; i < 2; i++) {
    var fn = p[i][0], factor = p[i][1];
    if ((fn >= 3 && fn <= 8 && factor !== 0) || (inList(fn, [9, 16]) && inList(factor, [2, 10]))) return true;
  }
  return false;
}
function fbiNeedsTexture(fn, factor, other) {
  if (fn <= 2 || factor === 0) return false;
  return (fn <= 8 && other === 1) || inList(factor, [4, 5, 12, 13]) || (other === 1 && inList(factor, [2, 10]));
}
function textureChain(s, second) {
  // Chroma tests RGB OTHER before the combine equation, even when that
  // equation does not otherwise consume OTHER (Glide 3 Programming Guide).
  var textured = fbiNeedsTexture(s[0], s[1], s[3]) || fbiNeedsTexture(s[5], s[6], s[8]) || (!!s[20] && s[3] === 1);
  var useSecond = textured && !!second && tmuNeedsOther(s);
  return { textured: textured, useSecond: useSecond,
    local0: textured && tmuNeedsLocal(s), local1: useSecond && tmuNeedsLocal(second) };
}

// ---- glide-software.js pixelShader -----------------------------------------
// The combiners as a PS1.4 program in the WAT shader IR (native bytes).
function source(bank, index, swizzle, negate) {
  if (index === undefined) index = 0;
  if (swizzle === undefined) swizzle = 228;
  return (0x80000000 | (bank << 28) | index | (swizzle << 16) | (negate ? 1 << 24 : 0)) >>> 0;
}
function dest(index, mask, sat) {
  if (mask === undefined) mask = 15;
  return (0x80000000 | index | (mask << 16) | (sat ? 1 << 20 : 0)) >>> 0;
}
function alphaOf(operand) { return ((operand & ~0xff0000) | 0xff0000) >>> 0; }
function pixelShader(s, textured, second) {
  var chain = textureChain(s, second || null), ins = [];
  function emit(op) { ins.push({ op: op, args: Array.prototype.slice.call(arguments, 1) }); }
  var r0 = source(0), r1 = source(0, 1), tex = source(0, 2), vertex = source(1), constant = source(2);
  var one = source(2, 1), zero = source(2, 2);
  function negate(value) { return (value ^ (1 << 24)) >>> 0; }
  function channel(params, mask, tmu, incoming) {
    if (incoming === undefined) incoming = zero;
    var fn = params[0], factor = params[1], local = params[2], other = params[3], invert = params[4];
    var l = tmu ? tex : [vertex, constant][local], o = tmu ? incoming : [vertex, tex, constant][other];
    if (l === undefined || o === undefined) fail('combiner source');
    var factors = [zero, l, alphaOf(o), alphaOf(l), alphaOf(tex), tex, null, null,
      one, l, alphaOf(o), alphaOf(l), alphaOf(tex), tex];
    var f = factors[factor];
    if (f === undefined || f === null) fail('combiner factor ' + factor);
    if (factor >= 9) emit(3, dest(1), one, f); else emit(1, dest(1), f);
    var d = dest(0, mask, true), la = alphaOf(l);
    if (fn === 0) emit(1, d, zero);
    else if (fn === 1) emit(1, d, l);
    else if (fn === 2) emit(1, d, la);
    else if (fn === 3) emit(5, d, r1, o);
    else if (fn === 4 || fn === 5) emit(4, d, r1, o, fn === 4 ? l : la);
    else if (fn === 6 || fn === 7 || fn === 8) {
      emit(3, dest(0, mask), o, l);
      if (fn === 6) emit(5, d, r1, r0); else emit(4, d, r1, r0, fn === 7 ? l : la);
    } else if (fn === 9 || fn === 16) emit(4, d, r1, negate(l), fn === 9 ? l : la);
    else fail('combiner function ' + fn);
    if (invert) emit(3, d, one, r0);
  }
  if (textured) {
    // PS1.4 destination register selects the sampler; preserve both local
    // samples before evaluating the physical TMU1 -> TMU0 cascade.
    if (chain.local0) emit(66, dest(0), (source(3) | (10 << 24)) >>> 0); else emit(1, dest(0), zero);
    emit(1, dest(3), r0);
    if (chain.local1) emit(66, dest(1), (source(3, 1) | (10 << 24)) >>> 0); else emit(1, dest(1), zero);
    emit(1, dest(2), r1);
    if (chain.useSecond) {
      channel([second[46], second[47], 0, 2, second[50]], 7, true, zero);
      channel([second[48], second[49], 0, 2, second[51]], 8, true, zero);
      emit(1, dest(4), r0);
    } else emit(1, dest(4), zero);
    emit(1, dest(2), source(0, 3));
    channel([s[46], s[47], 0, 2, s[50]], 7, true, source(0, 4));
    channel([s[48], s[49], 0, 2, s[51]], 8, true, source(0, 4));
    emit(1, dest(2), r0);
  } else emit(1, dest(2), one);
  if (s[20]) {
    // Chroma compares the color-combine OTHER source before combining.
    emit(3, dest(1), [vertex, tex, constant][s[3]], source(2, 3));
    emit(11, dest(1), r1, negate(r1));
    emit(11, dest(1, 1), source(0, 1, 0), source(0, 1, 85));
    emit(11, dest(1), source(0, 1, 0), source(0, 1, 170));
    emit(3, dest(1), r1, source(2, 4));
    emit(65, dest(1));
  }
  channel(s.slice(0, 5), 7);
  channel(s.slice(5, 10), 8);
  var bytes = new Uint8Array(32 + ins.length * 128), u = new Uint32Array(bytes.buffer);
  u.set([0x44534952, 1, 1, 0xffff0104, ins.length, ins.length + 2, bytes.length, 1]);
  for (var i = 0; i < ins.length; i++) {
    var at = 8 + i * 32, args = ins[i].args;
    u.set([ins[i].op, i + 1, args.length, 0], at);
    for (var j = 0; j < args.length; j++) {
      var t = args[j];
      u.set([(t >>> 28) & 7, t & 2047,
        j === 0 ? (t >>> 16) & 15 : (t >>> 16) & 255,
        j === 0 ? ((t >>> 20) & 1) | (((t >>> 24) & 15) << 8) : (t >>> 24) & 15], at + 4 + j * 4);
    }
  }
  return { irVersion: 1, nativeBytes: bytes };
}

// ---- d3d-shader-ir.js read ----------------------------------------------------
var IR_MAGIC = 0x44534952, IR_HEADER = 32, IR_INSTR = 128;
var VS_VERSIONS = [0xfffe0100, 0xfffe0101], PS_VERSIONS = [0xffff0101, 0xffff0102, 0xffff0103, 0xffff0104];
// Only what the Glide draw needs: stage, version, instructions (opcode +
// token args) and a copy of the native bytes. Same checks as IR.read.
function irRead(dv, address) {
  if (address < 0 || address % 4 || address + IR_HEADER > dv.byteLength) throw new RangeError('shader IR header bounds');
  function u32(p) { return dv.getUint32(p, true); }
  if (u32(address) !== IR_MAGIC || u32(address + 4) !== 1) throw new Error('shader IR ABI mismatch');
  var stage = u32(address + 8), version = u32(address + 12), count = u32(address + 16),
    length = u32(address + 20), bytes = u32(address + 24), flags = u32(address + 28);
  if (stage > 1 || !inList(version, stage ? PS_VERSIONS : VS_VERSIONS) || count > 65536 || length < 2 ||
      length > 65536 || bytes !== IR_HEADER + count * IR_INSTR || address + bytes > dv.byteLength)
    throw new RangeError('shader IR layout bounds');
  var instructions = [];
  for (var i = 0; i < count; i++) {
    var p = address + IR_HEADER + i * IR_INSTR;
    var opcode = u32(p), offset = u32(p + 4), operands = u32(p + 8), coissue = u32(p + 12);
    if (operands > 5 || offset < 1 || offset >= length || coissue > 1) throw new RangeError('shader IR instruction bounds');
    var args = [];
    for (var j = 0; j < operands; j++) {
      var q = p + 16 + j * 16, bank = u32(q), index = u32(q + 4), selector = u32(q + 8), modifier = u32(q + 12);
      if (bank === 255) { args.push(index); continue; }
      if (bank === 254) { args.push((0x80000000 | index | selector << 16) >>> 0); continue; }
      if (bank > 31 || index > 2047) throw new RangeError('shader IR register bounds');
      var base = 0x80000000 | (bank & 7) << 28 | (bank & 24) << 8 | index;
      if (j === 0 || opcode === 31) {
        if (selector > 15) throw new RangeError('shader IR write mask');
        args.push((base | selector << 16 | (modifier & 1) << 20 | ((modifier >>> 8) & 15) << 24) >>> 0);
      } else {
        if (selector > 255) throw new RangeError('shader IR swizzle');
        args.push((base | selector << 16 | (modifier & 15) << 24 | ((modifier >>> 8) & 1) << 13) >>> 0);
      }
    }
    instructions.push({ opcode: opcode, args: args });
  }
  var u8 = new Uint8Array(dv.buffer, address, bytes);
  return { stage: stage ? 'pixel' : 'vertex', version: version, flags: flags,
    instructions: instructions, nativeBytes: u8.slice() };
}
// Walk the operands of native IR bytes: fn(opcode, dstIndex, bank, index).
function irOperands(b, fn) {
  var v = new DataView(b.buffer, b.byteOffset, b.byteLength), n = v.getUint32(16, true);
  for (var i = 0; i < n; i++) {
    var at = 32 + i * 128, op = v.getUint32(at, true), k = v.getUint32(at + 8, true);
    var dst = v.getUint32(at + 20, true);
    if (!k) fn(op, dst, -1, -1);
    for (var j = 0; j < k; j++) fn(op, dst, v.getUint32(at + 16 + j * 16, true), v.getUint32(at + 20 + j * 16, true));
  }
}

// ---- d3d9-software-backend.js, the Glide slice -------------------------------
var UNBOUND_SAMPLER = { width: 1, height: 1, pixels: new Uint8Array(4) };
var IDENTITY_STAGES = [
  { colorOp: 2, colorArg1: 2, alphaOp: 2, alphaArg1: 2, transformFlags: 0, texCoordIndex: 0 },
  { colorOp: 2, colorArg1: 2, alphaOp: 2, alphaArg1: 2, transformFlags: 0, texCoordIndex: 1 },
  { colorOp: 1 }];
// Glide's vertex: POSITIONT (reg 0), COLOR0 (reg 5), TEXCOORD0 (7), TEXCOORD1 (8),
// all FLOAT4, 64-byte stride.
var GLIDE_ATTRS = [
  { register: 0, usage: 9, usageIndex: 0, offset: 0 },
  { register: 5, usage: 10, usageIndex: 0, offset: 16 },
  { register: 7, usage: 5, usageIndex: 0, offset: 32 },
  { register: 8, usage: 5, usageIndex: 1, offset: 48 }];

function Native(o) {
  this.o = o;
  this.width = o.width; this.height = o.height;
  this.colors = {}; this.depths = {}; this.resident = {}; this.residentN = 0;
  this.fixedCache = 0; this.destroyed = false; this.liveBytes = 0; this.liveBlocks = 0;
  this.programs = []; this.fixed = {}; this.owned = [];
  if (!(this.width >= 1 && this.width <= 2048 && this.height >= 1 && this.height <= 2048)) invalid('invalid target size');
  var e = this.e();
  ['guest_alloc', 'guest_free', 'guest_map_alloc', 'guest_map_free', 'guest_to_wasm', 'd3d_shader_vm_compile',
    'd3d_shader_vm_free', 'd3d_fixed_cache_create', 'd3d_fixed_cache_free', 'd3d_fixed_compile_cached', 'd3d_fixed_free',
    'd3d_software_bind_scissor', 'd3d_software_bind_texture_mips', 'd3d_software_bind_depth_format',
    'd3d_software_quantize_depth', 'd3d_software_bind_fill', 'd3d_software_create_deferred', 'd3d_software_prepare_step',
    'd3d_software_step', 'd3d_software_free', 'd3d_software_clear', 'd3d_software_clear_masked',
    'd3d_software_bind_projection', 'd3d_software_bind_blend', 'd3d_software_bind_alpha', 'd3d_software_bind_glide'
  ].forEach(function (n) { if (typeof e[n] !== 'function') invalid('missing native export ' + n); });
  this.fixedCache = e.d3d_fixed_cache_create(262144) >>> 0;
  if (!this.fixedCache) invalid('native fixed cache allocation failed');
}
Native.prototype.e = function () { return this.o.exports(); };
Native.prototype.u8 = function () { return this.o.mem(); };
Native.prototype.dv = function () {
  var u8 = this.u8();
  if (!this._dv || this._dvBuf !== u8.buffer) { this._dv = new DataView(u8.buffer); this._dvBuf = u8.buffer; }
  return this._dv;
};
Native.prototype.alloc = function (bytes, mapped) {
  var e = this.e(), guest = (mapped ? e.guest_map_alloc(bytes) : e.guest_alloc(bytes)) >>> 0;
  if (!guest) invalid('native allocation failed (' + bytes + ' bytes, ' + this.liveBytes + ' live in ' + this.liveBlocks + ' blocks)');
  var wa = e.guest_to_wasm(guest) >>> 0;
  if (wa < 256 || wa + bytes > this.u8().length || (e.guest_to_wasm(guest + bytes - 1) >>> 0) !== wa + bytes - 1) {
    if (mapped) e.guest_map_free(guest); else e.guest_free(guest);
    invalid('native allocation is not contiguous');
  }
  this.liveBytes += bytes; this.liveBlocks++;
  return { guest: guest, wa: wa, bytes: bytes, mapped: !!mapped, live: true };
};
Native.prototype.free = function (block) {
  if (!block || !block.live) return;
  if (block.mapped) this.e().guest_map_free(block.guest); else this.e().guest_free(block.guest);
  block.live = false;
  this.liveBytes -= block.bytes; this.liveBlocks--;
};
// Copy a typed array into a fresh owned block; returns its wasm address.
Native.prototype.copy = function (data, owned) {
  var n = data.byteLength, block = this.alloc(n || 4); owned.push(block);
  this.u8().set(new Uint8Array(data.buffer, data.byteOffset, n), block.wa);
  return block.wa;
};
Native.prototype.words = function (wa, list, at) {
  var dv = this.dv(); at = at || 0;
  for (var i = 0; i < list.length; i++) dv.setUint32(wa + (at + i) * 4, list[i] >>> 0, true);
};
Native.prototype.createColor = function (res) {
  if (this.colors[res.id]) invalid('duplicate color resource');
  var block = this.alloc(res.width * res.height * 4, true);
  block.id = res.id; block.width = res.width; block.height = res.height; block.format = 21; block.pitch = res.width * 4;
  this.u8().fill(0, block.wa, block.wa + block.bytes);
  this.colors[res.id] = block;
  return 1;
};
Native.prototype.color = function (res) {
  var t = this.colors[res.id];
  if (!t) invalid('unknown color attachment');
  return t;
};
Native.prototype.depthSurface = function (meta) {
  var s = this.depths[meta.id];
  if (s) return s;
  s = this.alloc(meta.width * meta.height * 4, true);
  s.width = meta.width; s.height = meta.height; s.format = meta.format; s.pitch = meta.width * 4;
  if (this.e().d3d_software_clear(0, s.width, s.height, s.pitch, 0, s.wa, s.pitch, 1, 2) !== 0) {
    this.free(s); invalid('depth initialization failed');
  }
  this.depths[meta.id] = s;
  return s;
};
// clear(color[4], flags, depth, rects|null, depthAttachment, stencil, colorAttachment, colorMask)
Native.prototype.clear = function (c4, flags, depth, rects, depthAttachment, stencil, colorAttachment, colorMask) {
  var target = this.color(colorAttachment), W = target.width, H = target.height, e = this.e();
  if (!(depth >= 0 && depth <= 1)) depth = depth > 1 ? 1 : 0;
  var c = [Math.round(c4[0] * 255), Math.round(c4[1] * 255), Math.round(c4[2] * 255), Math.round(c4[3] * 255)];
  var surface = flags & 6 ? this.depthSurface(depthAttachment) : null;
  var storedDepth = surface ? e.d3d_software_quantize_depth(surface.format, depth) : depth;
  var packed = (c[3] << 24 | c[0] << 16 | c[1] << 8 | c[2]) >>> 0;
  var mask = ((colorMask & 1 ? 0xff0000 : 0) | (colorMask & 2 ? 0xff00 : 0) |
    (colorMask & 4 ? 0xff : 0) | (colorMask & 8 ? 0xff000000 : 0)) >>> 0;
  var regions = rects || [[0, 0, W, H]];
  for (var i = 0; i < regions.length; i++) {
    var r = regions[i];
    if (!(r[2] >= r[0] && r[3] >= r[1])) continue;   // render-clear: invalid ordering
    var left = Math.max(0, r[0]), top = Math.max(0, r[1]), right = Math.min(W, r[2]), bottom = Math.min(H, r[3]);
    if (!(right > left && bottom > top)) continue;
    var offset = top * target.pitch + left * 4;
    var dw = surface ? surface.wa + top * surface.pitch + left * 4 : 0, dp = surface ? surface.pitch : 0;
    var rc = colorMask === 15
      ? e.d3d_software_clear(target.wa + offset, right - left, bottom - top, target.pitch, packed, dw, dp, storedDepth, flags & 3)
      : e.d3d_software_clear_masked(target.wa + offset, right - left, bottom - top, target.pitch, packed, dw, dp, storedDepth, flags & 3, mask);
    if (rc !== 0) invalid('native clear failed');
  }
  return 1;
};
Native.prototype.releaseTextures = function () {
  for (var k in this.resident) this.free(this.resident[k]);
  this.resident = {}; this.residentN = 0;
};
Native.prototype.residentLevel = function (level) {
  var held = this.resident[level.key];
  if (held) return held.wa;
  if (!(level.pixels instanceof Uint8Array) || level.pixels.length !== level.width * level.height * 4) invalid('texture not resident');
  var block = this.alloc(level.pixels.byteLength);
  this.u8().set(level.pixels, block.wa);
  this.resident[level.key] = block; this.residentN++;
  return block.wa;
};
Native.prototype.release = function (draw) {
  if (!draw || draw.released) return;
  draw.released = true;
  var e = this.e(), i;
  if (draw.context) e.d3d_software_free(draw.context);
  for (i = 0; i < draw.programs.length; i++) e.d3d_shader_vm_free(draw.programs[i]);
  for (i = 0; i < draw.bundles.length; i++) e.d3d_fixed_free(draw.bundles[i]);
  for (i = 0; i < draw.owned.length; i++) this.free(draw.owned[i]);
};
// program(): a native-IR pixel shader -> VM program. The web compiles it
// again for every draw; here it is compiled once per combiner state and kept
// with its IR block until the context closes (a create only binds constants
// into it, as the fixed-function cache's shared vertex programs already do).
// Also what the draw needs from it: the texture coordinates it reads (bank
// 3) and the samplers it uses.
Native.prototype.pixelProgram = function (shader) {
  var n = shader.native;
  if (n && n.owner === this) return n;
  var block = this.alloc(shader.nativeBytes.byteLength);
  this.u8().set(shader.nativeBytes, block.wa);
  var ir = irRead(this.dv(), block.wa);
  if (ir.stage !== 'pixel') { this.free(block); invalid('shader stage mismatch'); }
  var program = this.e().d3d_shader_vm_compile(block.wa) >>> 0;
  if (!program) { this.free(block); invalid('shader exceeds native VM implementation'); }
  var uv = 0, sampled = [];
  irOperands(ir.nativeBytes, function (op, dst, bank, index) {
    if (bank === 3 && index <= 5) uv |= 1 << index;
    if (inList(op, [66, 67, 68, 69, 70, 72, 74, 75, 76, 82, 83]) && sampled.indexOf(dst) < 0) {
      if (dst > 5) invalid('missing pixel sampler' + dst);
      sampled.push(dst);
    }
  });
  n = shader.native = { owner: this, block: block, pointer: program, uv: uv, sampled: sampled };
  this.programs.push(n);
  return n;
};
// fixedPrograms(snapshot, vp, draw, fixedVS = true, fixedPS = false, uvRequired)
// for the Glide vertex: pretransformed POSITIONT + COLOR0 + TEXCOORD0.
// The inputs depend only on which TMUs are bound, uvRequired and the target
// size (the viewport), so they and the lane layout derived from
// the lowered program are kept per key; the bundle itself comes from the
// native fixed cache every draw and is released after it, as on the web.
Native.prototype.fixedVertex = function (snap, vp, draw, uvRequired) {
  var e = this.e(), dv = this.dv(), tex = snap.textures;
  var key = ((tex[0] ? 1 : 0) | (tex[1] ? 2 : 0) | (uvRequired << 2)) + ':' + vp.width + 'x' + vp.height, f = this.fixed[key];
  if (!f) f = this.fixed[key] = this.fixedInputs(tex, vp);
  var bundle = e.d3d_fixed_compile_cached(this.fixedCache, f.block.wa, f.table.wa, 6, 1, uvRequired) >>> 0;
  if (!bundle) invalid('native fixed-state validation or lowering rejected');
  draw.bundles.push(bundle);
  if (!f.layout) f.layout = vertexLayout(irRead(dv, dv.getUint32(bundle + 4, true)));
  return { pointer: dv.getUint32(bundle + 12, true), layout: f.layout };
};
Native.prototype.fixedInputs = function (tex, vp) {
  var dv = this.dv(), stages = IDENTITY_STAGES, stage = stages[0], i;
  var block = this.alloc(288); this.owned.push(block);
  this.u8().fill(0, block.wa, block.wa + 288);
  // registers: position 0, diffuse 5, uv(stage0 texCoordIndex 0) 7.
  this.words(block.wa, [0x44465831, 1, 17 | 2 | 4 | (tex[0] ? 8 : 0), 0, 5, 7,
    0, 0, 0, 0, 0, 0, 0, 0, 0, stage.transformFlags, stage.texCoordIndex, vp.x, vp.y, vp.width, vp.height]);
  dv.setFloat32(block.wa + 21 * 4, vp.minZ, true); dv.setFloat32(block.wa + 22 * 4, vp.maxZ, true);
  var table = this.alloc(6 * 160); this.owned.push(table);
  this.u8().fill(0, table.wa, table.wa + 960);
  var terminated = false;
  for (i = 0; i < 6; i++) {
    var s = stages[i] || { colorOp: 1 };
    var active = !terminated && s.colorOp !== 1 && !(s.colorArg1 === 2 && !tex[i]);
    if (!active) terminated = true;
    var index = s.texCoordIndex === undefined ? i : s.texCoordIndex;
    var reg = index === 0 ? 7 : index === 1 ? 8 : 16;   // GLIDE_ATTRS TEXCOORD0/1
    this.words(table.wa, [s.colorOp, s.colorArg1 === undefined ? 2 : s.colorArg1, s.colorArg2 === undefined ? 1 : s.colorArg2,
      s.alphaOp === undefined ? 1 : s.alphaOp, s.alphaArg1 === undefined ? 2 : s.alphaArg1, s.alphaArg2 === undefined ? 1 : s.alphaArg2,
      0xffffffff, tex[i] ? 1 : 0, reg, s.transformFlags || 0, index, 1, 1, 1, reg !== 16 ? 4 : 0, 0], i * 40);
    dv.setUint32(table.wa + (i * 40 + 32) * 4, 16, true);
    dv.setUint32(table.wa + (i * 40 + 33) * 4, 2, true);   // localViewer default
  }
  return { block: block, table: table, layout: null };
};
// Which packed lane carries each vertex input the lowered program reads
// (prepareBatch's selected/registers/uvCount for the Glide declaration).
function vertexLayout(ir) {
  var inputs = [], decl = {}, i;
  irOperands(ir.nativeBytes, function (op, dst, bank, index) { if (bank === 1 && inputs.indexOf(index) < 0) inputs.push(index); });
  ir.instructions.forEach(function (ins) {
    if (ins.opcode === 31) decl[ins.args[1] & 2047] = { usage: ins.args[0] & 15, usageIndex: (ins.args[0] >>> 16) & 15 };
  });
  var selected = [null, null, null, null, null, null, null, null, null], registers = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  var uvCount = 1;
  for (i = 0; i < inputs.length; i++) {
    var reg = inputs[i], sem = decl[reg], a = null;
    if (reg > 15) invalid('vertex register implementation limit');
    for (var k = 0; k < GLIDE_ATTRS.length; k++) {
      var c = GLIDE_ATTRS[k];
      if (sem ? c.usage === sem.usage && c.usageIndex === sem.usageIndex : c.register === reg) { a = c; break; }
    }
    if (!a) invalid('missing vertex input v' + reg);
    var slot = a.usage === 9 ? 0 : a.usage === 10 ? 1 : 2 + a.usageIndex;
    if (selected[slot]) invalid('only one position/diffuse and six UV linkages are implemented');
    selected[slot] = a; registers[slot] = reg;
    if (slot >= 2 && slot < 8) uvCount = Math.max(uvCount, slot - 1);
  }
  var slots = 2 + uvCount, used = {};
  for (i = 0; i < 9; i++) if (selected[i]) used[registers[i]] = 1;
  for (i = 0; i < slots; i++) if (!selected[i]) {
    for (var r = 0; r < 16; r++) if (!used[r]) { registers[i] = r; used[r] = 1; break; }
  }
  return { selected: selected, registers: registers, uvCount: uvCount, slots: slots };
}
Native.prototype.bindTexture = function (texture, stage, draw, bind) {
  var levels = texture.levels === undefined ? [texture] : texture.levels, s = texture.sampler || {};
  function value(k, d) { return s[k] === undefined ? d : s[k]; }
  if (levels.length < 1 || levels.length > 12) invalid('invalid mip level count');
  var table = this.alloc(levels.length * 16); draw.owned.push(table);
  for (var i = 0; i < levels.length; i++) {
    var level = levels[i];
    var pixels = typeof level.key === 'string' ? this.residentLevel(level) : this.copy(level.pixels, draw.owned);
    this.words(table.wa, [pixels, level.width, level.height, level.width * 4], i * 4);
  }
  var desc = this.alloc(64); draw.owned.push(desc);
  this.words(desc.wa, [1, levels.length, table.wa, 0, value('addressU', 1), value('addressV', 1), 0,
    value('min', 1), value('mag', 1), value('mip', 0), 0, 0, 0, texture.width, texture.height, 0]);
  this.dv().setFloat32(desc.wa + 40, 0, true);
  bind('d3d_software_bind_texture_mips', stage, desc.wa);
};
// draw(snapshot): prepare (deferred) + step to completion + release, for
// one Glide triangle list (primitive 4, no indices, <= 252 vertices).
Native.prototype.draw = function (snap) {
  var draw = { owned: [], programs: [], bundles: [], context: 0, released: false };
  try { this.drawInto(snap, draw); }
  finally { this.release(draw); }
  return 1;
};
Native.prototype.drawInto = function (snap, draw) {
  var e = this.e(), dv = this.dv(), state = snap.state, i;
  var count = snap.primitiveCount * 3, n = count;
  // Merge adjacent free blocks first (the web's prepare() does this before
  // every draw): each draw allocates and frees a context of ~1.1 KB per
  // vertex, and without it the guest heap fragments until allocations fail.
  if (e.d3d_render_coalesce_heap && e.d3d_render_coalesce_heap() < 0) invalid('invalid native free list');
  if (snap.primitiveCount < 1 || snap.primitiveCount > 256) invalid('primitive count');
  var alpha = state.alphaTest ? [1, 1, state.alphaFunc, state.alphaRef >>> 0] : null;
  var blend = [1, 3, state.srcblend, state.dstblend, 1, state.srcblendalpha, state.dstblendalpha, 1, 0xffffffff];
  var target = this.color(snap.colorAttachment), tw = target.width, th = target.height;
  var vp = { x: 0, y: 0, width: tw, height: th, minZ: 0, maxZ: 1 };
  var sc = snap.scissor;
  // The web rejects a scissor outside the target; clamp it instead.
  var sl = Math.max(0, Math.min(tw, sc.left | 0)), st = Math.max(0, Math.min(th, sc.top | 0));
  var sr = Math.max(sl, Math.min(tw, sc.right | 0)), sb = Math.max(st, Math.min(th, sc.bottom | 0));
  var ps = this.pixelProgram(snap.pixelShader);
  // uvRequired: Glide fragment state needs texture0 (it carries the original
  // 1/W), plus every texture coordinate the pixel program reads (bank 3).
  var uvRequired = (snap.glide ? 1 : 0) | ps.uv, sampled = ps.sampled;
  var vs = this.fixedVertex(snap, vp, draw, uvRequired);
  var L = vs.layout, selected = L.selected, registers = L.registers, uvCount = L.uvCount;
  var slots = L.slots, packedStride = slots * 16;
  var src = snap.vertices, packed = new Float32Array(n * slots * 4);
  for (i = 0; i < n; i++) for (var s = 0; s < slots; s++) {
    var at = (i * slots + s) * 4, sa = selected[s];
    if (sa) { var so = i * 16 + sa.offset / 4; packed[at] = src[so]; packed[at + 1] = src[so + 1]; packed[at + 2] = src[so + 2]; packed[at + 3] = src[so + 3]; }
    else if (s === 1) { packed[at] = packed[at + 1] = packed[at + 2] = packed[at + 3] = 1; }
    else packed[at + 3] = 1;
  }
  var vertices = this.copy(packed, draw.owned);
  var pc = snap.pixelConstants, pcWA = this.copy(pc, draw.owned);
  var desc = this.alloc(128); draw.owned.push(desc);
  this.u8().fill(0, desc.wa, desc.wa + 128);
  var extended = uvCount > 1, extraMap = 0;
  for (i = 3; i < 2 + uvCount; i++) extraMap |= registers[i] << ((i - 3) * 4);
  var depth = this.depthSurface(snap.depthAttachment);
  this.words(desc.wa, [0x44535031, uvCount > 4 ? 3 : extended ? 2 : 1, tw, th, target.wa, target.pitch, depth.wa, depth.pitch,
    vertices, count, packedStride, 0, count, vs.pointer, ps.pointer, 0, 0, pcWA, pc.length / 4,
    vp.x, vp.y, vp.width, vp.height]);
  dv.setFloat32(desc.wa + 23 * 4, vp.minZ, true); dv.setFloat32(desc.wa + 24 * 4, vp.maxZ, true);
  this.words(desc.wa, [(state.zenable ? (1 | (state.zwrite ? 2 : 0)) : 0) | 4, state.zfunc, state.colorWriteMask,
    state.cull, registers[0] | registers[1] << 4 | registers[2] << 8, extended ? uvCount : 0, extraMap], 25);
  draw.context = e.d3d_software_create_deferred(desc.wa, 0) >>> 0;
  if (!draw.context) invalid('native raster validation rejected (' + count + ' vertices)');
  var status = 1;
  while (status === 1) status = e.d3d_software_prepare_step(draw.context, 1024, 8);
  if (status !== 0) invalid('native raster setup failed (' + status + ')');
  function bind(name) {
    var args = [draw.context].concat(Array.prototype.slice.call(arguments, 1));
    if (!e[name].apply(e, args)) invalid('native binding rejected: ' + name);
  }
  if (!e.d3d_software_bind_depth_format(draw.context, depth.format)) invalid('native depth format rejected');
  bind('d3d_software_bind_fill', 3, 1);
  bind('d3d_software_bind_scissor', 1, sl, st, sr, sb);
  if (alpha) {
    var ad = this.alloc(16); draw.owned.push(ad); this.words(ad.wa, alpha);
    bind('d3d_software_bind_alpha', ad.wa);
  }
  var bd = this.alloc(36); draw.owned.push(bd); this.words(bd.wa, blend);
  bind('d3d_software_bind_blend', bd.wa);
  for (i = 0; i < sampled.length; i++) this.bindTexture(snap.textures[sampled[i]] || UNBOUND_SAMPLER, sampled[i], draw, bind);
  if (snap.glide) {
    var g = snap.glide, gd = this.alloc(96); draw.owned.push(gd);
    this.words(gd.wa, [1, 4, g.color >>> 0, g.depthMode, 0, g.fogMode, 0, 0]);
    dv.setFloat32(gd.wa + 16, g.bias, true);
    this.u8().set(g.table, gd.wa + 32);
    bind('d3d_software_bind_glide', gd.wa);
  }
  for (i = 0; i < sampled.length; i++) bind('d3d_software_bind_projection', sampled[i], 0);
  status = 1;
  while (status === 1) status = e.d3d_software_step(draw.context, 256);
  if (status !== 0) invalid('native raster execution failed (' + status + ')');
};
Native.prototype.destroy = function () {
  if (this.destroyed) return;
  this.destroyed = true;
  this.releaseTextures();
  var k;
  for (k in this.colors) this.free(this.colors[k]);
  for (k in this.depths) this.free(this.depths[k]);
  this.colors = {}; this.depths = {};
  for (k = 0; k < this.programs.length; k++) { this.e().d3d_shader_vm_free(this.programs[k].pointer); this.free(this.programs[k].block); }
  for (k = 0; k < this.owned.length; k++) this.free(this.owned[k]);
  this.programs = []; this.owned = []; this.fixed = {};
  if (this.fixedCache) { this.e().d3d_fixed_cache_free(this.fixedCache); this.fixedCache = 0; }
};

// ---- glide-software.js Device -----------------------------------------------
function Device(o) {
  this.o = o;
  this.native = null;
  this.stats = { draws: 0, triangles: 0, presents: 0, swaps: 0, uploads: 0, uploadBytes: 0,
    shaderVariants: 0, lfbReads: 0, lfbWrites: 0, clears: 0, errors: 0, ms: 0 };
  this.ram = new Uint8Array(TEXTURE_BYTES);
  this.ram1 = new Uint8Array(TEXTURE_BYTES);
  this.palette = new Uint32Array(256);
  this.textures = {};
  this.programs = {};
}
Device.prototype.submit = function (op, bytes) {
  try {
    var result = this.execute(op, bytes);
    if (this.frontDirty && this.active) this.present();
    return result;
  } catch (error) { this.stats.errors++; throw error; }
};
Device.prototype.target = function (index) {
  if (index > 1) fail('aux color buffer');
  return { id: this.colorIds[index], width: this.width, height: this.height, format: 21 };
};
Device.prototype.execute = function (op, bytes) {
  var v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  function need(n) { if (bytes.length < n) fail('truncated packet'); }
  function u(i) { return v.getUint32(i * 4, true); }
  var i;
  if (op === 0) {
    var at = 0;
    while (at < bytes.length) {
      if (bytes.length - at < 8) fail('batch header');
      var command = v.getUint32(at, true), n = v.getUint32(at + 4, true);
      if (!command || n > bytes.length - at - 8) fail('batch bounds');
      var payload = bytes.subarray(at + 8, at + 8 + n);
      at += 8 + ((n + 3) & ~3);
      // Consecutive draws with the same 256-byte state merge into one.
      if (command === 5 && n >= 436) {
        var draws = [payload], size = n;
        while (at + 8 <= bytes.length && v.getUint32(at, true) === 5) {
          var length = v.getUint32(at + 4, true);
          if (length < 436 || length > bytes.length - at - 8 || size + length - 256 > 256 + 252 * 60) break;
          var equal = true;
          for (var j = 0; j < 256; j++) if (bytes[at + 8 + j] !== payload[j]) { equal = false; break; }
          if (!equal) break;
          draws.push(bytes.subarray(at + 8, at + 8 + length));
          size += length - 256;
          at += 8 + ((length + 3) & ~3);
        }
        if (draws.length > 1) {
          var merged = new Uint8Array(size), offset = payload.length;
          merged.set(payload);
          for (i = 1; i < draws.length; i++) { merged.set(draws[i].subarray(256), offset); offset += draws[i].length - 256; }
          payload = merged;
        }
      }
      this.execute(command, payload);
    }
    if (at !== bytes.length) fail('batch alignment');
    return 1;
  }
  if (op === 1) {
    need(20);
    if (this.native) fail('already open');
    this.hwnd = u(0); this.width = u(1); this.height = u(2); this.colorFormat = u(3); this.origin = u(4);
    this.native = new Native({ width: this.width, height: this.height, exports: this.o.exports, mem: this.o.mem });
    // Word 5 is nColBuffers (older 20-byte packets mean 2). One color
    // buffer: front and back are one surface, a swap only presents it.
    this.singleBuffered = bytes.length >= 24 && u(5) === 1;
    this.colorIds = this.singleBuffered ? [1, 1] : [1, 2];
    this.depthAttachment = { id: 1, width: this.width, height: this.height, format: 80 };
    this.active = true; this.gamma = 1; this.gammaTable = null;
    for (i = 0; i < (this.singleBuffered ? 1 : 2); i++) this.native.createColor(this.target(i));
    return 1;
  }
  if (op === 2) { this.destroy(); return 1; }
  if (!this.native) fail('closed context');
  if (op === 19) { if (bytes.length) fail('completion barrier payload'); return 1; }
  if (op === 13 || op === 14) {
    this.gammaTable = gammaTable(op, bytes, this.gammaTable, this.gamma);
    this.frontDirty = true;
    return 1;
  }
  if (op === 3) {
    need(12);
    var base = bytes.length >= 268 ? 64 : 0, c = color(u(base), this.colorFormat);
    c[3] = (u(base + 1) & 255) / 255;
    var tgt = base ? u(45) : 1;
    if (base) this.active = !!u(61);
    var rect = base ? [[u(26), u(25) ? this.height - u(29) : u(27), u(28), u(25) ? this.height - u(27) : u(29)]] : null;
    this.native.clear(c, base ? (u(30) || u(31) ? 1 : 0) | (u(13) ? 2 : 0) : 3, u(base + 2) / 65535, rect,
      this.depthAttachment, 0, this.target(tgt), base ? (u(30) ? 7 : 0) | (u(31) ? 8 : 0) : 15);
    this.stats.clears++;
    if (tgt === 0) this.frontDirty = true;
    return 1;
  }
  if (op === 4) {
    this.colorIds.reverse();
    this.stats.swaps++;
    if (bytes.length >= 256) { this.active = !!u(61); this.gamma = v.getFloat32(53 * 4, true); }
    this.frontDirty = true;
    if (this.active) this.present();
    return 1;
  }
  if (op === 5) { this.draw(bytes); return 1; }
  if (op === 11 || op === 12) { this.primitive(op, bytes); return 1; }
  if (op >= 15 && op <= 17) {
    if (op === 15) this.draw(bytes, true); else this.primitive(op === 16 ? 11 : 12, bytes, true);
    return 1;
  }
  if (op === 18) {
    need(4);
    var unit = u(0);
    if (unit > 1) fail('TMU upload selector');
    return this.upload(bytes.subarray(4), unit);
  }
  if (op === 6) return this.upload(bytes, 0);
  if (op === 7) {
    need(1024);
    for (i = 0; i < 256; i++) this.palette[i] = u(i);
    this.invalidateTextures();
    return 1;
  }
  if (op === 8) { need(64); this.fogTable = bytes.slice(0, 64); return 1; }
  if (op === 9 || op === 10) {
    need(20);
    if (u(0) > 1 || u(1) > 1 || u(2) !== 0 || u(3) !== this.width || u(4) !== this.height) fail('LFB mode');
    need(20 + this.width * this.height * 2);
    var W = this.width, H = this.height, flip = u(1), t = this.native.color(this.target(u(0)));
    var m = this.o.mem(), x, y, p, q;
    if (op === 9) {
      // Readback: RGB565 into the packet (the caller's guest storage).
      for (y = 0; y < H; y++) {
        var row = t.wa + (flip ? H - 1 - y : y) * t.pitch;
        for (x = 0; x < W; x++) {
          p = row + x * 4;
          var word = ((m[p + 2] >> 3) << 11) | ((m[p + 1] >> 2) << 5) | (m[p] >> 3);
          q = 20 + (y * W + x) * 2;
          bytes[q] = word & 255; bytes[q + 1] = word >> 8;
        }
      }
      this.stats.lfbReads++;
    } else {
      var B5 = LUT5, G6 = LUT6;
      for (y = 0; y < H; y++) {
        var drow = t.wa + (flip ? H - 1 - y : y) * t.pitch;
        for (x = 0; x < W; x++) {
          q = 20 + (y * W + x) * 2;
          var cc = bytes[q] | (bytes[q + 1] << 8);
          p = drow + x * 4;
          m[p] = B5[cc & 31]; m[p + 1] = G6[(cc >> 5) & 63]; m[p + 2] = B5[cc >> 11]; m[p + 3] = 255;
        }
      }
      this.stats.lfbWrites++;
      if (u(0) === 0) this.frontDirty = true;
    }
    return 1;
  }
  fail('packet opcode ' + op);
};
var LUT5 = new Uint8Array(32), LUT6 = new Uint8Array(64);
(function () {
  for (var i = 0; i < 32; i++) LUT5[i] = Math.round((i * 255) / 31);
  for (i = 0; i < 64; i++) LUT6[i] = Math.round((i * 255) / 63);
})();
Device.prototype.upload = function (bytes, unit) {
  var v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), ram = unit ? this.ram1 : this.ram;
  function u(i) { return v.getUint32(i * 4, true); }
  if (bytes.length < 28) fail('truncated upload');
  var start = u(0), layout = textureLayout(u(1), u(2), u(3), u(4), u(5)), n = u(6), sum = 0;
  if (bytes.length < 28 + n) fail('truncated upload');
  for (var i = 0; i < layout.levels.length; i++) sum += layout.levels[i].size;
  if (n < sum || start > ram.length || n > ram.length - start) fail('texture bounds');
  ram.set(bytes.subarray(28, 28 + n), start);
  this.invalidateTextures();
  this.stats.uploads++;
  this.stats.uploadBytes += n;
  return 1;
};
// What the guest sees in its front buffer: 32 bpp BGRA rows in wasm memory.
Device.prototype.front = function () { return this.native && this.native.colors[this.colorIds[0]]; };
Device.prototype.present = function () {
  this.stats.presents++;
  this.frontDirty = false;
  this.presentSeq = (this.presentSeq || 0) + 1;
  if (this.o.onPresent) this.o.onPresent({ hwnd: this.hwnd, width: this.width, height: this.height });
};
Device.prototype.primitive = function (op, bytes, dual) {
  var stateBytes = dual ? DUAL_STATE_BYTES : STATE_BYTES, count = op === 11 ? 2 : 1, i, j;
  if (bytes.length !== stateBytes + count * 60) fail('primitive packet');
  var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), a = [], b;
  for (i = 0; i < 15; i++) a.push(view.getFloat32(stateBytes + i * 4, true));
  if (count === 2) { b = []; for (i = 0; i < 15; i++) b.push(view.getFloat32(stateBytes + 60 + i * 4, true)); }
  else b = a;
  var dx = b[0] - a[0], dy = b[1] - a[1], length = Math.sqrt(dx * dx + dy * dy);
  if (count === 2 && !length) return;
  var ox = count === 1 ? 0.5 : (-dy / length) * 0.5, oy = count === 1 ? 0.5 : (dx / length) * 0.5;
  // Geometry expansion only: native shared-edge coverage shades the quad.
  var corners = count === 1
    ? [[a, -0.5, -0.5], [a, 0.5, -0.5], [a, -0.5, 0.5], [a, 0.5, 0.5]]
    : [[a, ox, oy], [a, -ox, -oy], [b, ox, oy], [b, -ox, -oy]];
  var packet = new Uint8Array(stateBytes + 6 * 60), pv = new DataView(packet.buffer);
  packet.set(bytes.subarray(0, stateBytes));
  pv.setUint32(24 * 4, 0, true);
  var order = [0, 1, 2, 2, 1, 3];
  for (i = 0; i < 6; i++) {
    var cn = corners[order[i]], vert = cn[0];
    for (j = 0; j < 15; j++)
      pv.setFloat32(stateBytes + i * 60 + j * 4, vert[j] + (j === 0 ? cn[1] : j === 1 ? cn[2] : 0), true);
  }
  this.draw(packet, dual);
};
Device.prototype.invalidateTextures = function () {
  this.textures = {};
  if (this.native) this.native.releaseTextures();
};
Device.prototype.texture = function (s, unit) {
  var ram = unit ? this.ram1 : this.ram, key = unit + '/' + s.slice(32, 38).join('/');
  var t = this.textures[key];
  if (t) return t;
  var start = s[32], layout = textureLayout(s[33], s[34], s[35], s[36], s[37]), end = start, i;
  for (i = 0; i < layout.levels.length; i++) end += layout.levels[i].size;
  // A Voodoo TMU samples whatever its RAM holds (zero-initialised).
  if (s[37] !== 3 || end > ram.length)
    fail('texture source: TMU' + unit + ' 0x' + start.toString(16) + '..0x' + end.toString(16) + ' evenOdd=' + s[37] +
      ' lod ' + s[33] + '..' + s[34] + ' aspect=' + s[35] + ' format=' + s[36] +
      (end > ram.length ? ' exceeds the ' + ram.length + '-byte TMU RAM' : ' needs a second TMU for split even/odd chains'));
  var levels = [];
  for (i = 0; i < layout.levels.length; i++) {
    var l = layout.levels[i];
    levels.push({ key: 'glide/' + key + '/' + l.lod, width: l.width, height: l.height,
      pixels: decodeTexture(ram.subarray(start + l.offset, start + l.offset + l.size), s[36], this.palette) });
  }
  t = { width: levels[0].width, height: levels[0].height, levels: levels };
  this.textures[key] = t;
  return t;
};
var BAD_TMU_FACTORS = [4, 5, 12, 13];
function blendFactor(n, src) {
  var list = [1, 5, src ? 9 : 3, 7, 2, 6, src ? 10 : 4, 8];
  if (n === 15 && src) return 11;
  if (list[n] === undefined) fail('blend factor');
  return list[n];
}
Device.prototype.draw = function (bytes, dual) {
  var stateBytes = dual ? DUAL_STATE_BYTES : STATE_BYTES, second = dual ? secondTMU(bytes) : null, i;
  if (bytes.length < stateBytes + 3 * VERTEX_BYTES) fail('draw packet');
  var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), s = [];
  for (i = 0; i < 64; i++) s.push(dv.getUint32(i * 4, true));
  if (s[45] > 1 || s[11] > 2 || s[22] > 3) fail('render buffer, depth or fog mode');
  if (inList(s[47], BAD_TMU_FACTORS) || inList(s[49], BAD_TMU_FACTORS)) fail('TMU detail/LOD combine factor');
  this.active = !!s[61];
  this.gamma = dv.getFloat32(53 * 4, true) || 1;
  var chain = textureChain(s, second), textured = chain.textured;
  if (chain.useSecond && (inList(second[47], BAD_TMU_FACTORS) || inList(second[49], BAD_TMU_FACTORS)))
    fail('TMU detail/LOD combine factor');
  var t = chain.local0 ? this.texture(s, 0) : null, t1 = chain.local1 ? this.texture(second, 1) : null;
  var key = s.slice(0, 10).concat(s.slice(46, 52), s[20], s[22], textured ? 1 : 0, second ? second.slice(46, 52) : []).join('/');
  var ps = this.programs[key];
  if (!ps) { ps = pixelShader(s, textured, second); this.programs[key] = ps; this.stats.shaderVariants++; }
  var count = (bytes.length - stateBytes) / VERTEX_BYTES;
  if (count !== Math.floor(count) || count % 3 || count > 252) fail('vertex count');
  var nominal = dimensions(0, s[35]), nominal1 = dimensions(0, second ? second[35] : 3);
  var vertices = new Float32Array(count * 16), H = this.height, flipY = s[25];
  var zLane = !(s[11] === 2 && s[22] !== 3), bias = (s[44] << 16) >> 16, oow1 = s[54] & 2;
  var p = 0, f = function (j) { return dv.getFloat32(p + j * 4, true); };
  for (i = 0; i < count; i++) {
    p = stateBytes + i * VERTEX_BYTES;
    var o = i * 16;
    // The native rasterizer samples at integer centers; Glide's screen
    // coordinates use half-integer centers.
    vertices[o] = f(0) - 0.5;
    vertices[o + 1] = (flipY ? H - f(1) : f(1)) - 0.5;
    // The native W-depth hook uses oow. Only Z fog still consumes this lane
    // in W mode; all other cases may leave guest ooz unset.
    vertices[o + 2] = zLane ? Math.min(1, Math.max(0, (f(6) + bias) / 65535)) : 0;
    vertices[o + 3] = 1;
    vertices[o + 4] = f(3) / 255; vertices[o + 5] = f(4) / 255; vertices[o + 6] = f(5) / 255; vertices[o + 7] = f(7) / 255;
    vertices[o + 8] = f(9) / nominal[0]; vertices[o + 9] = f(10) / nominal[1];
    vertices[o + 10] = f(8); vertices[o + 11] = oow1 ? f(11) : f(8);
    vertices[o + 12] = f(12) / nominal1[0]; vertices[o + 13] = f(13) / nominal1[1];
    vertices[o + 14] = 0; vertices[o + 15] = dual ? f(14) : 1;
  }
  var constants = new Float32Array(20);
  constants.set(color(s[10], this.colorFormat));
  constants.set([1, 1, 1, 1], 4);
  constants.set(color(s[21], this.colorFormat), 12);
  for (i = 16; i < 20; i++) constants[i] = 0.5 / 255;
  var glide;
  if (s[11] === 2 || s[22]) {
    var fc = color(s[23], this.colorFormat);
    glide = { depthMode: s[11], fogMode: s[22], bias: bias,
      color: (0xff000000 | (Math.round(fc[0] * 255) << 16) | (Math.round(fc[1] * 255) << 8) | Math.round(fc[2] * 255)) >>> 0,
      table: this.fogTable || new Uint8Array(64) };
  }
  function sampler(st) {
    return { addressU: st[38] ? 3 : 1, addressV: st[39] ? 3 : 1, min: st[40] ? 2 : 1, mag: st[41] ? 2 : 1, mip: st[42] ? 1 : 0 };
  }
  var textures = [t ? { width: t.width, height: t.height, levels: t.levels, sampler: sampler(s) } : null,
    t1 ? { width: t1.width, height: t1.height, levels: t1.levels, sampler: sampler(second) } : null];
  this.native.draw({
    primitiveCount: count / 3,
    vertices: vertices,
    colorAttachment: this.target(s[45]),
    depthAttachment: this.depthAttachment,
    glide: glide,
    pixelShader: ps,
    pixelConstants: constants,
    state: {
      zenable: !!s[11], zwrite: !!s[13], zfunc: s[12] + 1,
      cull: s[24] ? (s[24] === 1 ? 2 : 3) : 1,
      srcblend: blendFactor(s[14], true), dstblend: blendFactor(s[15], false),
      srcblendalpha: blendFactor(s[16], true), dstblendalpha: blendFactor(s[17], false),
      colorWriteMask: (s[30] ? 7 : 0) | (s[31] ? 8 : 0),
      alphaTest: s[18] !== 7, alphaFunc: s[18] + 1, alphaRef: s[19]
    },
    scissor: { left: s[26], top: flipY ? H - s[29] : s[27], right: s[28], bottom: flipY ? H - s[27] : s[29] },
    textures: textures
  });
  this.stats.draws++;
  this.stats.triangles += count / 3;
  if (s[45] === 0) this.frontDirty = true;
};
Device.prototype.destroy = function () {
  if (this.native) this.native.destroy();
  this.native = null;
  this.textures = {}; this.programs = {};
};

// ---- glide-host.js Bridge (synchronous software route only) ---------------
function createBridge(o) {
  var log = o.log || function () {};
  var bridge = { device: null, stats: { batches: 0, bytes: 0, presents: 0, ms: 0, gammaMs: 0 }, errors: {}, view: null };
  function fresh() {
    return new Device({ exports: o.exports, mem: o.mem, onPresent: function (frame) {
      bridge.stats.presents++;
      if (o.onPresent) o.onPresent(frame);
    } });
  }
  function close() {
    var d = bridge.device;
    bridge.device = null;
    if (bridge.view && d && d.native) d.native.free(bridge.view);
    bridge.view = null;
    try { if (d) d.submit(2, new Uint8Array(0)); }
    finally { if (o.onClose) o.onClose(); }
  }
  function open(bytes) {
    if (bytes.byteLength < 20) throw new RangeError('Glide open packet is truncated');
    var v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var width = v.getUint32(4, true), height = v.getUint32(8, true);
    if (!width || !height || width > 4096 || height > 4096) return 0;
    if (bridge.device) throw new Error('Glide context is already open');
    bridge.device = fresh();
    try {
      var r = bridge.device.submit(1, bytes);
      if (!r) close();
      else log('[glide] open ' + width + 'x' + height + ' hwnd=0x' + v.getUint32(0, true).toString(16) +
        ' format=' + v.getUint32(12, true) + (bytes.length >= 24 ? ' buffers=' + v.getUint32(20, true) : ''));
      return r | 0;
    } catch (e) { close(); throw e; }
  }
  function submit(opcode, pointer, length) {
    var m = o.mem();
    pointer >>>= 0; length >>>= 0;
    if (pointer > m.length || length > m.length - pointer) throw new RangeError('Glide command packet is outside WASM memory');
    bridge.stats.bytes += length;
    if (opcode === 1) return open(m.slice(pointer, pointer + length));
    if (!bridge.device) throw new Error('Glide command without an open context');
    if (opcode === 0) bridge.stats.batches++;
    if (opcode === 2) { close(); return 1; }
    // Readback writes into the packet: hand the device the guest's bytes.
    var bytes = opcode === 9 ? m.subarray(pointer, pointer + length) : m.slice(pointer, pointer + length);
    return bridge.device.submit(opcode, bytes) | 0;
  }
  // The import: never let a packet error unwind through the guest. Log each
  // distinct error once, and answer 0 (open) or 1 (any other packet).
  bridge.submit = function (opcode, pointer, length) {
    var t0 = Date.now();
    try { return submit(opcode, pointer, length); }
    catch (e) {
      var msg = String(e && e.message || e);
      if (!bridge.errors[msg]) { bridge.errors[msg] = 1; log('[glide] op ' + opcode + ': ' + msg); }
      else bridge.errors[msg]++;
      return opcode === 1 ? 0 : 1;
    } finally {
      var t1 = Date.now();
      bridge.stats.ms += t1 - t0;
      if (o.statsMs && t1 - (bridge.logAt || 0) >= o.statsMs) report(t1);
    }
  };
  // One line per o.statsMs: swaps, draws and the time spent in Glide (packet
  // conversion + native raster) and in the gamma copy, per swap.
  function report(now) {
    var d = bridge.device, st = d && d.stats, last = bridge.last || {};
    if (st && bridge.logAt) {
      var swaps = st.swaps - (last.swaps || 0), ms = bridge.stats.ms - (last.ms || 0);
      var conv = bridge.stats.gammaMs - (last.gammaMs || 0), sec = (now - bridge.logAt) / 1000;
      log('[glide] ' + (swaps / sec).toFixed(1) + ' swaps/s, ' + ((st.draws - (last.draws || 0)) / Math.max(1, swaps)).toFixed(0) +
        ' draws/swap, ' + (ms / Math.max(1, swaps)).toFixed(1) + ' ms/swap in glide (' + (100 * ms / (now - bridge.logAt)).toFixed(0) +
        '% of wall), gamma copy ' + (conv / Math.max(1, swaps)).toFixed(1) + ' ms/swap, lfb r/w ' + st.lfbReads + '/' + st.lfbWrites +
        ', shaders ' + st.shaderVariants);
    }
    bridge.logAt = now;
    bridge.last = { swaps: st ? st.swaps : 0, draws: st ? st.draws : 0, ms: bridge.stats.ms, gammaMs: bridge.stats.gammaMs };
  }
  // The front buffer as a 32 bpp DIB-shaped surface for the compositor. With
  // a display gamma the pixels go through it into a separate buffer, once
  // per present.
  bridge.surface = function () {
    try { return surface(); }
    catch (e) {   // no room for the gamma copy: show the raw front buffer
      var msg = 'surface: ' + (e && e.message || e), d = bridge.device, f = d && d.front();
      if (!bridge.errors[msg]) { bridge.errors[msg] = 1; log('[glide] ' + msg); }
      return f ? { w: f.width, h: f.height, bpp: 32, bits: f.wa, stride: f.pitch, topDown: 1 } : null;
    }
  };
  function surface() {
    var d = bridge.device, f = d && d.front();
    if (!f) return null;
    var table = d.gammaTable, g = d.gamma > 0 ? d.gamma : 1;
    if (!table && g === 1) return { w: f.width, h: f.height, bpp: 32, bits: f.wa, stride: f.pitch, topDown: 1 };
    var view = bridge.view;
    if (!view || view.bytes !== f.bytes) view = bridge.view = d.native.alloc(f.bytes, true);
    if (view.seq !== d.presentSeq || view.src !== f.wa || view.gamma !== g || view.table !== table) {
      var t0 = Date.now();
      view.seq = d.presentSeq; view.src = f.wa; view.gamma = g; view.table = table;
      var lut = table, m = o.mem(), i;
      if (!lut) {
        lut = new Uint8Array(768);
        for (i = 0; i < 256; i++) lut[i] = lut[256 + i] = lut[512 + i] = Math.round(255 * Math.pow(i / 255, 1 / g));
      }
      // BGRA: byte 0 is blue (table 2), byte 2 red (table 0).
      for (var p = f.wa, q = view.wa, end = f.wa + f.bytes; p < end; p += 4, q += 4) {
        m[q] = lut[512 + m[p]]; m[q + 1] = lut[256 + m[p + 1]]; m[q + 2] = lut[m[p + 2]]; m[q + 3] = 255;
      }
      bridge.stats.gammaMs += Date.now() - t0;
    }
    return { w: f.width, h: f.height, bpp: 32, bits: view.wa, stride: f.pitch, topDown: 1 };
  }
  bridge.close = function () { if (bridge.device) close(); };
  bridge.deviceStats = function () { return bridge.device ? bridge.device.stats : null; };
  return bridge;
}

module.exports = { createBridge: createBridge, Device: Device, pixelShader: pixelShader,
  textureLayout: textureLayout, decodeTexture: decodeTexture, color: color, gammaTable: gammaTable };
