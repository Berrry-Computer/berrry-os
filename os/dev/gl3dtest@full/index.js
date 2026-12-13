// app.gl3dtest@full -- the env.layers.gl 3D ops on one screen.
//
// Two interlocking cubes spin in a depth-buffered surface: indexed geometry
// (createIndexBuffer + drawElements), three named attributes from one
// interleaved buffer (gl.attrib + batch.attrib), a column-major view-projection
// (batch.mat4), back-face culling, depth test, a painted texture sampled on
// every face (env.layers.paint + batch.texture), and an additive glow quad
// over the scene (blend('additive'), depth test without writes). The spin is
// in the vertex shader off u_time and the batch repeats, so no JS runs per
// frame. Tap to toggle culling (the inner faces show through the cut corner
// when it is off). No app GL: a line saying so.
//
// Checks on a GL host (see docs/gpu-layer-engine.md "App GL: 3D"):
//   the cubes intersect cleanly (depth), the "3D" texture reads upright on the
//   front faces (v=0 is the painted image's top row), the glow brightens what
//   is under it without hiding it (additive, no depth write).

var M = require('_mat4');

var _gl = null;
var _sig = '';

function glLive(env) {
  var L = env.layers;
  return !!(L && L.gl && L.gl.createIndexBuffer && L.gl.attrib &&
            hostSupports(env, 'appGl') && L.stats && L.stats().gpu);
}

var VS = 'attribute vec3 a_pos;\nattribute vec3 a_normal;\nattribute vec2 a_uv;\n' +
  'uniform mat4 u_viewProj;\nuniform vec4 u_spin;\nuniform float u_time;\n' +
  'varying vec3 v_n;\nvarying vec2 v_uv;\n' +
  'void main(){\n' +
  ' float a=u_time*u_spin.x+u_spin.y; float c=cos(a), s=sin(a);\n' +
  ' mat3 ry=mat3(c,0.,-s, 0.,1.,0., s,0.,c);\n' +
  ' float b=0.5; mat3 rx=mat3(1.,0.,0., 0.,cos(b),sin(b), 0.,-sin(b),cos(b));\n' +
  ' vec3 p=rx*ry*(a_pos*u_spin.z)+vec3(u_spin.w,0.,0.);\n' +
  ' v_n=rx*ry*a_normal; v_uv=a_uv;\n' +
  ' gl_Position=u_viewProj*vec4(p,1.);\n' +
  '}\n';
var FS = 'precision mediump float;\nuniform sampler2D u_tex;\nuniform vec3 u_tint;\n' +
  'varying vec3 v_n;\nvarying vec2 v_uv;\n' +
  'void main(){\n' +
  ' vec4 t=texture2D(u_tex,v_uv);\n' +
  ' float l=0.35+0.65*max(dot(normalize(v_n),normalize(vec3(0.4,0.8,0.6))),0.);\n' +
  ' gl_FragColor=vec4(mix(u_tint,t.rgb,t.a)*l,1.);\n' +
  '}\n';
var VS_GLOW = 'attribute vec2 a_position;\nvarying vec2 v_p;\n' +
  'void main(){ v_p=a_position; gl_Position=vec4(a_position*0.55,0.2,1.); }\n';
var FS_GLOW = 'precision mediump float;\nvarying vec2 v_p;\nuniform float u_time;\n' +
  'void main(){ float d=length(v_p); float g=(1.-smoothstep(0.,1.,d))*(0.55+0.25*sin(u_time*2.));\n' +
  ' gl_FragColor=vec4(1.,0.55,0.15,g); }\n';

