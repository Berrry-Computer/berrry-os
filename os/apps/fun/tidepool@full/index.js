// app.tidepool@full - Tide Pool, an aquarium toy.
//
// What it shows off: an app GL shader painting the water (caustics, a
// refraction shimmer, up to eight tap ripples) into ONE retained layer, with
// ordinary retained cards (fish, rocks, kelp, a crab, food) riding above it,
// and layer hit routing deciding which of them a tap belongs to: a fish card
// takes its own tap, anything else falls through to the water layer under it.
//
// Three hosts, one tree:
//   VSYNC + appGl (Android LCD, iPad): the shader batch repeats every vsync on
//     the engine's clock (uniformTime), so the water moves with no JS. Fish
//     glide between targets on their card transitions, kelp sways, the crab
//     scuttles; a slow timer only picks new targets.
//   INK + appGl (MP01): the 1-bit ink program (halftone caustics, solid ring
//     lines) is drawn once per tap with a frozen clock; no timer, no repeat.
//     Every move is a cut, so one tap = one frame.
//   No appGl (Kindle, host runner): the water is a CPU canvas (light caustic
//     net, stippled sand, ring ripples); everything else is the same tree.
//
// Feature detection only: hostSupports(env, 'appGl'), env.layers.gl,
// env.layers.stats().gpu, layersAnimate(env), isEinkSlow(env) for the palette.

// ---- scene ---------------------------------------------------------------

var MAX_RIPPLES = 8;
var RIPPLE_LIFE = 5;          // seconds a ripple lives in the shader
var FOOD_LIFE = 2600;         // ms a pellet stays before it fades
var _t0 = Date.now();
var _sim = null;              // module scope: positions are not worth a save
var _res = null;              // GL handles (die with the JS context)
var _paintSig = null;         // what the last committed batch drew
var _foodGen = 1;

function jsSec() { return (Date.now() - _t0) / 1000; }

