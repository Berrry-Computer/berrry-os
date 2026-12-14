// app.glrtt@full -- render to texture between env.layers.gl surfaces.
//
// One repeating batch, seven passes, five surfaces:
//   scene   coloured lights circling over a grid           -> S (full size)
//   bright  what is brighter than 0.6, at a quarter size    S -> B1
//   blur    9 taps across, then 9 taps down (ping-pong)    B1 -> B2 -> B1
//   trail   last frame's trail, faded, plus the bright pass P, B1 -> Q
//   keep    the trail for next frame                        Q -> P
//   final   scene + bloom + trail, shown in the card        S, B1, Q -> D
// A pass samples another surface by passing its texture id to
// batch.texture() (docs/gpu-layer-engine.md, "Render to texture"). P and Q
// carry state from frame to frame, which is what a GPU simulation (water,
// lensing) needs. Tap to switch bloom and trails off and on. No app GL: a
// line saying so.
//
// Checks on a GL host: the lights have soft halos (bloom), they leave fading
// streaks behind them (the trail survives between frames), and with the
// effect off the same lights are hard-edged with no streaks.

var _r = null;
var _sig = '';

function glLive(env) {
  var L = env.layers;
  return !!(L && L.gl && L.gl.createIndexBuffer && hostSupports(env, 'appGl') && L.stats && L.stats().gpu);
}

var VS = 'attribute vec2 a_position;\nvarying vec2 v_uv;\n' +
  'void main(){ v_uv=a_position*0.5+0.5; gl_Position=vec4(a_position,0.,1.); }\n';
var P = 'precision mediump float;\nvarying vec2 v_uv;\n';
var FS_SCENE = P + 'uniform float u_time;\nuniform float u_aspect;\n' +
  'void main(){\n' +
  ' vec2 q=v_uv*vec2(u_aspect,1.)*10.; vec2 g=abs(fract(q)-0.5);\n' +
  ' vec3 col=vec3(0.03,0.04,0.08)+vec3(0.05,0.07,0.12)*step(0.46,max(g.x,g.y));\n' +
  ' for(int i=0;i<5;i++){ float f=float(i);\n' +
  '  vec2 c=vec2(0.5)+vec2(0.32*cos(u_time*(0.5+0.13*f)+f*1.2566),0.36*sin(u_time*(0.7+0.11*f)+f*1.2566));\n' +
  '  float d=length((v_uv-c)*vec2(u_aspect,1.));\n' +
  '  vec3 pc=0.55+0.45*cos(6.2831*(vec3(0.,0.33,0.67)+f*0.21));\n' +
  '  col+=pc*smoothstep(0.045,0.035,d)*1.6; }\n' +
  ' gl_FragColor=vec4(col,1.);\n' +
  '}\n';
var FS_BRIGHT = P + 'uniform sampler2D u_src;\n' +
  'void main(){ vec3 c=texture2D(u_src,v_uv).rgb; gl_FragColor=vec4(max(c-0.6,0.)*2.2,1.); }\n';
var FS_BLUR = P + 'uniform sampler2D u_src;\nuniform vec2 u_step;\n' +
  'void main(){ vec3 c=texture2D(u_src,v_uv).rgb*0.2270;\n' +
  ' c+=(texture2D(u_src,v_uv+u_step).rgb+texture2D(u_src,v_uv-u_step).rgb)*0.1946;\n' +
  ' c+=(texture2D(u_src,v_uv+u_step*2.).rgb+texture2D(u_src,v_uv-u_step*2.).rgb)*0.1216;\n' +
  ' c+=(texture2D(u_src,v_uv+u_step*3.).rgb+texture2D(u_src,v_uv-u_step*3.).rgb)*0.0541;\n' +
  ' c+=(texture2D(u_src,v_uv+u_step*4.).rgb+texture2D(u_src,v_uv-u_step*4.).rgb)*0.0162;\n' +
  ' gl_FragColor=vec4(c,1.); }\n';
var FS_TRAIL = P + 'uniform sampler2D u_prev;\nuniform sampler2D u_add;\n' +
  'void main(){ vec3 p=texture2D(u_prev,v_uv).rgb*0.93; vec3 a=texture2D(u_add,v_uv).rgb;\n' +
  ' gl_FragColor=vec4(clamp(max(p,a*0.8),0.,4.),1.); }\n';
var FS_COPY = P + 'uniform sampler2D u_src;\n' +
  'void main(){ gl_FragColor=vec4(texture2D(u_src,v_uv).rgb,1.); }\n';
var FS_FINAL = P + 'uniform sampler2D u_scene;\nuniform sampler2D u_bloom;\nuniform sampler2D u_trail;\nuniform float u_on;\n' +
  'void main(){ vec3 c=texture2D(u_scene,v_uv).rgb;\n' +
  ' c+=(texture2D(u_bloom,v_uv).rgb*1.4+texture2D(u_trail,v_uv).rgb*0.45)*u_on;\n' +
  ' gl_FragColor=vec4(c,1.); }\n';

