// app.lavalamp@full -- a lava lamp you can poke.
//
// Seven wax blobs float in a lamp. Grab one by its ring and drag it: the
// others get out of its way, and when you let go everything stays where it
// was pushed. The Theme button cycles the colours (on e-ink: the halftone).
// Wallpaper preview shows the lamp the way a home screen would use it: the
// lamp as an embedded child with no chrome, and app tiles riding above it.
//
// What it exercises:
//   env.layers.gl + layerGL   the metaballs are one GLSL fragment shader.
//                             Blob centres/radii are 8 vec4 uniforms
//                             (x, y, r, drift epoch); the loop is unrolled in
//                             the generated source, so there is no dynamic
//                             indexing. uniformTime + repeat(true) let the GL
//                             worker drift the blobs every vsync with no JS;
//                             a drag rewrites the uniforms from onInput (one
//                             commit per move, still no JS render).
//   time slot readback        the engine writes shader seconds into the
//                             shared uniform ring; a grab reads it, so the
//                             blob is picked up where it is drawn, not where
//                             it rests, and released without a jump.
//   layout() / env.ui         header, lamp (ui.image on the GL texture, or a
//                             CPU ui.canvas), one ui.canvas handle per blob,
//                             toolbar. Handles glide on VSYNC, cut on INK.
//   ui.to                     handles follow the finger (and get pushed)
//                             during a drag, from onInput.
//   retained child + parent   Wallpaper preview: this same widget rendered as
//                             ui.widget(spec, {params:{wall:1}, retained,
//                             parent:'wall'}), hung under a clipped group,
//                             with tile cards configured under the same group.
//   cadence                   INK: no drift, no motion while the finger is
//                             down; one frame on release. 1-bit halftone
//                             shader (dots / lines / hatch / solid).
//   no appGl (Kindle)         the same field is rasterised on the CPU into a
//                             canvas texture (dithered luma on e-ink, a
//                             scaled RGB grid on LCD), once per release.

var KEY = 'll';
var MAXB = 8;                      // blob uniforms in the shader (constant)
var DRIFT_AX = 0.035, DRIFT_AY = 0.09;   // drift amplitude, fraction of stage
var K1 = [0.21, 0.29, 0.17, 0.33, 0.25, 0.19, 0.27, 0.23];   // rad/s, x
var K2 = [0.13, 0.18, 0.11, 0.16, 0.21, 0.14, 0.12, 0.19];   // rad/s, y
// x, y as a fraction of the stage; r as a fraction of its short side
var SEED = [[0.30, 0.16, 0.125], [0.70, 0.27, 0.095], [0.46, 0.44, 0.15],
            [0.24, 0.63, 0.105], [0.74, 0.62, 0.115], [0.52, 0.82, 0.14],
            [0.28, 0.89, 0.085]];
var THEMES = [
  { name: 'Lava',  ink: 'Dots',  bg0: [0.10, 0.02, 0.10], bg1: [0.45, 0.05, 0.12],
    hot: [1.00, 0.35, 0.05], core: [1.00, 0.86, 0.28] },
  { name: 'Ocean', ink: 'Lines', bg0: [0.01, 0.04, 0.12], bg1: [0.02, 0.22, 0.36],
    hot: [0.10, 0.72, 0.95], core: [0.86, 1.00, 1.00] },
  { name: 'Lime',  ink: 'Hatch', bg0: [0.03, 0.08, 0.03], bg1: [0.10, 0.24, 0.06],
    hot: [0.55, 0.95, 0.15], core: [0.96, 1.00, 0.62] },
  { name: 'Ultraviolet', ink: 'Solid', bg0: [0.05, 0.00, 0.12], bg1: [0.22, 0.03, 0.36],
    hot: [0.95, 0.25, 0.75], core: [1.00, 0.82, 1.00] }
];
var TILES = ['Phone', 'Messages', 'Notes', 'Music', 'Camera', 'Maps'];
var GLIDE = { duration: 240, ease: 'ease', enterScale: 1, exitScale: 1 };

var _gl = null;        // GL resources (module scope: they die with the engine)
var _painter = '';     // the instance whose batch is repeating
var _grabs = {};       // instance -> {i, ox, oy, x, y}
var _epochs = {};      // instance -> per-blob drift epoch, shader seconds

// ---------------------------------------------------------------- policy