function rng(seed) {
  var s = seed >>> 0 || 1;
  return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

function geom(env) {
  var W = env.w, H = env.h, top = uiHeaderHeight(env);
  var bodyH = Math.max(1, H - top);
  var L = Math.round(clamp(W * 0.17, 64, 240));     // fish length
  var sandH = Math.round(bodyH * 0.14);
  return { W: W, H: H, top: top, bodyH: bodyH, L: L, sandTop: H - sandH, sandH: sandH,
           ink: isEinkSlow(env) };
}

var FISH_KINDS = [
  { name: 'clown', body: '#F28A2E', fin: '#D0661A', stripe: '#FFFFFF' },
  { name: 'tang',  body: '#2E6FD8', fin: '#173E86', stripe: '#F2D14B' },
  { name: 'sun',   body: '#F2CF3A', fin: '#C9A21E', stripe: null },
  { name: 'koi',   body: '#F5F2EA', fin: '#E0563A', stripe: '#E0563A' },
  { name: 'tetra', body: '#6FC9D8', fin: '#D8455A', stripe: '#D8455A' }
];

function swimBox(g) {
  var L = g.L;
  return { x0: L * 0.65, x1: g.W - L * 0.65,
           y0: g.top + L * 0.55, y1: Math.max(g.top + L * 0.6, g.sandTop - L * 0.45) };
}

function initSim(env) {
  var g = geom(env), R = rng(7), L = g.L, box = swimBox(g);
  var s = { key: [g.W, g.H, g.top].join('x'), g: g, fish: [], rocks: [], kelp: [],
            food: [], ripples: [], sway: 0, swayAt: 0, rnd: rng(1234) };
  var n = g.W * g.bodyH > 900000 ? 5 : 4;
  for (var i = 0; i < n; i++) {
    s.fish.push({
      id: i, kind: i % FISH_KINDS.length,
      x: Math.round(box.x0 + (box.x1 - box.x0) * ((i + 0.5) / n)),
      y: Math.round(box.y0 + (box.y1 - box.y0) * (0.15 + 0.7 * R())),
      dir: i % 2 ? -1 : 1, dur: 0, until: 0, speed: g.W * (0.10 + 0.08 * R()),
      size: 0.8 + 0.35 * R()
    });
  }
  // Rocks sit on the sand line; kelp grows from between them.
  var rocks = [[0.10, 1.25], [0.34, 0.8], [0.72, 1.45], [0.93, 0.9]];
  for (var r = 0; r < rocks.length; r++) {
    var rw = Math.round(L * rocks[r][1]), rh = Math.round(rw * 0.62);
    s.rocks.push({ x: Math.round(g.W * rocks[r][0] - rw / 2),
                   y: g.sandTop - Math.round(rh * 0.55), w: rw, h: rh, seed: 31 + r * 17 });
  }
  var kelp = [[0.21, 0.46], [0.29, 0.32], [0.58, 0.40], [0.83, 0.52]];
  for (var k = 0; k < kelp.length; k++) {
    var kh = Math.round(g.bodyH * kelp[k][1]), kw = Math.round(L * 0.75);
    s.kelp.push({ x: Math.round(g.W * kelp[k][0] - kw / 2), y: g.sandTop + Math.round(g.sandH * 0.3) - kh,
                  w: kw, h: kh, seed: 5 + k * 11, phase: k % 2 ? 1 : -1 });
  }
  var cw = Math.round(L * 1.05), ch = Math.round(L * 0.62);
  s.crab = { x: Math.round(g.W * 0.48), y: g.H - Math.round(g.sandH * 0.5) - Math.round(ch / 2),
             w: cw, h: ch, dir: 1, dur: 0, until: 0, snap: false };
  return s;
}

function sim(env) {
  var g = geom(env), key = [g.W, g.H, g.top].join('x');
  if (!_sim || _sim.key !== key || _sim.g.ink !== g.ink) _sim = initSim(env);
  _sim.g = g;
  return _sim;
}

// ---- motion --------------------------------------------------------------

function moveFish(s, f, tx, ty, now, durMs, pause) {
  var box = swimBox(s.g);
  tx = Math.round(clamp(tx, box.x0, box.x1)); ty = Math.round(clamp(ty, box.y0, box.y1));
  if (Math.abs(tx - f.x) > 4) f.dir = tx > f.x ? 1 : -1;
  var dist = Math.sqrt((tx - f.x) * (tx - f.x) + (ty - f.y) * (ty - f.y));
  f.dur = Math.round(durMs != null ? durMs : clamp(dist / f.speed * 1000, 700, 4200));
  f.x = tx; f.y = ty;
  f.until = now + f.dur + (pause != null ? pause : 250 + s.rnd() * 1200);
}

// Called from layout(): advance whatever is due. Only on VSYNC hosts does a
// timer bring us here unprompted; on INK nothing wanders between taps.
function step(env, s, now, animate) {
  for (var i = s.food.length - 1; i >= 0; i--)
    if (now - s.food[i].born > FOOD_LIFE) s.food.splice(i, 1);
  var life = RIPPLE_LIFE, t = rippleNow(env);
  for (var j = s.ripples.length - 1; j >= 0; j--)
    if (t - s.ripples[j].t > life || t < s.ripples[j].t - 1) s.ripples.splice(j, 1);
  if (!animate) return;
  for (var fi = 0; fi < s.food.length; fi++) if (s.food[fi].declared && !s.food[fi].sink) s.food[fi].sink = 1;
  var box = swimBox(s.g);
  for (var k = 0; k < s.fish.length; k++) {
    var f = s.fish[k];
    if (now < f.until) continue;
    // Hungry fish head for a pellet; the rest wander, mostly sideways.
    var bait = nearestFood(s, f, now);
    if (bait) moveFish(s, f, bait.x, bait.y, now, null, 200);
    else moveFish(s, f, box.x0 + (box.x1 - box.x0) * s.rnd(),
                  f.y + (s.rnd() - 0.5) * s.g.L * 1.6, now);
  }
  var c = s.crab;
  if (now >= c.until) {
    var span = s.g.W - c.w;
    var nx = clamp(c.x + (s.rnd() < 0.5 ? -1 : 1) * s.g.L * (0.6 + s.rnd()), c.w / 2, s.g.W - c.w / 2);
    c.dir = nx >= c.x ? 1 : -1; c.dur = Math.round(Math.abs(nx - c.x) / (s.g.W * 0.12) * 1000);
    c.x = Math.round(nx); c.snap = false; c.until = now + c.dur + 1500 + s.rnd() * 3000;
    if (span <= 0) c.x = Math.round(s.g.W / 2);
  }
  if (now - s.swayAt > 2200) { s.sway = s.sway ? 0 : 1; s.swayAt = now; }
}

function nearestFood(s, f, now) {
  var best = null, bd = 1e12;
  for (var i = 0; i < s.food.length; i++) {
    var p = s.food[i];
    if (now - p.born > FOOD_LIFE - 600) continue;
    var d = (p.x - f.x) * (p.x - f.x) + (p.ty - f.y) * (p.ty - f.y);
    if (d < bd && d < s.g.W * s.g.W * 0.25) { bd = d; best = { x: p.x, y: p.ty }; }
  }
  return best;
}

function burstFood(env, s, x, y, n, now, animate) {
  var R = s.rnd, sz = Math.max(8, Math.round(s.g.W * 0.016));
  for (var i = 0; i < n; i++) {
    var a = (i / n) * Math.PI * 2 + R();
    var px = Math.round(clamp(x + Math.cos(a) * s.g.L * 0.35 * (0.5 + R()), sz, s.g.W - sz));
    var py = Math.round(clamp(y + Math.sin(a) * s.g.L * 0.2, s.g.top + sz, s.g.sandTop - sz));
    var ty = Math.round(clamp(py + s.g.L * (0.6 + R() * 1.2), s.g.top + sz, s.g.sandTop - sz * 2));
    s.food.push({ id: _foodGen++, x: px, y: py, ty: ty, sz: sz, born: now,
                  sink: animate ? 0 : 1, dur: Math.round(1500 + R() * 900) });
  }
  while (s.food.length > 24) s.food.shift();
  // First frame seeds the pellets where they burst; the next one drops them.
  if (animate) env.timeout(40);
}

// ---- ripples -------------------------------------------------------------

// Ripple start times live on the clock the shader sees. While the batch
// repeats, that is the engine's GL clock (the time slot in the shared uniform
// buffer, seconds since repeat began); otherwise our own.
function rippleNow(env) {
  if (_res && _res.repeating) {
    var gl = env.layers && env.layers.gl;
    var sh = gl && gl.buffer ? gl.buffer() : null;
    if (sh && sh.uniforms && sh.timeSlot != null) return sh.uniforms[sh.timeSlot] || 0;
  }
  return jsSec();
}

function addRipple(env, s, x, y, animate) {
  // INK draws one frozen frame: start the ripple a beat in the past so its
  // rings have left the tap point and read as a ripple, not a dot.
  var t = rippleNow(env) - (animate ? 0 : 0.6);
  s.ripples.push({ x: x, y: y, t: t, id: _foodGen++ });
  while (s.ripples.length > MAX_RIPPLES) s.ripples.shift();
  // fish near the splash scatter
  var now = Date.now(), r2 = s.g.L * s.g.L * 2.2;
  for (var i = 0; i < s.fish.length; i++) {
    var f = s.fish[i], dx = f.x - x, dy = f.y - y, d2 = dx * dx + dy * dy;
    if (d2 < r2) {
      var d = Math.sqrt(d2) || 1;
      moveFish(s, f, f.x + dx / d * s.g.L * 1.4, f.y + dy / d * s.g.L * 0.8, now, 420, 900);
    }
  }
}

// ---- GL water ------------------------------------------------------------

function glLive(env) {
  return uiTreeMode(env) && hostSupports(env, 'appGl') && !!(env.layers && env.layers.gl) &&
         !!(env.layers.stats && env.layers.stats().gpu);
}

var VS =
  'attribute vec2 a_position;\n' +
  'varying vec2 v_uv;\n' +
  'void main(){ v_uv=a_position*.5+.5; gl_Position=vec4(a_position,0.,1.); }\n';

function fragmentSource(ink) {
  var head =
    'precision highp float;\n' +
    'uniform vec2 u_res; uniform float u_time; uniform vec2 u_ct; uniform float u_sand;\n';
  for (var i = 0; i < MAX_RIPPLES; i++) head += 'uniform vec4 u_r' + i + ';\n';
  head +=
    'varying vec2 v_uv;\n' +
    // One ripple: a ring front spreading at .32 heights/s, a damped wave
    // packet around it. Returns the refraction push; adds the crest height.
    'vec2 rip(vec4 r, vec2 p, float t, inout float crest){\n' +
    ' float age=t-r.z;\n' +
    ' if(r.w<=0.0||age<0.0||age>' + RIPPLE_LIFE.toFixed(1) + ') return vec2(0.0);\n' +
    ' vec2 d=p-r.xy; float dist=length(d);\n' +
    ' float x=dist-age*.32;\n' +
    ' float amp=exp(-x*x*90.0)*(1.0-age/' + RIPPLE_LIFE.toFixed(1) + ')*r.w;\n' +
    ' float wave=sin(x*70.0)*amp;\n' +
    ' crest+=wave;\n' +
    ' return d/max(dist,.0001)*wave*.012;\n' +
    '}\n' +
    // Tileable water caustic (iterated warp; constant loop bound).
    'float caustic(vec2 uv, float t){\n' +
    ' vec2 p=mod(uv*6.2831853,6.2831853)-250.0;\n' +
    ' vec2 i=p; float c=1.0; float inten=.005;\n' +
    ' for(int n=0;n<4;n++){\n' +
    '  float tt=t*(1.0-(3.5/float(n+1)));\n' +
    '  i=p+vec2(cos(tt-i.x)+sin(tt+i.y),sin(tt-i.y)+cos(tt+i.x));\n' +
    '  c+=1.0/length(vec2(p.x/(sin(i.x+tt)/inten),p.y/(cos(i.y+tt)/inten)));\n' +
    ' }\n' +
    ' c/=4.0; c=1.17-pow(c,1.4);\n' +
    ' return clamp(pow(abs(c),8.0),0.0,1.0);\n' +
    '}\n';
  var field =
    ' float t=u_time;\n' +
    ' float ct=t*u_ct.x+u_ct.y;\n' +
    ' vec2 p=vec2(v_uv.x*u_res.x/u_res.y,v_uv.y);\n' +
    ' float crest=0.0; vec2 off=vec2(0.0);\n';
  for (var j = 0; j < MAX_RIPPLES; j++) field += ' off+=rip(u_r' + j + ',p,t,crest);\n';
  field +=
    // refraction shimmer: a small travelling wobble of the lookup
    ' vec2 sh=vec2(sin(p.y*23.0+ct*1.7)+sin(p.x*17.0-ct*1.3),cos(p.x*19.0+ct*1.1)+sin(p.y*29.0-ct*1.9))*.0025;\n' +
    ' vec2 q=p+sh+off;\n' +
    ' float light=clamp(caustic(q*1.3,ct*.5)*.7+caustic(q*2.1+3.7,ct*.37+1.0)*.35,0.0,1.0);\n' +
    ' float sand=1.0-smoothstep(u_sand-.012,u_sand+.012,v_uv.y+.008*sin(q.x*14.0)+off.y);\n';
  var body = ink
    ? ' vec2 fc=gl_FragCoord.xy;\n' +
      ' float scr=.5+.25*sin((fc.x+fc.y)*.7)+.25*sin((fc.x-fc.y)*.7);\n' +
      ' float g=light*.8*(1.0-sand);\n' +
      ' float pen=step(scr,g);\n' +
      ' pen=max(pen,step(.42,abs(crest)));\n' +
      ' float n=fract(sin(dot(floor(fc/3.0),vec2(12.9898,78.233)))*43758.5453);\n' +
      ' pen=max(pen,sand*step(.88,n));\n' +
      ' float edge=abs(v_uv.y+.008*sin(q.x*14.0)-u_sand);\n' +
      ' pen=max(pen,step(edge,1.5/u_res.y));\n' +
      ' gl_FragColor=vec4(vec3(1.0-pen),1.0);\n'
    : ' vec3 deep=vec3(.04,.30,.42), shallow=vec3(.16,.58,.68), sandc=vec3(.84,.76,.56);\n' +
      ' vec3 base=mix(deep,shallow,clamp(v_uv.y*.7+.15,0.0,1.0));\n' +
      ' base=mix(base,sandc*(.85+.15*light),sand);\n' +
      ' vec3 col=base+vec3(.75,.95,1.0)*light*mix(.55,.35,sand)+vec3(crest*.16);\n' +
      ' gl_FragColor=vec4(col,1.0);\n';
  return head + 'void main(){\n' + field + body + '}\n';
}

function glResources(env, g) {
  var gl = env.layers && env.layers.gl;
  if (!gl || !gl.createProgram || !gl.createSurface || !gl.buffer) return null;
  var fw = g.W, fh = g.bodyH;
  // INK: one texel per pixel, so the 1-bit screen lands unblurred.
  // Colour: a cheaper surface the compositor scales up.
  var sw = g.ink ? Math.min(1024, fw) : Math.min(512, fw);
  var shh = Math.max(1, Math.min(g.ink ? 1400 : 1024, Math.round(sw * fh / Math.max(1, fw))));
  var key = [g.ink ? 1 : 0, sw, shh].join(':');
  if (_res && _res.key === key) return _res;
  var surface = gl.createSurface(sw, shh);
  if (!surface) return null;
  var program = gl.createProgram(VS, fragmentSource(g.ink));
  if (!program) { env.log('tidepool: shader did not compile'); return null; }
  var r = { key: key, w: sw, h: shh, ink: g.ink, program: program,
            vertices: gl.createBuffer(new Float32Array([-1, -1, -1, 1, 1, -1, 1, 1])),
            surface: surface.surface, texture: surface.texture, ripples: [], repeating: false };
  r.res = gl.uniform(program, 'u_res');
  r.time = gl.uniform(program, 'u_time');
  r.ct = gl.uniform(program, 'u_ct');
  r.sand = gl.uniform(program, 'u_sand');
  for (var i = 0; i < MAX_RIPPLES; i++) r.ripples.push(gl.uniform(program, 'u_r' + i));
  _res = r; _paintSig = null;
  return r;
}

function paintWater(env, s, animate) {
  var r = _res, batch = layerGL(env);
  if (!r || !batch) return false;
  var g = s.g, aspect = g.W / Math.max(1, g.bodyH);
  var sig = JSON.stringify([r.key, animate, s.ripples.map(function (p) { return p.id; })]);
  if (sig === _paintSig) return false;
  _paintSig = sig;
  batch.target(r.surface).clear(0, 0, 0, 1).use(r.program).bind(r.vertices, 2, 0)
    .uniform(r.res, [r.w, r.h])
    .uniform(r.ct, animate ? [1, 0] : [0, 9.0])
    .uniform(r.sand, [g.sandH / g.bodyH]);
  for (var i = 0; i < MAX_RIPPLES; i++) {
    var p = s.ripples[i];
    batch.uniform(r.ripples[i], p
      ? [p.x / g.W * aspect, 1 - (p.y - g.top) / g.bodyH, p.t, 1]
      : [0, 0, -100, 0]);
  }
  // VSYNC: the engine refills u_time every frame and re-runs this batch.
  // INK: our own clock, one frame.
  if (animate) batch.uniformTime(r.time); else batch.uniform(r.time, [jsSec()]);
  batch.draw(batch.modes.TRIANGLE_STRIP, 0, 4).commit();
  if (batch.repeat) { batch.repeat(!!animate); r.repeating = !!animate; }
  return true;
}

// ---- CPU drawing (cards, and the fallback water) ---------------------------

function ellipsePath(c, cx, cy, rx, ry) {
  c.beginPath(); c.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2, false); c.closePath();
}

