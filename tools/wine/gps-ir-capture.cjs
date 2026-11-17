// gps-ir-capture.cjs -- node preload for an upstream wine-assembly checkout.
//
// Wraps lib/gpu-stream-webgl.js's Executor._program so every program variant
// the WebGL executor links (pixel IR x vertex IR or LAYOUT x RASTER/BIND
// derived bits) is appended as one JSON line to $GPS_IR_CAPTURE: the IR
// bytes, the LAYOUT payload, the variant inputs and upstream's own vertex and
// fragment source (compileNativeIR + the executor's wrapper, GLSL ES 1.00 as
// handed to createProgram). tools/wine/test-gps-ir.sh feeds the lines to
// gps-ir-test, which generates ours from the same inputs and compares.
//
//   GPS_IR_CAPTURE=out.jsonl GPS_IR_TAG=glide NODE_OPTIONS="--require $PWD/tools/wine/gps-ir-capture.cjs" \
//     node test/run.js ...        (run inside the upstream clone)
//
// Read-only with respect to upstream: it patches the loaded module in memory.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');

const OUT = process.env.GPS_IR_CAPTURE;
const TAG = process.env.GPS_IR_TAG || path.basename(process.argv[2] || 'node');
const seen = new Set();
const hex = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('hex');

function layoutPayload(layout, id) {
  const elems = layout.programmable ? layout.elems : layout.attrs;
  const b = Buffer.alloc(12 + elems.length * 8);
  b.writeUInt32LE(id >>> 0, 0); b.writeUInt32LE(elems.length, 4); b.writeUInt32LE(layout.stride, 8);
  elems.forEach((e, i) => {
    const o = 12 + i * 8;
    b[o] = 0; b[o + 1] = e.color ? 4 : e.size - 1; b[o + 2] = e.usage; b[o + 3] = e.index;
    b.writeUInt16LE(e.offset, o + 4);
  });
  return b.toString('hex');
}

function patch(api) {
  const P = api && api.Executor && api.Executor.prototype;
  if (!P || P.__gpsIrCapture) return;
  P.__gpsIrCapture = true;
  const orig = P._program;
  P._program = function (rec, shader, layout, raster, opts = {}) {
    const b = this.backend, origCreate = b.createProgram;
    let captured = null;
    b.createProgram = function (vs, fs, attrs, uniforms, o) {
      captured = { vs, fs, attrs };
      return origCreate.call(this, vs, fs, attrs, uniforms, o);
    };
    let v;
    try { v = orig.call(this, rec, shader, layout, raster, opts); } finally { b.createProgram = origCreate; }
    if (!captured || !OUT) return v;
    const comp = this._compile(rec, shader, opts.cubeMask || 0);
    const slots = [];
    for (const n of comp.samplers) {
      const s = this.binds[n];
      if (!s) continue;
      slots.push({ n, kind: s.texture.kind, u: s.sampler.u, v: s.sampler.v, min: s.sampler.min, mag: s.sampler.mag, mip: s.sampler.mip });
    }
    let layoutId = 0;
    for (const [id, r] of this.res) if (r === layout) layoutId = id;
    const line = {
      tag: TAG,
      ps: hex(shader.ir),
      vs: opts.vs ? hex(opts.vs.ir) : null,
      layout: layoutPayload(layout, layoutId),
      raster: { alpha_func: raster.alpha_func, fog_mode: raster.fog_mode, fog_flags: raster.fog_flags,
        depth_mode: raster.depth_mode, linear: raster.linear, logic_op: raster.logic_op },
      cubeMask: opts.cubeMask || 0, logic: opts.logic || '', count: !!opts.count,
      slots, maxSamplers: this.maxSamplers,
      upstream: captured,
    };
    const key = crypto.createHash('sha1').update(JSON.stringify([line.ps, line.vs, line.layout, line.raster, line.cubeMask,
      line.logic, line.count, line.slots, captured.vs, captured.fs])).digest('hex');
    if (!seen.has(key)) {
      seen.add(key);
      line.key = key;
      fs.appendFileSync(OUT, JSON.stringify(line) + '\n');
    }
    return v;
  };
}

// Every IR blob that reaches the shader IR layer, whatever the executor:
// IR.canonical (WAT 09af1 ps1.x/vs -> core IR, the D3D9/D3D8 producers' path)
// and compileNativeIR (all GPS SHADER records and the old D3D9 transport).
// One JSON line per distinct blob in $GPS_IR_RAW: {tag, via, ir}.
const RAW = process.env.GPS_IR_RAW;
const rawSeen = new Set();
function raw(via, bytes) {
  if (!RAW || !(bytes instanceof Uint8Array)) return;
  const h = hex(bytes);
  if (rawSeen.has(h)) return;
  rawSeen.add(h);
  fs.appendFileSync(RAW, JSON.stringify({ tag: TAG, via, ir: h }) + '\n');
}
function patchIR(api) {
  if (!api || api.__gpsIrRaw || typeof api.canonical !== 'function') return;
  api.__gpsIrRaw = true;
  const canonical = api.canonical, canonicalBytes = api.canonicalBytes;
  api.canonical = function () { const r = canonical.apply(this, arguments); try { raw('canonical', r.nativeBytes); } catch (_) {} return r; };
  if (canonicalBytes) api.canonicalBytes = function () { const r = canonicalBytes.apply(this, arguments); try { raw('canonical', r.nativeBytes); } catch (_) {} return r; };
}
function patchShader(api) {
  if (!api || api.__gpsIrRaw || typeof api.compileNativeIR !== 'function') return;
  api.__gpsIrRaw = true;
  const native = api.compileNativeIR;
  api.compileNativeIR = function (shader) { try { raw('native', shader && shader.nativeBytes); } catch (_) {} return native.apply(this, arguments); };
}

const load = Module._load;
Module._load = function (request, parent, isMain) {
  const m = load.apply(this, arguments);
  if (/gpu-stream-webgl(\.js)?$/.test(request)) patch(m);
  if (/d3d-shader-ir(\.js)?$/.test(request)) patchIR(m);
  if (/d3d9-shader(\.js)?$/.test(request)) patchShader(m);
  return m;
};