function who(env) { return String(env.spec || '') + '#' + String(env.instanceId || ''); }
function compact(env) { return isEmbedded(env) || env.h < 360 || env.w < 240; }
function wallMode(env) { return !compact(env) && !!env.state.wall; }
function inkPanel(env) {
  var L = env.layers;
  if (L && typeof L.cadence === 'function') return L.cadence() === 'ink';
  return isEinkSlow(env);
}
// The host really runs app GL: Android's GLES worker, iOS's GL thread.
function glLive(env) {
  var L = env.layers;
  return !!(L && L.gl && L.gl.createProgram && L.gl.createSurface &&
            hostSupports(env, 'appGl') && L.stats && L.stats().gpu);
}
// Drift is a VSYNC thing: on INK the lamp holds still between interactions.
function driftOn(env) { return glLive(env) && !inkPanel(env); }
// The wallpaper child follows the theme its host published (cacheShared, not
// a param: a param would mint a new instance, and new blobs, per theme).
function themeIdx(env) {
  var t = env.state.theme | 0;
  if (env.params && env.params.wall) {
    var shared = env.cacheShared('lavalamp.theme');
    if (shared != null) t = shared | 0;
  }
  return (t % THEMES.length + THEMES.length) % THEMES.length;
}

// ---------------------------------------------------------------- geometry

function geom(env) {
  var W = env.w, H = env.h;
  if (compact(env)) return { W: W, H: H, compact: true, sx: 0, sy: 0, sw: W, sh: H, barY: H, barH: 0, bh: 0, hs: 0 };
  var hdr = uiHeaderHeight(env);
  var bh = uiTouchSize(env, 60, { min: 52, max: 96 });
  var barH = bh + GAP * 2 + uiFooterBottomPad(env);
  return { W: W, H: H, compact: false, sx: 0, sy: hdr, sw: W, sh: Math.max(40, H - hdr - barH),
           barY: H - barH, barH: barH, bh: bh, hs: uiTouchSize(env, 56, { min: 48, max: 92 }) };
}

function blobs(env) {
  var s = env.state;
  if (!s.blobs || s.blobs.length !== SEED.length)
    s.blobs = SEED.map(function(b) { return { x: b[0], y: b[1], r: b[2] }; });
  return s.blobs;
}

function epochs(env) {
  var k = who(env);
  if (!_epochs[k]) { _epochs[k] = []; for (var i = 0; i < MAXB; i++) _epochs[k].push(0); }
  return _epochs[k];
}

// Blob radii scale with the stage area (a tall phone gets bigger wax, not the
// same blobs lost in a taller lamp), never past 1.25x its short side.
function radiusUnit(g) { return Math.min(Math.min(g.sw, g.sh) * 1.25, Math.sqrt(g.sw * g.sh)); }

// Rest positions in stage pixels.
function restPx(env, g) {
  var m = radiusUnit(g);
  return blobs(env).map(function(b) { return { x: b.x * g.sw, y: b.y * g.sh, r: b.r * m }; });
}

function clampIn(p, g) {
  var mx = p.r * 0.4;
  p.x = clamp(p.x, mx, g.sw - mx);
  p.y = clamp(p.y, mx, g.sh - mx);
  return p;
}

// Where the blobs are right now (stage px), drift aside: the grabbed one under
// the finger and every other one pushed out of its reach.
function livePx(env, g) {
  var P = restPx(env, g), gr = _grabs[who(env)];
  if (!gr || !P[gr.i]) return P;
  var G = P[gr.i];
  G.x = gr.x; G.y = gr.y;
  for (var j = 0; j < P.length; j++) {
    if (j === gr.i) continue;
    var p = P[j], dx = p.x - G.x, dy = p.y - G.y, d = Math.sqrt(dx * dx + dy * dy);
    var reach = (p.r + G.r) * 1.05;
    if (d >= reach) continue;
    if (d < 1) { var a = j * 2.4; dx = Math.cos(a); dy = Math.sin(a); d = 1; }
    var k = (reach - d) / d;
    p.x += dx * k; p.y += dy * k;
    clampIn(p, g);
  }
  return P;
}

// The shader's drift, mirrored: blob i at shader time t.
function drift(i, g, s) {
  return { x: g.sw * DRIFT_AX * Math.sin(K1[i] * s), y: g.sh * DRIFT_AY * Math.sin(K2[i] * s) };
}

// Shader seconds, read from the engine's time slot in the shared uniform ring
// (the GL worker writes it every repeated frame). 0 where it can't be read.
function glTime(env) {
  try {
    var b = env.layers.gl.buffer();
    var t = +b.uniforms[b.timeSlot];
    return isFinite(t) ? t : 0;
  } catch (e) { return 0; }
}