function drawFish(c, w, h, f, ink) {
  var k = FISH_KINDS[f.kind], d = f.dir;
  function X(x) { return d > 0 ? x : w - x; }
  var bx = w * 0.56, by = h * 0.5, rx = w * 0.34, ry = h * 0.30;
  var lw = Math.max(2, Math.round(h / 18));
  c.setAntialias(true);
  // tail
  var tail = [X(w * 0.24), by, X(w * 0.04), by - h * 0.28, X(w * 0.10), by, X(w * 0.04), by + h * 0.28];
  c.setColor(ink ? '#000000' : k.fin); c.fillPolygon(tail);
  // dorsal + belly fins
  c.fillPolygon([X(bx - rx * 0.4), by - ry * 0.8, X(bx + rx * 0.1), by - ry * 1.55, X(bx + rx * 0.45), by - ry * 0.8]);
  c.fillPolygon([X(bx - rx * 0.1), by + ry * 0.8, X(bx + rx * 0.15), by + ry * 1.35, X(bx + rx * 0.4), by + ry * 0.8]);
  // body
  ellipsePath(c, X(bx), by, rx, ry);
  c.setColor(ink ? '#FFFFFF' : k.body); c.fill('nonzero');
  if (k.stripe || ink) {
    c.save(); c.clip(Math.round(X(bx) - rx), Math.round(by - ry), Math.round(rx * 2), Math.round(ry * 2));
    c.setColor(ink ? '#000000' : k.stripe);
    var sw = Math.max(3, Math.round(rx * (ink ? 0.10 : 0.14)));
    for (var s = -1; s <= 0; s++) {
      var sx = X(bx + s * rx * 0.48) - sw / 2;
      c.beginPath(); c.ellipse(sx + sw / 2, by, sw / 2, ry * (s === 0 ? 0.98 : 0.8), 0, 0, Math.PI * 2, false); c.fill('nonzero');
    }
    c.unclip(); c.restore();
  }
  c.setColor('#000000'); c.setLineWidth(lw);
  ellipsePath(c, X(bx), by, rx, ry); c.stroke();
  // gill and eye
  var er = Math.max(3, ry * 0.22);
  c.setColor('#FFFFFF'); c.fillCircle(X(bx + rx * 0.62), by - ry * 0.25, er);
  c.setColor('#000000'); c.drawCircle(X(bx + rx * 0.62), by - ry * 0.25, er);
  c.fillCircle(X(bx + rx * 0.66), by - ry * 0.25, Math.max(2, er * 0.5));
  c.setLineWidth(1);
}

