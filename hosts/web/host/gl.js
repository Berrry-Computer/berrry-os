// App shader layers (env.layers.gl) on WebGL2: a port of
// engine/layers/gles/layer_app_gl.c, the executor every GL host runs
// (Android's compositor worker, the iOS GL thread, the Mac on ANGLE).
// layers.js keeps the resource tables and the command ring; this file owns
// what the stream means. App shaders are GLSL ES (1.00 or 3.00) and run
// as-is: WebGL2 is OpenGL ES 3.0.
//
// One WebGL2 context on an offscreen canvas. Each GL surface is a texture +
// framebuffer; after a batch, every surface it drew is read back
// (readPixels, rows flipped: GL rows run bottom-up, as berrry_gl_read in
// hosts/ios/LayerGL.m) into the surface's engine texture, which the software
// compositor (layers.js) draws like any other card. The readback is the
// web host's stand-in for the shared IOSurface / sampled texture.
//
// AppGL.create() returns null when no WebGL2 context comes up; the host
// then reports appGl: false and the apps draw their software fallback.

import { GL_OP, GL_MODE, GL_COMMAND_CAP, GL_REPEAT_CAP, GL_UNIFORM_FLOAT_CAP, GL_TIME_SLOT } from './layers.js';

export class AppGL {
  static create(log) {
    let canvas = null;
    try {
      if (typeof OffscreenCanvas === 'function') canvas = new OffscreenCanvas(1, 1);
      else if (typeof document !== 'undefined') canvas = document.createElement('canvas');
    } catch { canvas = null; }
    if (!canvas) return null;
    let gl = null;
    try {
      gl = canvas.getContext('webgl2', { alpha: true, antialias: false, depth: false, stencil: false,
                                         premultipliedAlpha: false, preserveDrawingBuffer: false });
    } catch { gl = null; }
    if (!gl) return null;
    return new AppGL(canvas, gl, log);
  }