// ---------------------------------------------------------------- GL

function hex(c) {
  function h2(v) { var n = Math.round(clamp(v, 0, 1) * 255); return (n < 16 ? '0' : '') + n.toString(16); }
  return '#' + h2(c[0]) + h2(c[1]) + h2(c[2]);
}
function lit(v) { return v.toFixed(4); }

function fragmentSource(ink) {
  var s = 'precision highp float;\n' +
    'uniform vec2 u_stage; uniform float u_time; uniform float u_pat;\n' +
    'uniform vec4 u_bg0; uniform vec4 u_bg1; uniform vec4 u_hot; uniform vec4 u_core;\n';
  for (var i = 0; i < MAXB; i++) s += 'uniform vec4 u_b' + i + ';\n';
  s += 'varying vec2 v_uv;\n' +
    // b = (x, y, r, epoch); epoch < 0 = held by a finger, no drift
    'float ball(vec4 b, vec2 p, float k1, float k2){\n' +
    ' if(b.z<=0.0) return 0.0;\n' +
    ' float s=b.w<0.0?0.0:u_time-b.w;\n' +
    ' vec2 c=b.xy+vec2(u_stage.x*' + lit(DRIFT_AX) + '*sin(k1*s),u_stage.y*' + lit(DRIFT_AY) + '*sin(k2*s));\n' +
    ' vec2 d=p-c;\n' +
    ' float q=min(b.z*b.z/(dot(d,d)+1.0),64.0);\n' +
    ' return q*q;\n' +
    '}\n' +
    'void main(){\n' +
    ' vec2 p=vec2(v_uv.x,1.0-v_uv.y)*u_stage;\n' +
    ' float f=0.0;\n';
  for (var j = 0; j < MAXB; j++) s += ' f+=ball(u_b' + j + ',p,' + lit(K1[j]) + ',' + lit(K2[j]) + ');\n';
  if (ink) {
    // 1-bit: an 8px screen picked by u_pat, thresholded by depth into the
    // blob; a solid rim; a sparse dot halo where blobs are about to merge.
    s += ' vec2 q=mod(floor(gl_FragCoord.xy),8.0);\n' +
      ' float dots=0.5+0.25*cos((q.x+q.y)*0.7853982)+0.25*cos((q.x-q.y)*0.7853982);\n' +
      ' float lines=fract((q.x+q.y+0.5)/8.0);\n' +
      ' float hatch=min(lines,fract((q.x-q.y+8.5)/8.0));\n' +
      ' float th=u_pat<0.5?dots:(u_pat<1.5?lines:(u_pat<2.5?hatch:0.0));\n' +
      ' float inside=step(1.0,f);\n' +
      ' float level=0.18+0.8*smoothstep(1.0,6.0,f);\n' +
      ' float pen=inside*max(step(th,level),1.0-step(1.25,f));\n' +
      ' if(u_pat>2.5) pen=inside*(1.0-step(1.5,f)*(1.0-step(2.2,f)));\n' +
      ' float halo=(1.0-inside)*step(0.45,f)*step(dots,0.07);\n' +
      ' pen=max(pen,halo);\n' +
      ' gl_FragColor=vec4(vec3(1.0-pen),1.0);\n';
  } else {
    s += ' float e=smoothstep(0.92,1.08,f);\n' +
      ' float glow=smoothstep(0.25,1.0,f)*(1.0-e);\n' +
      ' vec3 bg=mix(u_bg0.rgb,u_bg1.rgb,p.y/u_stage.y)*(0.75+0.35*(1.0-abs(v_uv.x-0.5)*1.2));\n' +
      ' vec3 core=mix(u_hot.rgb,u_core.rgb,smoothstep(1.5,8.0,f));\n' +
      ' vec3 c=mix(bg+u_hot.rgb*glow*0.35,core,e);\n' +
      ' gl_FragColor=vec4(c,1.0);\n';
  }
  return s + '}\n';
}