function drawRock(c, w, h, seed, ink) {
  var R = rng(seed), pts = [], n = 9;
  for (var i = 0; i < n; i++) {
    var a = Math.PI + (i / (n - 1)) * Math.PI;
    var rr = 0.82 + 0.18 * R();
    pts.push(w / 2 + Math.cos(a) * w * 0.48 * rr, h * 0.95 + Math.sin(a) * h * 0.9 * rr);
  }
  c.setAntialias(true);
  c.setColor(ink ? '#FFFFFF' : '#7D7A72'); c.fillPolygon(pts);
  c.setColor('#000000'); c.setLineWidth(Math.max(2, Math.round(h / 22)));
  c.strokePolyline(pts, true);
  // speckles / hatch: texture, never information
  c.setColor(ink ? '#000000' : '#5E5B55');
  var dots = Math.round(w * h / 1400);
  for (var d = 0; d < dots; d++) {
    var dx = w * (0.15 + 0.7 * R()), dy = h * (0.35 + 0.55 * R()), dr = Math.max(1.5, h * 0.025);
    c.fillCircle(dx, dy, dr);
  }
  c.setLineWidth(1);
}

function drawKelp(c, w, h, seed, ink) {
  // Three wavy blades from one holdfast: white (or green) with a black
  // outline and a midrib, so they read on 1-bit as well as in colour.
  var R = rng(seed), n = 14, mid = w / 2;
  c.setAntialias(true);
  var blades = [[1.0, -0.10, 0.18], [0.72, 0.22, 0.15], [0.55, -0.30, 0.13]];
  for (var b = blades.length - 1; b >= 0; b--) {
    var len = blades[b][0] * (0.9 + 0.1 * R()), lean = blades[b][1] * w, wid = blades[b][2] * w;
    var left = [], right = [], rib = [];
    for (var i = 0; i <= n; i++) {
      var t = i / n, y = h - t * h * len;
      var x = mid + lean * t + Math.sin(t * 5 + seed + b) * w * 0.12 * t;
      var half = Math.max(1, wid * Math.pow(Math.sin(Math.PI * Math.min(0.98, t * 0.92 + 0.06)), 0.7));
      left.push(x - half, y); right.unshift(x + half, y); rib.push(x, y);
    }
    var blade = left.concat(right);
    c.setColor(ink ? '#FFFFFF' : (b ? '#58A85F' : '#3E8A4C')); c.fillPolygon(blade);
    c.setColor('#000000'); c.setLineWidth(Math.max(2, Math.round(w / 28)));
    c.strokePolyline(blade, true);
    c.setLineWidth(Math.max(1, Math.round(w / 60)));
    c.strokePolyline(rib.slice(0, rib.length - 4), false);
  }
  c.setLineWidth(1);
}