function resources(env, w, h) {
  if (_r && _r.w === w && _r.h === h) return _r;
  var gl = env.layers.gl, qw = Math.max(16, w >> 2), qh = Math.max(16, h >> 2);
  var r = { w: w, h: h, qw: qw, qh: qh };
  r.S = gl.createSurface(w, h); r.D = gl.createSurface(w, h);
  r.B1 = gl.createSurface(qw, qh); r.B2 = gl.createSurface(qw, qh);
  r.P = gl.createSurface(qw, qh); r.Q = gl.createSurface(qw, qh);
  if (!r.S || !r.D || !r.B1 || !r.B2 || !r.P || !r.Q) return null;
  r.quad = gl.createBuffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]));
  function prog(fs, names) {
    var id = gl.createProgram(VS, fs), u = { id: id };
    if (!id) return null;
    names.forEach(function (n) { u[n] = gl.uniform(id, n); });
    return u;
  }
  r.scene = prog(FS_SCENE, ['u_time', 'u_aspect']);
  r.bright = prog(FS_BRIGHT, ['u_src']);
  r.blur = prog(FS_BLUR, ['u_src', 'u_step']);
  r.trail = prog(FS_TRAIL, ['u_prev', 'u_add']);
  r.copy = prog(FS_COPY, ['u_src']);
  r.fin = prog(FS_FINAL, ['u_scene', 'u_bloom', 'u_trail', 'u_on']);
  if (!r.quad || !r.scene || !r.bright || !r.blur || !r.trail || !r.copy || !r.fin) return null;
  _r = r; _sig = '';
  return r;
}

function paint(env, r, on) {
  var b = layerGL(env);
  if (!b) return;
  var sig = [r.D.surface, on].join('|');
  if (sig === _sig) return;
  var STRIP = b.modes.TRIANGLE_STRIP;
  function pass(target, p) { b.target(target.surface).use(p.id).bind(r.quad, 2, 0); return b; }
  b.repeat(true);
  b.target(r.S.surface).clear(0, 0, 0, 1);
  pass(r.S, r.scene).uniformTime(r.scene.u_time).uniform(r.scene.u_aspect, r.w / r.h).draw(STRIP, 0, 4);
  pass(r.B1, r.bright).texture(0, r.S.texture, r.bright.u_src).draw(STRIP, 0, 4);
  pass(r.B2, r.blur).texture(0, r.B1.texture, r.blur.u_src).uniform(r.blur.u_step, [1.5 / r.qw, 0]).draw(STRIP, 0, 4);
  pass(r.B1, r.blur).texture(0, r.B2.texture, r.blur.u_src).uniform(r.blur.u_step, [0, 1.5 / r.qh]).draw(STRIP, 0, 4);
  pass(r.Q, r.trail).texture(0, r.P.texture, r.trail.u_prev).texture(1, r.B1.texture, r.trail.u_add).draw(STRIP, 0, 4);
  pass(r.P, r.copy).texture(0, r.Q.texture, r.copy.u_src).draw(STRIP, 0, 4);
  pass(r.D, r.fin).texture(0, r.S.texture, r.fin.u_scene).texture(1, r.B1.texture, r.fin.u_bloom)
    .texture(2, r.Q.texture, r.fin.u_trail).uniform(r.fin.u_on, on ? 1 : 0).draw(STRIP, 0, 4);
  b.commit();
  _sig = sig;
}

module.exports = {
  init: function (env) { if (env.state.on == null) env.state.on = true; },
  onInput: function (events, env) {
    for (var i = 0; i < events.length; i++) {
      if (events[i].hit === 'glrtt') { env.state.on = !env.state.on; return true; }
    }
    return false;
  },
  render: function (ctx, env) {
    ctx.clear(THEME.bg);
    var top = drawHeader(ctx, env, 'GL render to texture');
    var w = env.w - PAD * 2, h = Math.min(env.h - top - PAD * 3 - FONT.body, w);
    ctx.setColor(THEME.ink); ctx.setFont(FONT.small);
    if (!glLive(env)) {
      ctx.fillText('No app GL on this host (appGl off): nothing to draw.', PAD, top + PAD);
      return;
    }
    var k = Math.min(1, 768 / Math.max(w, h));
    var r = resources(env, Math.round(w * k), Math.round(h * k));
    if (!r) { ctx.fillText('GL resources failed.', PAD, top + PAD); return; }
    env.layers.card('glrtt', { cx: PAD + w / 2, cy: top + h / 2, w: w, h: h, z: 1, radius: 0,
                               fill: '#080A14', border: '#080A14' });
    if (!env.layers.useTexture('glrtt', r.D.texture)) { _r = null; return; }
    env.hitZone(PAD, top, w, h, 'glrtt');
    paint(env, r, !!env.state.on);
    var st = env.layers.stats();
    ctx.fillText('Tap: bloom + trails ' + (env.state.on ? 'on' : 'off') + ' · fps ' + (st.fps | 0) +
                 ' · ' + (st.cadence || ''), PAD, top + h + PAD);
  }
};