// Program per panel kind, surface per size. Neither is ever freed (the engine
// has no call for it), so there are at most two programs and a couple of
// surfaces: the lamp's stage and, in wallpaper preview, the same size again.
function glRes(env, g) {
  if (!glLive(env)) return null;
  var gl = env.layers.gl, ink = inkPanel(env) ? 1 : 0;
  if (!_gl) _gl = { programs: {}, surfaces: {}, vertices: 0 };
  if (!_gl.vertices) _gl.vertices = gl.createBuffer(new Float32Array([-1, -1, -1, 1, 1, -1, 1, 1]));
  var P = _gl.programs[ink];
  if (!P) {
    var vs = 'attribute vec2 a_position;\n' +
             'varying vec2 v_uv;\n' +
             'void main(){ v_uv=a_position*.5+.5; gl_Position=vec4(a_position,0.,1.); }\n';
    var prog = gl.createProgram(vs, fragmentSource(ink));
    if (!prog) return null;
    P = { program: prog, u: {}, b: [] };
    ['stage', 'time', 'pat', 'bg0', 'bg1', 'hot', 'core'].forEach(function(n) { P.u[n] = gl.uniform(prog, 'u_' + n); });
    for (var i = 0; i < MAXB; i++) P.b.push(gl.uniform(prog, 'u_b' + i));
    _gl.programs[ink] = P;
  }
  // E-ink gets a pixel-exact surface (the halftone must not be resampled);
  // colour is smooth, so half-ish resolution is plenty.
  var k = ink ? 1 : Math.min(1, 540 / Math.max(1, g.sw));
  var sw = Math.max(8, Math.round(g.sw * k)), sh = Math.max(8, Math.round(g.sh * k));
  var key = sw + 'x' + sh, S = _gl.surfaces[key];
  if (!S) {
    var made = gl.createSurface(sw, sh);
    if (!made) return null;
    S = _gl.surfaces[key] = { surface: made.surface, texture: made.texture, w: sw, h: sh };
  }
  if (!_gl.vertices) return null;
  return { P: P, S: S, vertices: _gl.vertices, ink: ink };
}

function paintGL(env, g) {
  var R = glRes(env, g), batch = layerGL(env);
  if (!R || !batch) return false;
  var P = livePx(env, g), E = epochs(env), gr = _grabs[who(env)];
  var ti = themeIdx(env), th = THEMES[ti], anim = !R.ink;
  batch.target(R.S.surface)
    .clear(th.bg0[0], th.bg0[1], th.bg0[2], 1)
    .use(R.P.program)
    .bind(R.vertices, 2, 0)
    .uniform(R.P.u.stage, [g.sw, g.sh])
    .uniform(R.P.u.pat, [ti])
    .uniform(R.P.u.bg0, th.bg0.concat([1]))
    .uniform(R.P.u.bg1, th.bg1.concat([1]))
    .uniform(R.P.u.hot, th.hot.concat([1]))
    .uniform(R.P.u.core, th.core.concat([1]));
  if (anim) batch.uniformTime(R.P.u.time);
  else batch.uniform(R.P.u.time, [0]);
  for (var i = 0; i < MAXB; i++) {
    var b = P[i];
    var ep = gr && gr.i === i ? -1 : anim ? (E[i] || 0) : 0;
    batch.uniform(R.P.b[i], b ? [b.x, b.y, b.r, ep] : [0, 0, 0, 0]);
  }
  batch.draw(batch.modes.TRIANGLE_STRIP, 0, 4);
  // VSYNC: the worker re-runs this batch every frame with a fresh u_time.
  // INK: one picture per interaction, nothing repeating.
  if (batch.repeat) batch.repeat(anim);
  batch.commit();
  _painter = who(env);
  return true;
}

// ---------------------------------------------------------------- CPU lamp

var _TH = null;   // 8x8 screen thresholds per ink pattern (same as the shader)
function screens() {
  if (_TH) return _TH;
  _TH = [[], [], [], []];
  function fr(v) { return v - Math.floor(v); }
  for (var y = 0; y < 8; y++) for (var x = 0; x < 8; x++) {
    var dots = 0.5 + 0.25 * Math.cos((x + y) * 0.7853982) + 0.25 * Math.cos((x - y) * 0.7853982);
    var lines = fr((x + y + 0.5) / 8);
    _TH[0].push(dots); _TH[1].push(lines);
    _TH[2].push(Math.min(lines, fr((x - y + 8.5) / 8))); _TH[3].push(0);
  }
  _TH.dots = _TH[0];
  return _TH;
}

function smooth(a, b, x) { var t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }

function fieldAt(px, py, P) {
  var f = 0;
  for (var i = 0; i < P.length; i++) {
    var dx = px - P[i].x, dy = py - P[i].y;
    var q = Math.min(P[i].r * P[i].r / (dx * dx + dy * dy + 1), 64);
    f += q * q;
  }
  return f;
}