function drawCrab(c, w, h, crab, ink) {
  var cx = w / 2, cy = h * 0.6, rx = w * 0.26, ry = h * 0.24, lw = Math.max(2, Math.round(h / 16));
  c.setAntialias(true);
  c.setColor('#000000'); c.setLineWidth(lw);
  for (var s = -1; s <= 1; s += 2) for (var l = 0; l < 3; l++) {
    var lx = cx + s * rx * (0.5 + l * 0.2), ly = cy + ry * 0.4;
    c.drawLine(lx, ly, lx + s * w * 0.12, ly + h * 0.18);
    c.drawLine(lx + s * w * 0.12, ly + h * 0.18, lx + s * w * 0.16, h - lw);
  }
  // claws on arms
  var shell = ink ? '#000000' : '#D9442E';
  for (var t = -1; t <= 1; t += 2) {
    var ax = cx + t * w * 0.36, ay = cy - h * 0.32;
    c.setColor('#000000'); c.drawLine(cx + t * rx * 0.7, cy - ry * 0.4, ax, ay + h * 0.08);
    c.setColor(shell); c.fillCircle(ax, ay, h * 0.16);
    c.setColor('#000000'); c.drawCircle(ax, ay, h * 0.16);
    // the pincer gap: open while snapping
    c.setColor(ink ? '#FFFFFF' : '#BFE3E8');
    var gap = crab.snap ? 0.55 : 0.18;
    c.fillPolygon([ax, ay, ax + t * h * 0.2, ay - h * 0.2 * gap - h * 0.02, ax + t * h * 0.2, ay - h * 0.02]);
  }
  ellipsePath(c, cx, cy, rx, ry);
  c.setColor(shell); c.fill('nonzero');
  c.setColor('#000000'); c.stroke();
  // eyes on stalks
  for (var e = -1; e <= 1; e += 2) {
    var ex = cx + e * rx * 0.35;
    c.setColor('#000000'); c.drawLine(ex, cy - ry * 0.8, ex, cy - ry * 1.5);
    c.setColor('#FFFFFF'); c.fillCircle(ex, cy - ry * 1.6, h * 0.07);
    c.setColor('#000000'); c.drawCircle(ex, cy - ry * 1.6, h * 0.07); c.fillCircle(ex, cy - ry * 1.6, h * 0.03);
  }
  if (ink) { c.setColor('#FFFFFF'); c.fillCircle(cx - rx * 0.3, cy, h * 0.04); c.fillCircle(cx + rx * 0.25, cy + ry * 0.2, h * 0.035); }
  c.setLineWidth(1);
}