  constructor(canvas, gl, log) {
    this.canvas = canvas;
    this.gl = gl;
    this.log = log || (() => {});
    this.engine = null;                  // the LayerEngine whose names this context holds
    this.linear = new Uint32Array(GL_COMMAND_CAP * 4);
    this.read = null;                    // readPixels scratch (bytes)
    this.lost = false;
    this.stats = { batches: 0, ms: 0, readMs: 0, maxMs: 0 };
    if (canvas.addEventListener) {
      canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.lost = true; this.log('app GL: context lost'); });
    }
  }
  ready() { return !this.lost && !this.gl.isContextLost(); }

  // A JS reload makes a new LayerEngine: the old one's GL names go.
  bindEngine(e) {
    if (this.engine === e) return;
    const old = this.engine, gl = this.gl;
    if (old) {
      for (const p of old.glPrograms) if (p.gpu) gl.deleteProgram(p.gpu);
      for (const b of old.glBuffers) if (b.gpu) gl.deleteBuffer(b.gpu);
      for (const s of old.glSurfaces) { if (s.fbo) gl.deleteFramebuffer(s.fbo); if (s.tex) gl.deleteTexture(s.tex); }
    }
    this.engine = e;
  }

  compile(type, source) {
    const gl = this.gl, sh = gl.createShader(type);
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      this.log('GL shader compile failed: ' + String(gl.getShaderInfoLog(sh) || '').slice(0, 511));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }
  ensureProgram(p) {
    if (!p || p.failed) return false;
    if (p.gpu) return true;
    const gl = this.gl;
    const vs = this.compile(gl.VERTEX_SHADER, p.vertexSource), fs = this.compile(gl.FRAGMENT_SHADER, p.fragmentSource);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      p.failed = true;
      return false;
    }
    const prog = gl.createProgram();
    gl.attachShader(prog, vs); gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs); gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      this.log('app GL program link failed: ' + String(gl.getProgramInfoLog(prog) || '').slice(0, 511));
      gl.deleteProgram(prog); p.failed = true;
      return false;
    }
    p.gpu = prog;
    p.aPosition = gl.getAttribLocation(prog, 'a_position');
    return true;
  }
  ensureBuffer(b) {
    if (!b || !b.values || !b.values.length) return false;
    const gl = this.gl;
    if (!b.gpu) b.gpu = gl.createBuffer();
    if (!b.gpu) return false;
    if (b.gpuDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, b.gpu);
      gl.bufferData(gl.ARRAY_BUFFER, b.values, gl.STATIC_DRAW);
      b.gpuDirty = false;
    }
    return true;
  }
  beginSurface(e, id) {
    if (!(id > 0) || id > e.glSurfaces.length) return null;
    const s = e.glSurfaces[id - 1], t = s.texture;
    if (!t || !t.handle) return null;                 // freed
    const gl = this.gl;
    if (!s.tex) {
      s.tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, s.tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, s.w, s.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    if (!s.fbo) s.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, s.tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      this.log('app GL surface ' + id + ' framebuffer incomplete');
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return null;
    }
    gl.viewport(0, 0, s.w, s.h);
    gl.disable(gl.SCISSOR_TEST);
    return s;
  }
  // The surface's pixels into its engine texture, top row first.
  readBack(e, s) {
    const gl = this.gl, w = s.w, h = s.h, n = w * h * 4;
    if (!this.read || this.read.byteLength < n) this.read = new Uint8Array(n);
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbo);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, this.read);
    const src = new Uint32Array(this.read.buffer, 0, w * h), t = s.texture;
    if (!t.pixels || t.pixels.length !== w * h) t.pixels = new Uint32Array(w * h);
    for (let y = 0; y < h; y++) t.pixels.set(src.subarray((h - 1 - y) * w, (h - y) * w), y * w);
    t.version = (t.version + 1) >>> 0;
  }

  // exec_app_gl_commands
  exec(e, cmds, count, retain) {
    const gl = this.gl, U = e.glUniformValues;
    let surface = 0, program = 0, changed = false;
    const touched = [];
    if (retain) e.glRepeatCount = 0;
    for (let ci = 0; ci < count; ci++) {
      const o = ci * 4;
      if (retain && e.glRepeatCount < GL_REPEAT_CAP) {
        e.glRepeatCmds.set(cmds.subarray(o, o + 4), e.glRepeatCount * 4);
        e.glRepeatCount++;
      }
      const op = cmds[o], sid = cmds[o + 1] | 0;
      if (sid !== surface) {
        const s = this.beginSurface(e, sid);
        if (!s) continue;
        surface = sid; program = 0;
        if (touched.indexOf(s) < 0) touched.push(s);
      }
      if (op === GL_OP.CLEAR) {
        const off = cmds[o + 2];
        if (off + 3 < GL_UNIFORM_FLOAT_CAP) {
          gl.clearColor(U[off], U[off + 1], U[off + 2], U[off + 3]);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
      } else if (op === GL_OP.USE_PROGRAM) {
        const id = cmds[o + 2] | 0;
        if (id > 0 && id <= e.glPrograms.length && this.ensureProgram(e.glPrograms[id - 1])) {
          gl.useProgram(e.glPrograms[id - 1].gpu);
          program = id;
        }
      } else if (op === GL_OP.BIND_BUFFER) {
        const id = cmds[o + 2] | 0, size = cmds[o + 3] & 0xffff, stride = cmds[o + 3] >>> 16;
        if (id > 0 && id <= e.glBuffers.length && program > 0 && size >= 1 && size <= 4 &&
            this.ensureBuffer(e.glBuffers[id - 1])) {
          const loc = e.glPrograms[program - 1].aPosition;
          if (loc >= 0) {
            gl.bindBuffer(gl.ARRAY_BUFFER, e.glBuffers[id - 1].gpu);
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride > 0 ? stride * 4 : 0, 0);
          }
        }
      } else if (op === GL_OP.UNIFORM1 || op === GL_OP.UNIFORM2 || op === GL_OP.UNIFORM4) {
        const id = cmds[o + 2] | 0, off = cmds[o + 3];
        const n = op === GL_OP.UNIFORM1 ? 1 : op === GL_OP.UNIFORM2 ? 2 : 4;
        if (id > 0 && id <= e.glUniforms.length && off + n <= GL_UNIFORM_FLOAT_CAP) {
          const u = e.glUniforms[id - 1], pid = u.program;
          if (pid > 0 && pid <= e.glPrograms.length && this.ensureProgram(e.glPrograms[pid - 1])) {
            const p = e.glPrograms[pid - 1];
            if (!u.resolved) { u.location = gl.getUniformLocation(p.gpu, u.name); u.resolved = true; }
            if (program !== pid) { gl.useProgram(p.gpu); program = pid; }
            if (u.location) {
              if (n === 1) gl.uniform1f(u.location, U[off]);
              else if (n === 2) gl.uniform2f(u.location, U[off], U[off + 1]);
              else gl.uniform4f(u.location, U[off], U[off + 1], U[off + 2], U[off + 3]);
            }
          }
        }
      } else if (op === GL_OP.DRAW && program > 0) {
        const mode = cmds[o + 2] >>> 24, first = cmds[o + 2] & 0xffffff;
        gl.drawArrays(mode === GL_MODE.TRIANGLE_STRIP ? gl.TRIANGLE_STRIP : mode === GL_MODE.LINES ? gl.LINES : gl.TRIANGLES,
                      first, cmds[o + 3]);
      }
      changed = true;
    }
    const t0 = performance.now();
    for (const s of touched) this.readBack(e, s);
    this.stats.readMs += performance.now() - t0;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return changed;
  }

  // layer_app_gl_drain: run the commands committed since the last drain.
  drain(e) {
    if (!this.ready()) { e.glDirty = false; return false; }
    this.bindEngine(e);
    const t0 = performance.now();
    const head = e.glControl[1] >>> 0;
    let pending = (head - e.glCommandTail) >>> 0;
    if (pending > GL_COMMAND_CAP) {
      e.glCommandTail = (head - GL_COMMAND_CAP) >>> 0;
      pending = GL_COMMAND_CAP;
      this.log('app GL command ring overflow; retained newest ' + pending + ' entries');
    }
    let n = 0;
    while (e.glCommandTail !== head && n < GL_COMMAND_CAP) {
      const src = (e.glCommandTail & (GL_COMMAND_CAP - 1)) * 4;
      this.linear.set(e.glCommands.subarray(src, src + 4), n * 4);
      e.glCommandTail = (e.glCommandTail + 1) >>> 0;
      n++;
    }
    const changed = this.exec(e, this.linear, n, n > 0 && e.glRepeatEnabled);
    e.glControl[2] = e.glCommandTail;
    e.glDirty = false;
    this.count(performance.now() - t0);
    return changed;
  }

  // layer_app_gl_replay: the retained batch with engine time in the time slot.
  replay(e, now) {
    if (!e.glRepeatEnabled || e.glRepeatCount <= 0 || !this.ready()) return false;
    this.bindEngine(e);
    const t0 = performance.now();
    if (!e.glTimeOriginMs) e.glTimeOriginMs = now;
    e.glUniformValues[GL_TIME_SLOT] = (now - e.glTimeOriginMs) / 1000;
    e.glUniformValues[GL_TIME_SLOT + 1] = Math.floor(now / 16) & 1;
    const changed = this.exec(e, e.glRepeatCmds, e.glRepeatCount, false);
    this.count(performance.now() - t0);
    return changed;
  }

  count(ms) {
    const s = this.stats;
    s.batches++; s.ms += ms;
    if (ms > s.maxMs) s.maxMs = ms;
  }
}