// The shader's picture, rasterised in JS for hosts without app GL. Drawn into
// a canvas texture, so it costs once per release, not per frame.
function paintCPU(c, w, h, P, ti, ink) {
  w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
  var th = THEMES[ti];
  if (typeof c.drawImage !== 'function') {
    c.setColor(ink ? '#FFFFFF' : hex(th.bg1)); c.fillRect(0, 0, w, h);
    c.setColor(ink ? '#000000' : hex(th.hot));
    for (var n = 0; n < P.length; n++) c.fillCircle(Math.round(P[n].x), Math.round(P[n].y), Math.round(P[n].r));
    return;
  }
  if (ink) {
    // 1-bit at the panel's pixel (2x2 blocks on a 300dpi Kindle), the field
    // sampled every other pixel.
    var ds = w > 900 ? 2 : 1, iw = Math.ceil(w / ds), ih = Math.ceil(h / ds);
    var fw = (iw >> 1) + 1, fh = (ih >> 1) + 1, F = new Float32Array(fw * fh);
    for (var gy = 0; gy < fh; gy++) for (var gx = 0; gx < fw; gx++)
      F[gy * fw + gx] = fieldAt((gx * 2 + 1) * ds, (gy * 2 + 1) * ds, P);
    var T = screens(), TP = T[ti], TD = T.dots, data = new Uint8Array(iw * ih);
    for (var y = 0; y < ih; y++) {
      var row = (y >> 1) * fw, ty = (y & 7) * 8;
      for (var x = 0; x < iw; x++) {
        var f = F[row + (x >> 1)], pen = 0, ti8 = ty + (x & 7);
        if (f >= 1) {
          if (ti === 3) pen = (f >= 1.5 && f < 2.2) ? 0 : 1;
          else pen = (f < 1.25 || TP[ti8] <= 0.18 + 0.8 * smooth(1, 6, f)) ? 1 : 0;
        } else if (f >= 0.45 && TD[ti8] <= 0.07) pen = 1;
        data[y * iw + x] = pen ? 0 : 255;
      }
    }
    c.setImageSmoothing(false);
    c.drawImage({ width: iw, height: ih, data: data, format: 'luma' }, 0, 0, iw * ds, ih * ds);
    c.setImageSmoothing(true);
    return;
  }
  var cell = Math.max(3, Math.round(Math.min(w, h) / 150));
  var cw = Math.ceil(w / cell), ch = Math.ceil(h / cell), rgba = new Uint8Array(cw * ch * 4);
  for (var yy = 0; yy < ch; yy++) {
    var py = (yy + 0.5) * cell, ty2 = py / h;
    for (var xx = 0; xx < cw; xx++) {
      var px = (xx + 0.5) * cell, u = px / w, ff = fieldAt(px, py, P);
      var e = smooth(0.92, 1.08, ff), glow = smooth(0.25, 1, ff) * (1 - e);
      var lamp = 0.75 + 0.35 * (1 - Math.abs(u - 0.5) * 1.2), cm = smooth(1.5, 8, ff), o = (yy * cw + xx) * 4;
      for (var k = 0; k < 3; k++) {
        var bg = (th.bg0[k] + (th.bg1[k] - th.bg0[k]) * ty2) * lamp + th.hot[k] * glow * 0.35;
        var core = th.hot[k] + (th.core[k] - th.hot[k]) * cm;
        rgba[o + k] = Math.round(clamp(bg + (core - bg) * e, 0, 1) * 255);
      }
      rgba[o + 3] = 255;
    }
  }
  c.setImageSmoothing(true);
  c.drawImage({ width: cw, height: ch, data: rgba, format: 'rgba' }, 0, 0, cw * cell, ch * cell);
}

// ---------------------------------------------------------------- tree

function still(o) { o.transition = _UI_CUT; o.enter = { opacity: 1, scale: 1 }; return o; }

function lampNode(env, g, useGL) {
  var ti = themeIdx(env), ink = inkPanel(env), th = THEMES[ti];
  var bg = ink ? '#FFFFFF' : hex(th.bg0);
  var R = useGL ? glRes(env, g) : null;
  if (R) {
    return ui.image(R.S.texture, still({
      key: 'lamp', x: g.sx, y: g.sy, w: g.sw, h: g.sh, z: 1,
      label: ' ', fill: bg, border: bg, hit: 'll_lamp'
    }));
  }
  var P = livePx(env, g);
  var sig = P.map(function(p) { return [Math.round(p.x), Math.round(p.y), Math.round(p.r)].join(','); }).join(';');
  return ui.canvas(still({
    key: 'lamp', x: g.sx, y: g.sy, w: g.sw, h: g.sh, z: 1, hit: 'll_lamp',
    deps: [sig, ti, ink, g.sw, g.sh],
    draw: function(c) { paintCPU(c, g.sw, g.sh, P, ti, ink); }
  }));
}