// CPU water: the same picture in a register every host can print.
function drawWaterCPU(c, s, w, h, ripRanks) {
  var g = s.g, ink = g.ink, sandY = g.sandTop - g.top;
  c.setColor(ink ? '#FFFFFF' : '#2F8FA0'); c.fillRect(0, 0, w, h);
  if (!ink) { c.setColor('#3FA3B2'); c.fillRect(0, 0, w, Math.round(sandY * 0.45)); }
  // caustic net: decorative light lines (grey on ink, pale on colour)
  var R = rng(99), cell = Math.max(48, Math.round(g.L * 0.75));
  c.setAntialias(true);
  c.setColor(ink ? '#D2D2D2' : '#9ED8DF'); c.setLineWidth(2);
  for (var y = cell * 0.5; y < sandY; y += cell * 0.7) {
    var pts = [];
    for (var x = -cell; x <= w + cell; x += cell * 0.5)
      pts.push(x, y + Math.sin(x * 0.021 + y * 0.05) * cell * 0.22 + (R() - 0.5) * cell * 0.18);
    c.strokePolyline(pts, false);
  }
  for (var x2 = cell * 0.3; x2 < w; x2 += cell * 0.9) {
    var vp = [];
    for (var y2 = 0; y2 <= sandY; y2 += cell * 0.5)
      vp.push(x2 + Math.sin(y2 * 0.03 + x2) * cell * 0.25 + (R() - 0.5) * cell * 0.15, y2);
    c.strokePolyline(vp, false);
  }
  // sand: a wavy edge and stipple
  var edge = [];
  for (var ex = 0; ex <= w + 8; ex += 8) edge.push(ex, sandY + Math.sin(ex * 0.03) * g.sandH * 0.08);
  var sandPoly = edge.concat([w + 8, h, 0, h]);
  c.setColor(ink ? '#FFFFFF' : '#D8C79A'); c.fillPolygon(sandPoly);
  c.setColor('#000000'); c.setLineWidth(3); c.strokePolyline(edge, false);
  c.setColor(ink ? '#000000' : '#A8946A');
  var n = Math.round(w * g.sandH / 260), dr = Math.max(1.5, g.W / 500);
  for (var i = 0; i < n; i++) c.fillCircle(R() * w, sandY + g.sandH * 0.12 + R() * (h - sandY), dr);
  // ripples: rings, the newest tightest; older ones further out and thinner
  var base = Math.max(24, g.L * 0.35);
  for (var k = 0; k < ripRanks.length; k++) {
    var rp = ripRanks[k], age = rp.rank, cx = rp.x, cy = rp.y - g.top;
    var r0 = base * (1 + age * 0.9);
    c.setColor(ink ? '#000000' : '#FFFFFF');
    for (var ring = 0; ring < 3; ring++) {
      c.setLineWidth(Math.max(1, (ink ? 4 : 3) - ring - (age > 1 ? 1 : 0)));
      c.drawCircle(cx, cy, r0 + ring * base * 0.45);
    }
  }
  c.setLineWidth(1);
}