// 24 vertices (4 per face, own normals and uvs), 36 indices, CCW outside.
function cube() {
  var F = [ // normal, u axis, v axis (v down the painted image)
    [[0, 0, 1], [1, 0, 0], [0, -1, 0]], [[0, 0, -1], [-1, 0, 0], [0, -1, 0]],
    [[1, 0, 0], [0, 0, -1], [0, -1, 0]], [[-1, 0, 0], [0, 0, 1], [0, -1, 0]],
    [[0, 1, 0], [1, 0, 0], [0, 0, 1]], [[0, -1, 0], [1, 0, 0], [0, 0, -1]]];
  var v = [], idx = [];
  for (var f = 0; f < 6; f++) {
    var n = F[f][0], u = F[f][1], w = F[f][2], base = v.length / 8;
    var corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
    for (var k = 0; k < 4; k++) {
      var cu = corners[k][0], cv = corners[k][1], su = cu * 2 - 1, sv = cv * 2 - 1;
      v.push(n[0] + u[0] * su + w[0] * sv, n[1] + u[1] * su + w[1] * sv, n[2] + u[2] * su + w[2] * sv,
             n[0], n[1], n[2], cu, cv);
    }
    // (0,0) (1,0) (1,1) (0,1) runs u then v; v points down, so this is CW
    // seen from outside: wind it back.
    idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  return { v: new Float32Array(v), i: new Uint16Array(idx) };
}

function resources(env, w, h) {
  if (_gl && _gl.w === w && _gl.h === h) return _gl;
  var gl = env.layers.gl, made = gl.createSurface(w, h, { depth: true });
  if (!made) return null;
  var c = cube(), r = { w: w, h: h, surface: made.surface, texture: made.texture };
  r.vbo = gl.createBuffer(c.v);
  r.ibo = gl.createIndexBuffer(c.i);
  r.count = c.i.length;
  r.prog = gl.createProgram(VS, FS);
  r.glow = gl.createProgram(VS_GLOW, FS_GLOW);
  r.quad = gl.createBuffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
  if (!r.prog || !r.glow || !r.vbo || !r.ibo) return null;
  r.aPos = gl.attrib(r.prog, 'a_pos'); r.aNormal = gl.attrib(r.prog, 'a_normal'); r.aUv = gl.attrib(r.prog, 'a_uv');
  r.uViewProj = gl.uniform(r.prog, 'u_viewProj'); r.uSpin = gl.uniform(r.prog, 'u_spin');
  r.uTime = gl.uniform(r.prog, 'u_time'); r.uTex = gl.uniform(r.prog, 'u_tex'); r.uTint = gl.uniform(r.prog, 'u_tint');
  r.gTime = gl.uniform(r.glow, 'u_time');
  r.tex = env.layers.paint(128, 128, function (c2) {
    c2.setPaper(false);
    c2.setColor('#F4E9D0'); c2.fillRect(0, 0, 128, 128);
    c2.setColor('#1D3557'); c2.fillRect(0, 0, 128, 20);
    c2.setColor('#E63946'); c2.fillRect(0, 108, 128, 20);
    c2.setColor('#1D3557'); c2.setFont(56, 'bold');
    var m = c2.measureText('3D'); c2.fillText('3D', Math.round((128 - m.width) / 2), 36);
  });
  _gl = r; _sig = '';
  return r;
}

function paint(env, r, cull) {
  var batch = layerGL(env);
  if (!batch || !batch.has3d) return;
  var sig = [r.surface, r.tex, cull].join('|');
  if (sig === _sig) return;
  var proj = M.perspective(Math.PI / 4, r.w / r.h, 0.5, 50);
  var view = M.lookAt([0, 1.2, 7.5], [0, 0, 0], [0, 1, 0]);
  var vp = M.multiply(proj, view);
  batch.repeat(true);
  batch.target(r.surface).clear(0.06, 0.07, 0.12, 1)
    .depth(true).cull(cull)
    .use(r.prog)
    .attrib(r.aPos, r.vbo, 3, 8, 0).attrib(r.aNormal, r.vbo, 3, 8, 3).attrib(r.aUv, r.vbo, 2, 8, 6)
    .index(r.ibo)
    .mat4(r.uViewProj, vp)
    .texture(0, r.tex, r.uTex)
    .uniformTime(r.uTime)
    .uniform(r.uTint, [0.9, 0.3, 0.3])
    .uniform(r.uSpin, [0.8, 0, 1.1, -0.8])
    .drawElements(batch.modes.TRIANGLES, 0, r.count)
    .uniform(r.uTint, [0.3, 0.6, 0.9])
    .uniform(r.uSpin, [-0.6, 0.7, 0.9, 0.8])
    .drawElements(batch.modes.TRIANGLES, 0, r.count)
    .depth(true, true).cull(false).blend('additive')
    .use(r.glow).bind(r.quad, 2, 0).uniformTime(r.gTime)
    .draw(batch.modes.TRIANGLE_STRIP, 0, 4)
    .commit();
  _sig = sig;
}

module.exports = {
  init: function (env) { if (env.state.cull == null) env.state.cull = true; },
  onInput: function (events, env) {
    for (var i = 0; i < events.length; i++) {
      if (events[i].hit === 'gl3d') { env.state.cull = !env.state.cull; return true; }
    }
    return false;
  },
  render: function (ctx, env) {
    ctx.clear(THEME.bg);
    var top = drawHeader(ctx, env, 'GL 3D test');
    var w = env.w - PAD * 2, h = Math.min(env.h - top - PAD * 3 - FONT.body, w);
    ctx.setColor(THEME.ink); ctx.setFont(FONT.small);
    if (!glLive(env)) {
      ctx.fillText('No app GL on this host (appGl off): nothing to draw.', PAD, top + PAD);
      return;
    }
    var k = Math.min(1, 768 / Math.max(w, h));
    var r = resources(env, Math.round(w * k), Math.round(h * k));
    if (!r) { ctx.fillText('GL resources failed.', PAD, top + PAD); return; }
    env.layers.card('gl3d', { cx: PAD + w / 2, cy: top + h / 2, w: w, h: h, z: 1, radius: 0,
                              fill: '#10121E', border: '#10121E' });
    if (!env.layers.useTexture('gl3d', r.texture)) { _gl = null; return; }
    env.hitZone(PAD, top, w, h, 'gl3d');
    paint(env, r, !!env.state.cull);
    var st = env.layers.stats();
    ctx.fillText('Tap: cull ' + (env.state.cull ? 'on' : 'off') + ' · fps ' + (st.fps | 0) +
                 ' · ' + (st.cadence || ''), PAD, top + h + PAD);
  }
};