function handleNode(env, g, i, p) {
  var hs = g.hs;
  return ui.canvas({
    key: 'llh' + i, x: Math.round(g.sx + p.x - hs / 2), y: Math.round(g.sy + p.y - hs / 2),
    w: hs, h: hs, z: 10 + i, hit: 'll_blob:' + i, deps: [hs],
    transition: layersAnimate(env) ? GLIDE : _UI_CUT,
    draw: function(c) {
      // White ring over black ring: reads on dark wax, light liquid and halftone.
      var r = hs / 2, lw = Math.max(3, Math.round(hs / 16));
      c.setLineWidth(lw);
      c.setColor('#FFFFFF'); c.drawCircle(Math.round(r), Math.round(r), Math.round(r - lw));
      c.setColor('#000000'); c.drawCircle(Math.round(r), Math.round(r), Math.round(r - lw * 2));
      c.fillCircle(Math.round(r), Math.round(r), Math.max(3, lw));
      c.setLineWidth(1);
    }
  }).enter({ opacity: 1, scale: 1 }).exit({ duration: 0 });
}

function toolbarNode(env, g) {
  var ti = themeIdx(env), ink = inkPanel(env), wall = !!env.state.wall;
  var label = 'Theme: ' + (ink ? THEMES[ti].ink : THEMES[ti].name);
  var W = g.W, y0 = g.barY, bh = g.bh;
  return ui.canvas({
    key: 'bar', x: 0, y: y0, w: W, h: g.barH, z: 30, origin: 'widget', zones: true,
    deps: [label, wall, W, g.barH, bh], transition: _UI_CUT,
    draw: function(c) {
      c.setColor('#FFFFFF'); c.fillRect(0, y0, W, g.barH);
      c.setColor('#000000'); c.fillRect(0, y0, W, RULE);
      var side = uiFooterHorizontalInset(env), bw = Math.floor((W - side * 2 - GAP) / 2), by = y0 + GAP;
      c.setFont(FONT.body);
      drawButton(c, env, label, side, by, bw, bh, 'll_theme');
      c.setColor('#000000');
      drawButton(c, env, 'Wallpaper', side + bw + GAP, by, bw, bh, 'll_wall', { filled: wall });
      c.setColor('#000000');
    }
  }).enter({ opacity: 1, scale: 1 });
}

// Wallpaper preview: a clipped group at the stage, this widget hung under it
// as a retained embedded child (the lamp with no chrome), and tile cards
// configured under the same group, above the lamp.
function wallNodes(env, g) {
  var WALL = 'root/' + KEY + '/wall', ink = inkPanel(env), anim = layersAnimate(env);
  var nodes = [
    ui.group({ key: 'wall', x: g.sx, y: g.sy, w: g.sw, h: g.sh, z: 0,
               clip: { x: 0, y: 0, w: g.sw, h: g.sh }, transition: _UI_CUT }, [])
      .enter({ opacity: 1, scale: 1 }),
    ui.widget(env.spec, { x: g.sx, y: g.sy, w: g.sw, h: g.sh, params: { wall: 1 },
                          retained: true, parent: 'wall' })
  ];
  var side = Math.max(PAD, uiFooterHorizontalInset(env)), gap = PAD, cols = 3;
  var tw = Math.floor((g.sw - side * 2 - gap * (cols - 1)) / cols);
  var th = Math.min(Math.round(tw * 0.92), Math.floor((g.sh - PAD * 4) / 3));
  var rows = Math.ceil(TILES.length / cols);
  var top = g.sh - PAD - rows * th - (rows - 1) * gap;
  var capH = FONT.body + PAD;
  nodes.push(ui.text('Live wallpaper - drag behind the tiles', {
    key: 'cap', parent: WALL, x: side, y: PAD, w: g.sw - side * 2, h: capH, z: 60,
    radius: Math.round(capH / 2), fill: '#FFFFFF', border: '#000000', color: '#000000',
    fontSize: FONT.small, opacity: ink ? 1 : 0.94,
    transition: anim ? GLIDE : _UI_CUT, enter: anim ? { y: -capH, opacity: 0 } : { opacity: 1, scale: 1 }
  }).exit({ duration: 0 }));
  for (var k = 0; k < TILES.length; k++) {
    var col = k % cols, row = Math.floor(k / cols);
    nodes.push(ui.canvas({
      key: 'tile' + k, parent: WALL, x: side + col * (tw + gap), y: top + row * (th + gap),
      w: tw, h: th, z: 50 + k, deps: [TILES[k], tw, th], opacity: ink ? 1 : 0.92,
      transition: anim ? GLIDE : _UI_CUT,
      draw: (function(name) {
        return function(c) { drawTile(c, name, tw, th); };
      })(TILES[k])
    }).enter(anim ? { y: 40 + k * 12, opacity: 0, scale: 0.96, duration: 320 + k * 40, ease: 'spring' }
                  : { opacity: 1, scale: 1 }).exit({ duration: 0 }));
  }
  return nodes;
}