// ---- the tree ------------------------------------------------------------

var GLIDE_CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };

function tree(env) {
  var s = sim(env), g = s.g, animate = layersAnimate(env) && uiTreeMode(env);
  var now = Date.now();
  step(env, s, now, animate);
  var kids = [];
  kids.push(ui.header(env, 'Tide Pool', { action: { label: 'Feed', id: 'feed', filled: true } }));

  // Water: the shader's layer, or the CPU picture. Either way it is the
  // bottom layer and owns the 'water' hit, so a tap no card claims lands here.
  var r = glLive(env) ? glResources(env, g) : null;
  if (r) {
    kids.push(ui.image(r.texture, {
      key: 'water', x: 0, y: g.top, w: g.W, h: g.bodyH, z: 0, hit: 'water',
      label: ' ', fill: g.ink ? '#FFFFFF' : '#1B5E6E', border: g.ink ? '#FFFFFF' : '#1B5E6E',
      transition: GLIDE_CUT
    }).enter({ opacity: 1, scale: 1 }));
  } else {
    var ranks = s.ripples.slice(-3).reverse().map(function (p, i) { return { x: p.x, y: p.y, rank: i }; });
    kids.push(ui.canvas({
      key: 'waterCpu', x: 0, y: g.top, w: g.W, h: g.bodyH, z: 0, hit: 'water',
      deps: [g.W, g.bodyH, g.ink, ranks.map(function (p) { return [Math.round(p.x), Math.round(p.y)]; })],
      transition: GLIDE_CUT,
      draw: function (c) { drawWaterCPU(c, s, g.W, g.bodyH, ranks); }
    }).enter({ opacity: 1, scale: 1 }));
  }

  // Kelp sways about its root (anchorY 1) on VSYNC; still on INK.
  for (var k = 0; k < s.kelp.length; k++) {
    var kp = s.kelp[k];
    kids.push(ui.canvas({
      key: 'kelp' + k, x: kp.x, y: kp.y, w: kp.w, h: kp.h, z: 5, anchorX: 0.5, anchorY: 1,
      rotation: animate ? (s.sway ? 4 : -4) * kp.phase : 0,
      deps: [kp.w, kp.h, g.ink], transition: animate ? { duration: 2100, ease: 'ease', enterScale: 1, exitScale: 1 } : GLIDE_CUT,
      draw: (function (kp) { return function (c) { drawKelp(c, kp.w, kp.h, kp.seed, g.ink); }; })(kp)
    }).enter({ opacity: 1, scale: 1 }));
  }

  // Fish: one card each, carrying its own hit. Moves are declared as a new
  // spot with the move's duration as the transition, so the engine glides it
  // (VSYNC) or cuts (INK); the hit rect rides the layer either way.
  for (var i = 0; i < s.fish.length; i++) {
    var f = s.fish[i], fw = Math.round(g.L * f.size), fh = Math.round(fw * 0.62);
    kids.push(ui.canvas({
      key: 'fish' + f.id, x: f.x - fw / 2, y: f.y - fh / 2, w: fw, h: fh, z: 20 + i, hit: 'fish:' + f.id,
      deps: [f.kind, f.dir, fw, fh, g.ink],
      transition: animate ? { duration: f.dur || 600, ease: 'ease', enterScale: 1, exitScale: 1 } : GLIDE_CUT,
      draw: (function (f, fw, fh) { return function (c) { drawFish(c, fw, fh, f, g.ink); }; })(f, fw, fh)
    }).enter({ opacity: 1, scale: 1 }));
  }

  // Rocks in front of the kelp roots and fish bellies; no hit, so a tap on a
  // rock falls through to the water.
  for (var q = 0; q < s.rocks.length; q++) {
    var rk = s.rocks[q];
    kids.push(ui.canvas({
      key: 'rock' + q, x: rk.x, y: rk.y, w: rk.w, h: rk.h, z: 40, deps: [rk.w, rk.h, g.ink], transition: GLIDE_CUT,
      draw: (function (rk) { return function (c) { drawRock(c, rk.w, rk.h, rk.seed, g.ink); }; })(rk)
    }).enter({ opacity: 1, scale: 1 }));
  }

  var cr = s.crab;
  kids.push(ui.canvas({
    key: 'crab', x: cr.x - cr.w / 2, y: cr.y, w: cr.w, h: cr.h, z: 45, hit: 'crab',
    deps: [cr.w, cr.h, cr.snap, g.ink],
    transition: animate ? { duration: cr.dur || 400, ease: 'ease', enterScale: 1, exitScale: 1 } : GLIDE_CUT,
    draw: function (c) { drawCrab(c, cr.w, cr.h, cr, g.ink); }
  }).enter({ opacity: 1, scale: 1 }));

  // Food: seeded at the burst, then (next frame) declared at the depth it
  // sinks to; the transition is the sink. Gone pellets fade out.
  for (var p = 0; p < s.food.length; p++) {
    var fd = s.food[p], fy = fd.sink ? fd.ty : fd.y;
    fd.declared = true;
    kids.push(ui.box({
      key: 'food' + fd.id, x: fd.x - fd.sz / 2, y: fy - fd.sz / 2, w: fd.sz, h: fd.sz, radius: Math.round(fd.sz / 2),
      fill: g.ink ? '#000000' : '#8A5A2B', border: '#000000', z: 60,
      transition: animate ? { duration: fd.sink ? fd.dur : 0, ease: 'ease', enterScale: 0.3, exitScale: 0.5 } : GLIDE_CUT
    }).enter({ opacity: 1, scale: animate ? 0.3 : 1 }).exit({ duration: animate ? 400 : 0 }));
  }

  // A small caption chip: what to do, and how much the pool has eaten.
  var fed = env.state.fed || 0;
  var hint = fed ? 'Fed ' + fed + (fed === 1 ? ' time' : ' times') : 'Tap the water. Tap a fish to feed it.';
  var fs = FONT.small, m = uiMeasureText(env, hint, fs);
  var cw = Math.min(g.W - PAD * 2, Math.ceil(m.width) + PAD * 2), ch = fs + GAP * 2;
  kids.push(ui.text(hint, {
    key: 'hint', x: Math.round((g.W - cw) / 2), y: g.top + GAP * 2, w: cw, h: ch, radius: Math.round(ch / 2),
    fill: '#FFFFFF', border: '#000000', color: '#000000', fontSize: fs, z: 70, transition: GLIDE_CUT
  }).enter({ opacity: 1, scale: 1 }));
  return ui.zstack({ key: 'tp' }, kids);
}