function drawTile(c, name, w, h) {
  var r = Math.round(Math.min(w, h) * 0.16);
  c.setColor('#000000'); c.fillRoundRect(0, 0, w, h, r);
  c.setColor('#FFFFFF'); c.fillRoundRect(RULE, RULE, w - RULE * 2, h - RULE * 2, Math.max(1, r - RULE));
  var d = Math.round(Math.min(w, h * 0.62) * 0.62), cx = Math.round(w / 2), cy = Math.round(h * 0.40);
  c.setColor('#000000'); c.fillCircle(cx, cy, Math.round(d / 2));
  c.setColor('#FFFFFF'); c.setFont(Math.max(14, Math.round(d * 0.5)));
  var m = c.measureText(name.charAt(0));
  c.fillText(name.charAt(0), Math.round(cx - m.width / 2), Math.round(cy - m.height / 2));
  c.setColor('#000000'); c.setFont(FONT.small);
  var lbl = truncateText(c, name, w - GAP * 2), lm = c.measureText(lbl);
  c.fillText(lbl, Math.round((w - lm.width) / 2), Math.round(h - FONT.small - GAP * 1.5));
}

function tree(env, treeMode) {
  var g = geom(env), kids = [];
  if (!g.compact) kids.push(ui.header(env, 'Lava Lamp'));
  if (wallMode(env)) {
    if (env.cacheShared('lavalamp.theme') !== themeIdx(env)) env.cacheShared('lavalamp.theme', themeIdx(env));
    kids = kids.concat(wallNodes(env, g));
  }
  else {
    kids.push(lampNode(env, g, treeMode && glLive(env)));
    if (!g.compact) {
      var P = livePx(env, g);
      for (var i = 0; i < P.length; i++) kids.push(handleNode(env, g, i, P[i]));
    }
  }
  if (!g.compact) kids.push(toolbarNode(env, g));
  return ui.zstack({ key: KEY }, kids);
}

// ---------------------------------------------------------------- input

function grabAt(env, g, x, y) {
  if (x < 0 || y < 0 || x > g.sw || y > g.sh) return null;   // started on the chrome
  var P = restPx(env, g), anim = driftOn(env), t = anim ? glTime(env) : 0, E = epochs(env);
  var best = -1, bd = Infinity, at = null;
  for (var i = 0; i < P.length; i++) {
    var q = { x: P[i].x, y: P[i].y };
    if (anim) { var d0 = drift(i, g, t - (E[i] || 0)); q.x += d0.x; q.y += d0.y; }
    var d = Math.sqrt((q.x - x) * (q.x - x) + (q.y - y) * (q.y - y));
    var lim = Math.max(P[i].r * 1.15, g.hs * 0.6);
    // the ring sits at the rest spot; drifting wax may be away from it
    var dr = Math.sqrt((P[i].x - x) * (P[i].x - x) + (P[i].y - y) * (P[i].y - y));
    var dd = Math.min(d, g.hs ? dr : d);
    if (dd < lim && dd < bd) { bd = dd; best = i; at = q; }
  }
  if (best < 0) return null;
  return { i: best, ox: at.x - x, oy: at.y - y, x: at.x, y: at.y, r: P[best].r };
}

function moveGrab(env, g, gr, x, y) {
  var p = clampIn({ x: x + gr.ox, y: y + gr.oy, r: gr.r }, g);
  gr.x = p.x; gr.y = p.y;
}

// Handles follow the finger and the push, from input (no JS frame).
function steerHandles(env, g, P, gi) {
  if (g.compact || !env.layers) return;
  for (var j = 0; j < P.length; j++)
    ui.to(env, 'llh' + j, { cx: g.sx + P[j].x, cy: g.sy + P[j].y,
                            duration: j === gi ? 0 : 110, ease: 'ease' });
}

function release(env, g) {
  var k = who(env), gr = _grabs[k];
  if (!gr) return false;
  var P = livePx(env, g), B = blobs(env), m = radiusUnit(g);
  for (var j = 0; j < B.length && j < P.length; j++) {
    B[j].x = P[j].x / g.sw; B[j].y = P[j].y / g.sh; B[j].r = P[j].r / m;
  }
  env.state.blobs = B;
  epochs(env)[gr.i] = driftOn(env) ? glTime(env) : 0;   // drift resumes from here
  delete _grabs[k];
  return true;
}

module.exports = {
  init: function(env) {
    initState(env, { theme: 0, wall: false });
    blobs(env);
    delete _epochs[who(env)];     // the shader clock restarts with the batch
    delete _grabs[who(env)];
  },

  onInput: function(events, env) {
    var g = geom(env), k = who(env), repaint = false, handled = false;
    var ink = inkPanel(env), live = glLive(env) && uiTreeMode(env);
    for (var e = 0; e < events.length; e++) {
      var ev = events[e] || {}, kind = ev.kind, hit = ev.hit || '';
      // A child's events all arrive labelled 'tap' (engine/widgets.c builds
      // them with a fixed kind), so the wallpaper child reads the drag itself.
      if (kind === 'tap' && ev.drag && (ev.drag.active || ev.drag.ended) && compact(env))
        kind = ev.drag.ended ? 'dragend' : 'drag';
      if (kind === 'key') {
        var key = ev.key;
        if (!g.compact && (key === 't' || key === 'T' || key === 'Enter')) {
          env.state.theme = (themeIdx(env) + 1) % THEMES.length; handled = repaint = true;
        } else if (!g.compact && (key === 'w' || key === 'W')) {
          env.state.wall = !env.state.wall; handled = repaint = true;
        }
        continue;
      }
      if (kind === 'tap' || kind === 'hold') {
        if (hit === 'll_theme') { env.state.theme = (themeIdx(env) + 1) % THEMES.length; handled = repaint = true; }
        else if (hit === 'll_wall') { env.state.wall = !env.state.wall; handled = repaint = true; }
        else if (hit.indexOf('ll_blob:') === 0) {
          // A tap swells the blob; past the largest size it shrinks back.
          var b = blobs(env)[+hit.slice(8)];
          if (b) { b.r = b.r * 1.2 > 0.22 ? 0.08 : b.r * 1.2; handled = repaint = true; }
        }
        continue;
      }
      if (wallMode(env)) continue;     // the lamp child takes the drags
      var drag = ev.drag;
      if ((kind === 'drag' || kind === 'dragend') && drag) {
        var gr = _grabs[k];
        if (!gr) {
          gr = grabAt(env, g, (drag.startX || 0) - g.sx, (drag.startY || 0) - g.sy);
          if (!gr) continue;
          _grabs[k] = gr;
        }
        handled = true;
        moveGrab(env, g, gr, (drag.x || 0) - g.sx, (drag.y || 0) - g.sy);
        if (kind === 'dragend' || drag.ended) {
          release(env, g); repaint = true;
        } else if (!ink) {
          // VSYNC: the shader and the rings track the finger with no render.
          steerHandles(env, g, livePx(env, g), gr.i);
          if (live) paintGL(env, g);
        }
        continue;
      }
      if ((kind === 'swipe' || kind === 'cancel') && _grabs[k]) {
        // A quick flick ends as a swipe, not a dragend: drop where it was.
        var t = ev.touch;
        if (kind === 'swipe' && t && t.x != null) moveGrab(env, g, _grabs[k], t.x - g.sx, t.y - g.sy);
        release(env, g); handled = repaint = true;
      }
    }
    return handled ? claimed(repaint) : repaint;
  },

  layout: function(env) { return uiTreeMode(env) ? tree(env, true) : null; },

  render: function(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) { uiPaintTree(ctx, env, tree(env, false)); return; }
    if (wallMode(env) || !glLive(env)) return;
    var g = geom(env), R = glRes(env, g);
    if (!R) return;
    // A remembered texture can name nothing after the engine was rebuilt;
    // binding is what tells. Drop the set and make it again next frame.
    var lk = ui.layerKey(env, 'lamp');
    if (lk && !env.layers.useTexture(lk, R.S.texture)) { _gl = null; env.timeout(1); return; }
    paintGL(env, g);
  },

  destroy: function(env) {
    var k = who(env);
    delete _grabs[k];
    if (_painter === k && env.layers && env.layers.gl && env.layers.gl.repeat) {
      env.layers.gl.repeat(false);
      _painter = '';
    }
    uiDropScope(env);
  }
};