// ---- input ---------------------------------------------------------------

function feedFish(env, s, f, tx, ty, animate) {
  var now = Date.now();
  burstFood(env, s, tx, ty, 7, now, animate);
  // the fish darts: a quick lunge the way it faces, then it comes about for the food
  moveFish(s, f, f.x + f.dir * s.g.L * 1.3, f.y - s.g.L * 0.25, now, 360, animate ? 250 : 0);
  if (!animate) {
    // INK has no second move: settle it nose-on to the food, one frame.
    f.dir = tx >= f.x ? 1 : -1;
  }
  env.state.fed = (env.state.fed || 0) + 1;
}

module.exports = {
  init(env) {
    sim(env);
    if (layersAnimate(env) && uiTreeMode(env)) env.timer(700);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var s = sim(env), hit = env.input.hit || '', t = env.input.touch || {};
      var animate = layersAnimate(env) && uiTreeMode(env);
      var tx = t.x != null ? t.x : s.g.W / 2, ty = t.y != null ? t.y : (s.g.top + s.g.sandTop) / 2;
      if (hit.indexOf('fish:') === 0) {
        var id = parseInt(hit.slice(5), 10);
        for (var i = 0; i < s.fish.length; i++) if (s.fish[i].id === id) {
          feedFish(env, s, s.fish[i], tx, ty, animate);
          return claimed();
        }
        return true;
      }
      if (hit === 'crab') {
        var c = s.crab, now = Date.now();
        c.snap = !c.snap;
        var nx = clamp(c.x + (tx > c.x ? -1 : 1) * s.g.L * 0.9, c.w / 2, s.g.W - c.w / 2);
        c.dur = 350; c.x = Math.round(nx); c.until = now + 2500;
        addRipple(env, s, tx, Math.min(ty, s.g.sandTop), animate);
        return claimed();
      }
      if (hit === 'feed') {
        var x = s.g.W * (0.3 + 0.4 * s.rnd()), y = s.g.top + s.g.L * 0.6;
        burstFood(env, s, x, y, 10, Date.now(), animate);
        addRipple(env, s, x, y, animate);
        env.state.fed = (env.state.fed || 0) + 1;
        if (!animate) {
          // one frame: every fish turns toward the food
          for (var j = 0; j < s.fish.length; j++) s.fish[j].dir = x >= s.fish[j].x ? 1 : -1;
        } else for (var q = 0; q < s.fish.length; q++) s.fish[q].until = 0;
        return claimed();
      }
      if (hit === 'water') {
        addRipple(env, s, tx, ty, animate);
        return claimed();
      }
      return false;
    });
  },

  layout(env) {
    return uiTreeMode(env) ? tree(env) : null;
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) { uiPaintTree(ctx, env, tree(env)); return; }
    var s = sim(env), animate = layersAnimate(env);
    if (!_res || !glLive(env)) return;
    // Stale-handle probe (a context reload keeps layers, loses our ids).
    var key = ui.layerKey(env, 'water');
    if (key && !env.layers.useTexture(key, _res.texture)) { _res = null; _paintSig = null; env.timeout(1); return; }
    paintWater(env, s, animate);
  },

  destroy(env) {
    env.cancelTimers();
    if (env.layers && env.layers.gl && env.layers.gl.repeat) env.layers.gl.repeat(false);
    if (_res) _res.repeating = false;
    if (env.layers && env.layers.clear) env.layers.clear();
    uiDropScope(env);
    _sim = null; _paintSig = null;
  }
};
