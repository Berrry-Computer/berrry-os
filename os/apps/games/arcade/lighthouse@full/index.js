// app.lighthouse@full - Lighthouse: keep the light on a foggy night sea.
//
// Boats come in from open water and must pass the one channel in the reef to
// reach the harbor. A boat only knows the rocks your beam has lit in the last
// few seconds; a boat that is lit itself holds its course, an unlit one drifts
// toward the nearest rock. Waves of boats get faster, the fog thicker (shorter
// beam, shorter memory) and every third wave is a storm (rain, stronger
// drift). Score = boats docked; the third wreck ends the night.
//
// Controls
//   VSYNC: twist two fingers anywhere (env.touches()) to turn the beam, or put
//          one finger down and drag it around the tower: the beam points at it.
//          Keys: Left/Right (A/D, J/L) turn 12 degrees, Space/Enter starts.
//   INK:   turn-based. The beam has 8 positions; a tap turns it one step
//          toward the tap (a tap where it already points waits a turn),
//          Left/Right turn one step, Space waits. Each step = one tick.
//
// Three hosts, one tree:
//   VSYNC + appGl (Android LCD, iPad, Mac, web): one GL layer paints the sea
//     with a full-screen fragment shader (waves with moon glints, fbm fog, the
//     beam cone lighting water and fog, foam at the rocks, boat lantern
//     reflections, rain). The batch repeats every vsync on the engine's clock
//     (uniformTime), so water and fog move with no JS; JS re-commits only
//     when the beam turns or a sim tick moves the boats (5 Hz). Rocks, their
//     "charted" halos, the land, the tower and the boats are retained cards
//     above it; boats glide between ticks on their card transitions and the
//     halos fade on theirs.
//   INK + appGl (MP01): the 1-bit program (ordered-dither beam, dashed wave
//     crests, white foam) drawn once per move with a frozen clock; no repeat,
//     no timer. One move = one frame.
//   No appGl (Kindle, host runner): the sea is a CPU canvas (stippled beam on
//     INK, translucent polygons in colour); everything else is the same tree.
//
// Feature detection only: hostSupports(env, 'appGl'), env.layers.gl,
// env.layers.stats().gpu, layersAnimate(env), isEinkSlow(env).

var Sound = require('./_sound.js');

var MAX_ROCKS = 12;
var MAX_BOATS = 8;
var MAX_WRECKS = 3;
var INK_STEPS = 8;
var INK_DT = 0.6;            // sim seconds per INK turn
var SUB = 0.05;              // sim sub-step
var TICK_MS = 200;           // VSYNC sim tick
var POLL_MS = 40;            // VSYNC while a finger is down (twist polling)
var LAND = [[0, .70], [.08, .705], [.17, .715], [.24, .735], [.29, .79], [.32, .87], [.37, .895],
            [.47, .90], [.53, .915], [.53, 1.01], [.75, 1.01], [.75, .915], [.81, .895], [.92, .885], [1, .88]];

var _g = null;               // the night (module scope: not worth a save)
var _res = null;             // GL handles (die with the JS context)
var _paintSig = null;
var _t0 = Date.now();
var _tw = { ids: null, last: 0, twisted: false, gid: -1 };
var _buzzAt = 0, _statsAt = 0;

function jsSec() { return (Date.now() - _t0) / 1000; }
function rng(seed) {
  var s = seed >>> 0 || 1;
  return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
function wrapA(a) { while (a > Math.PI) a -= Math.PI * 2; while (a <= -Math.PI) a += Math.PI * 2; return a; }

// ---- geometry ------------------------------------------------------------

function geom(env) {
  var W = env.w, H = env.h, top = uiHeaderHeight(env);
  var bodyH = Math.max(1, H - top), S = Math.min(W, bodyH);
  // INK = the layer engine's cadence (one frame per move); with no layer
  // engine, the panel.
  var ink = env.layers && typeof env.layers.cadence === 'function' ? !layersAnimate(env) : isEinkSlow(env);
  var g = { W: W, H: H, top: top, bodyH: bodyH, S: S, ink: ink,
            diag: Math.sqrt(W * W + bodyH * bodyH) };
  g.towerH = Math.round(S * 0.16);
  g.towerX = Math.round(W * 0.14);
  g.towerBase = top + Math.round(bodyH * 0.745);
  g.lampX = g.towerX; g.lampY = g.towerBase - g.towerH;
  g.reefY = top + Math.round(bodyH * 0.48);
  g.hx = Math.round(W * 0.64); g.hy = top + Math.round(bodyH * 0.965);
  g.mouth0 = W * 0.545; g.mouth1 = W * 0.735;
  g.boatL = Math.round(clamp(S * 0.085, 30, 96));
  g.landY = g.lampY - Math.round(S * 0.05);
  return g;
}

// y of the coast at x (screen px); the harbor mouth reads as open water.
function landTop(g, x) {
  var f = clamp(x / g.W, 0, 1);
  for (var i = 1; i < LAND.length; i++) {
    var a = LAND[i - 1], b = LAND[i];
    if (f <= b[0]) {
      var u = b[0] > a[0] ? (f - a[0]) / (b[0] - a[0]) : 1;
      return g.top + g.bodyH * (a[1] + (b[1] - a[1]) * u);
    }
  }
  return g.top + g.bodyH * LAND[LAND.length - 1][1];
}

function landPoly(g, dy) {
  var pts = [];
  for (var i = 0; i < LAND.length; i++) pts.push(LAND[i][0] * g.W, g.top + g.bodyH * LAND[i][1] - dy);
  pts.push(g.W, g.H - dy + 4, 0, g.H - dy + 4);
  return pts;
}

function segDist(px, py, ax, ay, bx, by) {
  var vx = bx - ax, vy = by - ay, l2 = vx * vx + vy * vy || 1;
  var u = clamp(((px - ax) * vx + (py - ay) * vy) / l2, 0, 1);
  var dx = ax + vx * u - px, dy = ay + vy * u - py;
  return Math.sqrt(dx * dx + dy * dy);
}

function makeRocks(g, R) {
  var rocks = [], S = g.S, W = g.W;
  var gapX = W * (0.36 + 0.30 * R()), gapW = Math.max(W * 0.24, S * 0.27);
  function add(x, y, r) { if (rocks.length < MAX_ROCKS) rocks.push({ id: rocks.length, x: Math.round(x), y: Math.round(y), r: Math.round(r), litAt: -99, seed: 11 + rocks.length * 37 }); }
  // the reef, one gap
  var x = S * 0.03;
  while (x < W + S * 0.02) {
    var r = S * (0.042 + 0.02 * R());
    if (Math.abs(x - gapX) > gapW / 2 + r) add(x, g.reefY + (R() - 0.5) * g.bodyH * 0.05, r);
    x += r * 2.25 + R() * S * 0.02;
  }
  var reefN = rocks.length;
  // outliers in open water, not right over the channel
  for (var tries = 0, n = 0; n < 3 && tries < 40; tries++) {
    var ox = W * (0.08 + 0.84 * R()), oy = g.top + g.bodyH * (0.17 + 0.17 * R()), orr = S * (0.035 + 0.02 * R());
    if (Math.abs(ox - gapX) < W * 0.1) continue;
    var ok = true;
    for (var j = reefN; j < rocks.length; j++) if (Math.abs(rocks[j].x - ox) < S * 0.18 && Math.abs(rocks[j].y - oy) < S * 0.18) ok = false;
    if (ok) { add(ox, oy, orr); n++; }
  }
  // inner rocks, off the line from the channel to the harbor
  for (var t2 = 0, m = 0; m < 2 && t2 < 40; t2++) {
    var ix = W * (0.28 + 0.66 * R()), iy = g.top + g.bodyH * (0.6 + 0.12 * R()), ir = S * (0.03 + 0.015 * R());
    if (segDist(ix, iy, gapX, g.reefY, g.hx, g.hy) < ir + S * 0.16) continue;
    if (iy > landTop(g, ix) - ir * 2) continue;
    if (ix < W * 0.34 && iy > g.top + g.bodyH * 0.62) continue;
    add(ix, iy, ir); m++;
  }
  return { rocks: rocks, gapX: Math.round(gapX), gapW: gapW };
}

// ---- the night -----------------------------------------------------------

function newNight(g, seed, phase) {
  var R = rng(seed), lay = makeRocks(g, R);
  return { key: [g.W, g.H, g.top, g.ink].join('x'), g: g, seed: seed, R: R, rocks: lay.rocks,
           gapX: lay.gapX, gapW: lay.gapW, boats: [], t: 0, wave: 0, toSpawn: 0, nextSpawn: 0,
           nextWave: 0.5, fog: 0.25, storm: 0, phase: phase || 'title', docked: 0, wrecked: 0,
           beam: -Math.PI / 2 + 0.35, banner: null, bid: 1, last: Date.now(), turn: 0, gen: 1,
           sounds: [] };
}

function night(env) {
  var g = geom(env), key = [g.W, g.H, g.top, g.ink].join('x');
  if (!_g || _g.key !== key) {
    var keep = _g;
    _g = newNight(g, keep ? keep.seed : 4242, keep ? keep.phase : 'title');
    if (keep && keep.phase === 'play') { _g.phase = 'title'; }
  }
  _g.g = g;
  return _g;
}

function waveParams(s) {
  var w = s.wave;
  s.fog = Math.min(0.9, 0.22 + 0.11 * (w - 1));
  s.storm = w % 3 === 0 ? 1 : 0;
}
function beamHalf(s) { return s.g.ink ? Math.PI / INK_STEPS : 0.25; }
function beamRange(s) { return s.g.diag * (1.25 - 0.72 * s.fog); }
function rockMem(s) { return 7.5 - 4.5 * s.fog; }
// seconds a lit boat keeps its bearings
function boatMem(s) { return 2.8 - 1.4 * s.fog; }
function drift(s) { return (0.6 + 0.1 * s.wave) * (s.storm ? 1.5 : 1); }

function startWave(env, s) {
  s.wave++;
  waveParams(s);
  s.toSpawn = 3 + 2 * (s.wave - 1);
  s.nextSpawn = s.t + 0.6;
  s.banner = { text: 'Wave ' + s.wave + (s.storm ? ' · storm' : s.fog > 0.5 ? ' · thick fog' : ''), until: s.t + (s.g.ink ? 3 * INK_DT : 2.6) };
  s.sounds.push('horn');
}

function spawnBoat(s) {
  var g = s.g, R = s.R, L = g.boatL, side = R();
  var x, y;
  if (side < 0.7) { x = g.W * (0.08 + 0.84 * R()); y = g.top + Math.max(L * 0.6, g.S * 0.13); }
  else { x = side < 0.85 ? L * 0.6 : g.W - L * 0.6; y = g.top + g.bodyH * (0.06 + 0.16 * R()); }
  var h = Math.atan2(g.reefY - y, s.gapX - x);
  s.boats.push({ id: s.bid++, x: x, y: y, h: h, rot: h * 180 / Math.PI, err: (R() - 0.5) * 0.6,
                 speed: g.bodyH * 0.048 * (1 + 0.11 * (s.wave - 1)) * (0.85 + 0.3 * R()),
                 r: L * 0.5, litAt: -99, state: 'sail', doneAt: 0, kind: s.bid % 3, born: s.t });
}

function beamHits(s, x, y, rad, ang) {
  var g = s.g, vx = x - g.lampX, vy = y - g.lampY, d = Math.sqrt(vx * vx + vy * vy);
  if (d > beamRange(s) + rad) return false;
  if (d < rad) return true;
  var off = Math.abs(wrapA(Math.atan2(vy, vx) - ang)) - Math.asin(Math.min(1, rad / d));
  return off < beamHalf(s);
}

// Light everything under the beam at angle `ang`. Returns true when a rock
// that was dark lit up (the haptic tick).
function lightAt(s, ang) {
  var tick = false;
  for (var i = 0; i < s.rocks.length; i++) {
    var k = s.rocks[i];
    if (beamHits(s, k.x, k.y, k.r, ang)) {
      if (s.t - k.litAt > 1.2 || k.litAt < 0) tick = true;
      k.litAt = s.t;
    }
  }
  for (var j = 0; j < s.boats.length; j++) {
    var b = s.boats[j];
    if (b.state === 'sail' && beamHits(s, b.x, b.y, b.r, ang)) b.litAt = s.t;
  }
  return tick;
}

// Turn the beam to `to`, lighting everything it swept on the way.
function sweepTo(env, s, to) {
  var from = s.beam, d = wrapA(to - from), half = beamHalf(s);
  var n = Math.max(1, Math.ceil(Math.abs(d) / half));
  var tick = false;
  if (s.phase === 'play') for (var i = 1; i <= n; i++) if (lightAt(s, from + d * i / n)) tick = true;
  s.beam = wrapA(to);
  if (tick) buzz(env);
}

function buzz(env) {
  var now = Date.now();
  if (now - _buzzAt < 120) return;
  _buzzAt = now;
  if (!hostSupports(env, 'haptics')) return;
  try { require('_android').vibrate(env, 12); } catch (e) {}
}

function nearestRock(s, x, y) {
  var best = null, bd = 1e12;
  for (var i = 0; i < s.rocks.length; i++) {
    var k = s.rocks[i], dx = k.x - x, dy = k.y - y, d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = k; }
  }
  return best ? { k: best, d: Math.sqrt(bd) } : null;
}

function steer(s, b, dt) {
  var g = s.g, S = g.S, wx, wy;
  if (b.y < g.reefY - S * 0.07) { wx = s.gapX; wy = g.reefY - S * 0.02; }
  else if (b.y < g.reefY + S * 0.1) { wx = s.gapX; wy = g.reefY + S * 0.18; }
  else { wx = g.hx; wy = g.hy; }
  var want = Math.atan2(wy - b.y, wx - b.x);
  var lit = s.t - b.litAt < boatMem(s);
  if (lit) b.err *= Math.exp(-4 * dt);
  else {
    var nr = nearestRock(s, b.x, b.y);
    if (nr && nr.d < S * 0.55) {
      var toward = wrapA(Math.atan2(nr.k.y - b.y, nr.k.x - b.x) - (want + b.err));
      b.err += clamp(toward, -1, 1) * drift(s) * dt;
    } else b.err += (s.R() - 0.5) * drift(s) * dt * 1.5;
    b.err = clamp(b.err, -1.3, 1.3);
  }
  var head = want + b.err, mem = rockMem(s);
  // Rocks this boat can see: the charted ones, and every rock near a lit boat.
  for (var i = 0; i < s.rocks.length; i++) {
    var k = s.rocks[i];
    if (!lit && !(k.litAt >= 0 && s.t - k.litAt < mem)) continue;
    var dx = k.x - b.x, dy = k.y - b.y, d = Math.sqrt(dx * dx + dy * dy);
    if (d > k.r + b.r + S * 0.17) continue;
    var off = wrapA(Math.atan2(dy, dx) - head);
    if (Math.abs(off) < 1.3) head -= (off >= 0 ? 1 : -1) * (1.3 - Math.abs(off)) * 1.2;
  }
  var turn = clamp(wrapA(head - b.h), -2.0 * dt, 2.0 * dt);
  b.h = wrapA(b.h + turn);
  b.rot += turn * 180 / Math.PI;
}

function stepSim(env, s, dt) {
  var g = s.g;
  var steps = Math.max(1, Math.round(dt / SUB)), h = dt / steps;
  for (var n = 0; n < steps; n++) {
    s.t += h;
    if (s.phase !== 'play') continue;
    if (s.toSpawn > 0 && s.t >= s.nextSpawn && sailing(s) < MAX_BOATS) {
      spawnBoat(s); s.toSpawn--;
      s.nextSpawn = s.t + Math.max(1.6, 4.4 - 0.32 * (s.wave - 1)) * (0.8 + 0.4 * s.R());
    }
    if (s.toSpawn === 0 && sailing(s) === 0 && s.nextWave === 0) s.nextWave = s.t + (g.ink ? INK_DT : 1.6);
    if (s.nextWave && s.t >= s.nextWave) { s.nextWave = 0; startWave(env, s); }
    if (lightAt(s, s.beam)) buzz(env);
    for (var i = 0; i < s.boats.length; i++) {
      var b = s.boats[i];
      if (b.state !== 'sail') continue;
      steer(s, b, h);
      b.x += Math.cos(b.h) * b.speed * h; b.y += Math.sin(b.h) * b.speed * h;
      b.x = clamp(b.x, b.r * 0.6, g.W - b.r * 0.6);
      if (b.y < g.top + b.r * 0.4) b.y = g.top + b.r * 0.4;
      // docked?
      if (b.x > g.mouth0 && b.x < g.mouth1 && b.y > g.top + g.bodyH * 0.93) { finish(s, b, 'dock'); continue; }
      // rocks, then the shore
      for (var j = 0; j < s.rocks.length; j++) {
        var k = s.rocks[j], dx = k.x - b.x, dy = k.y - b.y;
        if (dx * dx + dy * dy < Math.pow(k.r + b.r * 0.5, 2)) { k.litAt = s.t; finish(s, b, 'wreck'); break; }
      }
      if (b.state === 'sail' && b.y > landTop(g, b.x) - b.r * 0.35) finish(s, b, 'wreck');
    }
  }
  // drop finished boats: docked at once (their card fades), wrecks after a while
  for (var q = s.boats.length - 1; q >= 0; q--) {
    var bq = s.boats[q];
    if (bq.state === 'dock' || (bq.state === 'wreck' && s.t - bq.doneAt > (g.ink ? 2 * INK_DT + 0.01 : 2.4))) s.boats.splice(q, 1);
  }
  if (s.banner && s.t > s.banner.until) s.banner = null;
}

function sailing(s) { var n = 0; for (var i = 0; i < s.boats.length; i++) if (s.boats[i].state === 'sail') n++; return n; }

function finish(s, b, how) {
  b.state = how; b.doneAt = s.t; s.gen++;
  if (how === 'dock') { s.docked++; s.sounds.push('chime'); }
  else {
    s.wrecked++; s.sounds.push('horn');
    if (s.wrecked >= MAX_WRECKS) { s.phase = 'over'; s.overAt = s.t; }
  }
}

function startNight(env, s) {
  var seed = (Date.now() & 0xffff) + 7;
  var g = s.g;
  _g = newNight(g, seed, 'play');
  _g.nextWave = 0.4;
  _paintSig = null;
  return _g;
}

function flushSounds(env, s) {
  if (!s.sounds.length) return;
  var name = s.sounds.indexOf('horn') >= 0 ? 'horn' : s.sounds[0];
  s.sounds = [];
  Sound.play(env, name);
}

// ---- GL sea ----------------------------------------------------------------

function glLive(env) {
  return uiTreeMode(env) && hostSupports(env, 'appGl') && !!(env.layers && env.layers.gl) &&
         !!env.layers.gl.createProgram && !!(env.layers.stats && env.layers.stats().gpu);
}

var VS =
  'attribute vec2 a_position;\n' +
  'varying vec2 v_uv;\n' +
  'void main(){ v_uv=a_position*.5+.5; gl_Position=vec4(a_position,0.,1.); }\n';

function fragmentSource(ink) {
  var s =
    'precision highp float;\n' +
    'uniform vec2 u_res; uniform float u_time;\n' +
    'uniform vec4 u_beam; uniform vec4 u_env; uniform vec4 u_moon;\n';
  for (var i = 0; i < MAX_ROCKS; i++) s += 'uniform vec4 u_k' + i + ';\n';
  for (var j = 0; j < MAX_BOATS; j++) s += 'uniform vec4 u_b' + j + ';\n';
  s +=
    'varying vec2 v_uv;\n' +
    'float hash(vec2 p){ return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453); }\n' +
    'float noise(vec2 p){ vec2 i=floor(p); vec2 f=fract(p); f=f*f*(3.0-2.0*f);\n' +
    ' return mix(mix(hash(i),hash(i+vec2(1.0,0.0)),f.x),mix(hash(i+vec2(0.0,1.0)),hash(i+vec2(1.0,1.0)),f.x),f.y); }\n' +
    'float fbm(vec2 p){ float v=0.0; float a=.5; for(int i=0;i<4;i++){ v+=a*noise(p); p=p*2.03+vec2(1.7,9.2); a*=.5; } return v; }\n' +
    // a sum of travelling sines: height and its gradient
    'vec3 waves(vec2 p,float t){ vec3 r=vec3(0.0);\n' +
    ' for(int i=0;i<5;i++){ float fi=float(i); vec2 d=vec2(cos(fi*2.1+.4),sin(fi*2.1+.4));\n' +
    '  float f=14.0+fi*9.0; float a=.5/(1.0+fi*.8); float ph=dot(d,p)*f+t*(1.1+fi*.37);\n' +
    '  r.x+=a*sin(ph); r.yz+=a*f*cos(ph)*d; }\n' +
    ' return r; }\n' +
    'float bayer2(vec2 a){ a=floor(a); return fract(a.x*.5+a.y*a.y*.75); }\n' +
    'float bayer4(vec2 a){ return bayer2(.5*a)*.25+bayer2(a); }\n' +
    'void main(){\n' +
    ' float t=u_time; float fog=u_env.x; float storm=u_env.y; float range=u_env.z; float asp=u_env.w;\n' +
    ' vec2 p=vec2(v_uv.x*asp,v_uv.y);\n' +
    ' vec3 w=waves(p,t)*(1.0+storm*.7);\n' +
    ' float n2=noise(p*40.0+vec2(t*.6,-t*.4));\n' +
    ' vec3 nrm=normalize(vec3(-w.y*.01-(n2-.5)*.08,-w.z*.01,1.0));\n' +
    ' vec2 mo=u_moon.xy; float md=length(p-mo);\n' +
    // moonlight: a glitter path under the moon, widening toward the viewer
    ' float mcol=exp(-pow((p.x-mo.x)*11.0/(.35+max(mo.y-p.y,0.0)),2.0))*step(p.y,mo.y);\n' +
    ' float sp=noise(p*vec2(45.0,170.0)+vec2(t*1.4,-t*.7)+w.yz*.015);\n' +
    ' vec3 Hm=normalize(normalize(vec3((mo-p)*.5,.6))+vec3(0.0,0.0,1.0));\n' +
    ' float glint=smoothstep(.7,.92,sp)*mcol*(.55+.45*sin(w.x*3.0))+pow(max(dot(nrm,Hm),0.0),400.0)*.4;\n' +
    // the beam: a cone from the lamp, falling off with distance
    ' vec2 T=u_beam.xy; vec2 dir=vec2(cos(u_beam.z),sin(u_beam.z)); vec2 v=p-T;\n' +
    ' float al=dot(v,dir); float ac=dot(v,vec2(-dir.y,dir.x));\n' +
    ' float ang=atan(abs(ac),max(al,1e-4));\n' +
    ' float cone=step(0.0,al)*smoothstep(u_beam.w,u_beam.w*.45,ang);\n' +
    ' float beam=cone*exp(-al*1.4/range)*smoothstep(range,range*.75,al);\n' +
    ' vec3 Hb=normalize(normalize(vec3(-v,.35))+vec3(0.0,0.0,1.0));\n' +
    ' float bs=pow(max(dot(nrm,Hb),0.0),60.0);\n' +
    ' float halo=exp(-length(v)*11.0);\n' +
    ' float foam=0.0; float chart=0.0; float lant=0.0;\n';
  for (var k = 0; k < MAX_ROCKS; k++) {
    var K = 'u_k' + k;
    s += ' { float dd=length(p-' + K + '.xy)-' + K + '.z; float on=step(.0001,' + K + '.z);\n' +
         '   foam+=on*exp(-abs(dd-.007-.004*sin(t*1.7+' + K + '.x*40.0))*240.0)*step(-.004,dd)*(.6+.4*sin(atan(p.y-' + K + '.y,p.x-' + K + '.x)*7.0+t*2.0));\n' +
         '   chart+=on*' + K + '.w*exp(-max(dd,0.0)*28.0); }\n';
  }
  for (var b = 0; b < MAX_BOATS; b++) {
    var B = 'u_b' + b;
    s += ' { vec2 bv=p-' + B + '.xy; lant+=' + B + '.w*(.25+.75*' + B + '.z)*exp(-dot(bv,bv)*900.0); }\n';
  }
  s +=
    ' float fz=fbm(p*2.3+vec2(t*.04,t*.015)); float fz2=fbm(p*5.1+vec2(-t*.06,t*.025)+fz);\n' +
    ' float fd=clamp(fog*(.25+1.1*fz*fz2*1.6),0.0,.92);\n' +
    ' float rain=0.0;\n' +
    ' if(storm>0.0){ vec2 q=vec2(p.x*46.0+p.y*9.0,p.y*3.2+t*5.5); vec2 ci=floor(q); float h=hash(ci);\n' +
    '  float fx=fract(q.x); float fy=fract(q.y+h*5.0);\n' +
    '  rain=step(.78,h)*smoothstep(.40,.5,fx)*smoothstep(.60,.5,fx)*smoothstep(0.0,.2,fy)*smoothstep(.75,.35,fy)*storm; }\n';
  if (ink) {
    s +=
      ' vec2 fc=gl_FragCoord.xy;\n' +
      ' float lum=beam*(.75+.7*bs)*(1.0+.6*fd*fz2)+exp(-length(v)*20.0)*1.4+chart*.25+lant*.6+smoothstep(u_moon.z,u_moon.z*.85,md)*2.0+step(.55,glint);\n' +
      ' float white=step(bayer4(fc*.5)+.1,lum);\n' +
      ' float crest=smoothstep(.72,.82,w.x+(n2-.5)*.7)*step(.45,fract((fc.x+fc.y*.35)/11.0));\n' +
      ' white=max(white,step(.5,crest));\n' +
      ' white=max(white,step(.45,foam));\n' +
      ' white=max(white,step(.5,rain));\n' +
      ' gl_FragColor=vec4(vec3(white),1.0);\n';
  } else {
    s +=
      ' vec3 warm=vec3(1.0,.9,.62);\n' +
      ' vec3 col=mix(vec3(.012,.03,.055),vec3(.035,.075,.12),v_uv.y)+vec3(.02,.04,.06)*w.x;\n' +
      ' col+=vec3(.75,.8,.85)*glint*(1.0-fog*.75);\n' +
      ' col+=vec3(.95,.92,.82)*smoothstep(u_moon.z,u_moon.z*.85,md)+vec3(.25,.27,.3)*exp(-md*7.0)*(1.0-fog*.5);\n' +
      ' col+=warm*beam*(.12+1.1*bs+.18*max(w.x,0.0));\n' +
      ' col+=vec3(.45,.55,.6)*foam*.45+warm*chart*.22+vec3(1.0,.72,.32)*lant*.6;\n' +
      ' vec3 fogc=vec3(.09,.105,.13)+warm*(beam*(.55+1.3*fz2)+halo*.9);\n' +
      ' col=mix(col,fogc,fd);\n' +
      ' col+=warm*beam*(.05+.35*fog*fz2)+warm*halo*.55;\n' +
      ' col+=vec3(.55,.62,.7)*rain*(.35+beam*1.5);\n' +
      ' col+=vec3(.25,.28,.35)*storm*step(.993,hash(vec2(floor(t*6.0),3.1)));\n' +
      ' gl_FragColor=vec4(col,1.0);\n';
  }
  return s + '}\n';
}

function glResources(env, g) {
  var gl = env.layers && env.layers.gl;
  if (!gl || !gl.createProgram || !gl.createSurface || !gl.buffer) return null;
  var fw = g.W, fh = g.bodyH;
  var sw = g.ink ? Math.min(1024, fw) : Math.min(512, fw);
  var sh = Math.max(1, Math.min(g.ink ? 1400 : 1024, Math.round(sw * fh / Math.max(1, fw))));
  var key = [g.ink ? 1 : 0, sw, sh].join(':');
  if (_res && _res.key === key) return _res;
  var surface = gl.createSurface(sw, sh);
  if (!surface) return null;
  var program = gl.createProgram(VS, fragmentSource(g.ink));
  if (!program) { env.log('lighthouse: shader did not compile'); return null; }
  var r = { key: key, w: sw, h: sh, ink: g.ink, program: program,
            vertices: gl.createBuffer(new Float32Array([-1, -1, -1, 1, 1, -1, 1, 1])),
            surface: surface.surface, texture: surface.texture, rocks: [], boats: [], repeating: false };
  r.res = gl.uniform(program, 'u_res');
  r.time = gl.uniform(program, 'u_time');
  r.beam = gl.uniform(program, 'u_beam');
  r.env = gl.uniform(program, 'u_env');
  r.moon = gl.uniform(program, 'u_moon');
  for (var i = 0; i < MAX_ROCKS; i++) r.rocks.push(gl.uniform(program, 'u_k' + i));
  for (var j = 0; j < MAX_BOATS; j++) r.boats.push(gl.uniform(program, 'u_b' + j));
  _res = r; _paintSig = null;
  return r;
}

function seaUniforms(s) {
  var g = s.g, asp = g.W / Math.max(1, g.bodyH);
  function P(x, y) { return [x / g.W * asp, 1 - (y - g.top) / g.bodyH]; }
  var lamp = P(g.lampX, g.lampY), mem = rockMem(s), u = {};
  u.beam = [lamp[0], lamp[1], -s.beam, beamHalf(s)];
  u.env = [s.fog, s.storm, beamRange(s) / g.bodyH, asp];
  var m = P(g.W * 0.84, g.top + g.bodyH * 0.075);
  u.moon = [m[0], m[1], g.S * 0.045 / g.bodyH, 0];
  u.rocks = [];
  for (var i = 0; i < MAX_ROCKS; i++) {
    var k = s.rocks[i];
    if (!k) { u.rocks.push([0, 0, 0, 0]); continue; }
    var q = P(k.x, k.y), lit = k.litAt >= 0 ? Math.max(0, 1 - (s.t - k.litAt) / mem) : 0;
    u.rocks.push([q[0], q[1], k.r / g.bodyH, Math.round(lit * 10) / 10]);
  }
  u.boats = [];
  for (var j = 0, n = 0; j < s.boats.length && n < MAX_BOATS; j++) {
    var b = s.boats[j];
    if (b.state !== 'sail') continue;
    var bp = P(b.x, b.y);
    u.boats.push([Math.round(bp[0] * 1000) / 1000, Math.round(bp[1] * 1000) / 1000, s.t - b.litAt < boatMem(s) ? 1 : 0, 1]);
    n++;
  }
  while (u.boats.length < MAX_BOATS) u.boats.push([0, 0, 0, 0]);
  return u;
}

function paintSea(env, s, animate) {
  var r = _res, batch = layerGL(env);
  if (!r || !batch) return false;
  var u = seaUniforms(s);
  u.beam[2] = Math.round(u.beam[2] * 1000) / 1000;
  var sig = JSON.stringify([r.key, animate, u, animate ? 0 : s.turn]);
  if (sig === _paintSig) return false;
  _paintSig = sig;
  batch.target(r.surface).clear(0, 0, 0, 1).use(r.program).bind(r.vertices, 2, 0)
    .uniform(r.res, [r.w, r.h]).uniform(r.beam, u.beam).uniform(r.env, u.env).uniform(r.moon, u.moon);
  for (var i = 0; i < MAX_ROCKS; i++) batch.uniform(r.rocks[i], u.rocks[i]);
  for (var j = 0; j < MAX_BOATS; j++) batch.uniform(r.boats[j], u.boats[j]);
  // VSYNC: the engine refills u_time every frame and re-runs this batch.
  // INK: a frozen clock that moves one notch per turn, one frame.
  if (animate) batch.uniformTime(r.time); else batch.uniform(r.time, [3.0 + s.turn * 0.9]);
  batch.draw(batch.modes.TRIANGLE_STRIP, 0, 4).commit();
  if (batch.repeat) { batch.repeat(!!animate); r.repeating = !!animate; }
  return true;
}

// ---- CPU sea (no appGl) ------------------------------------------------------

function beamPoly(s, ox, oy, half, range) {
  var pts = [ox, oy], n = 10;
  for (var i = 0; i <= n; i++) {
    var a = s.beam - half + 2 * half * i / n;
    pts.push(ox + Math.cos(a) * range, oy + Math.sin(a) * range);
  }
  return pts;
}

var BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

function drawSeaCPU(c, s) {
  var g = s.g, w = g.W, h = g.bodyH, ink = g.ink, R = rng(77 + s.seed);
  var lx = g.lampX, ly = g.lampY - g.top, range = beamRange(s), half = beamHalf(s);
  c.setPaper(false);
  if (ink) {
    c.setColor('#000000'); c.fillRect(0, 0, w, h);
    // moon
    c.setColor('#FFFFFF'); c.fillCircle(w * 0.84, h * 0.075, g.S * 0.045);
    // dashed wave crests
    var nd = Math.round(w * h / 2600);
    for (var i = 0; i < nd; i++) {
      var x = R() * w, y = R() * h, len = 4 + R() * 10;
      c.fillRect(Math.round(x), Math.round(y), Math.round(len), 2);
    }
    // the beam: ordered-dither stipple, dense near the lamp
    var step = 4, ca = Math.cos(s.beam), sa = Math.sin(s.beam), tanH = Math.tan(half);
    var poly = beamPoly(s, lx, ly, half, range), x0 = w, x1 = 0, y0 = h, y1 = 0;
    for (var p = 0; p < poly.length; p += 2) { x0 = Math.min(x0, poly[p]); x1 = Math.max(x1, poly[p]); y0 = Math.min(y0, poly[p + 1]); y1 = Math.max(y1, poly[p + 1]); }
    x0 = Math.max(0, Math.floor(x0 / step) * step); y0 = Math.max(0, Math.floor(y0 / step) * step);
    x1 = Math.min(w, x1); y1 = Math.min(h, y1);
    for (var yy = y0; yy < y1; yy += step) {
      for (var xx = x0; xx < x1; xx += step) {
        var vx = xx - lx, vy = yy - ly, al = vx * ca + vy * sa;
        if (al <= 0) continue;
        var ac = Math.abs(-vx * sa + vy * ca);
        if (ac > al * tanH) continue;
        var lum = Math.exp(-al * 1.4 / range) * (al < range ? 1 : 0) * (1 - 0.5 * ac / (al * tanH)) * 1.25;
        var th = (BAYER[((yy / step) & 3) * 4 + ((xx / step) & 3)] + 0.5) / 16;
        if (lum > th) c.fillRect(xx, yy, step - 1, step - 1);
      }
    }
    c.fillCircle(lx, ly, g.S * 0.06);
    // foam around the rocks
    // foam: a broken ring of dots around each rock
    for (var k = 0; k < s.rocks.length; k++) {
      var rk = s.rocks[k], fr = rk.r * 1.25, nf = Math.max(8, Math.round(fr / 4));
      for (var fi = 0; fi < nf; fi++) {
        if (fi % 3 === 2) continue;
        var fa = fi / nf * Math.PI * 2;
        c.fillRect(Math.round(rk.x + Math.cos(fa) * fr) - 1, Math.round(rk.y - g.top + Math.sin(fa) * fr) - 1, 3, 3);
      }
    }
    c.setLineWidth(2);
    if (s.storm) {
      for (var rn = 0; rn < 90; rn++) { var rx = R() * w, ry = R() * h; c.drawLine(rx, ry, rx - 6, ry + 22); }
    }
    c.setLineWidth(1);
    return;
  }
  // colour
  var bands = 12;
  for (var b = 0; b < bands; b++) {
    var u = b / (bands - 1);
    c.setColor(mixHex('#0B1E31', '#03101C', u));
    c.fillRect(0, Math.floor(h * b / bands), w, Math.ceil(h / bands) + 1);
  }
  c.setAntialias(true);
  c.setColor('#18344E'); c.setLineWidth(2);
  for (var wv = 0; wv < Math.round(w * h / 9000); wv++) {
    var wx = R() * w, wy = R() * h, wl = 8 + R() * 20;
    c.drawLine(wx, wy, wx + wl, wy - wl * 0.15);
  }
  c.setColor('#F2ECD8'); c.fillCircle(w * 0.84, h * 0.075, g.S * 0.045);
  c.setColor('#C8C6B8');
  for (var mr = 0; mr < 26; mr++) {
    var my = h * 0.14 + R() * h * 0.5, mw = (1 - (my / h)) * 26 * R() + 4;
    c.setAlpha(0.35); c.fillRect(Math.round(w * 0.84 + (R() - 0.5) * 40 - mw / 2), Math.round(my), Math.round(mw), 2);
  }
  c.setAlpha(1);
  c.setColor('#3E5D78');
  for (var f = 0; f < s.rocks.length; f++) c.drawCircle(s.rocks[f].x, s.rocks[f].y - g.top, s.rocks[f].r * 1.22);
  if (s.fog > 0.2) {
    // fog banks: long low ellipses, faint
    c.setColor('#7F8C99');
    for (var fg = 0; fg < 10; fg++) {
      c.setAlpha(0.04 + 0.06 * s.fog);
      c.beginPath(); c.ellipse(R() * w, R() * h, g.S * (0.3 + 0.3 * R()), g.S * (0.05 + 0.05 * R()), 0, 0, Math.PI * 2, false); c.fill('nonzero');
    }
    c.setAlpha(1);
  }
  c.setColor('#FFE7A0');
  c.setAlpha(0.16); c.fillPolygon(beamPoly(s, lx, ly, half, range));
  c.setAlpha(0.16); c.fillPolygon(beamPoly(s, lx, ly, half * 0.5, range * 0.75));
  c.setAlpha(0.35); c.fillCircle(lx, ly, g.S * 0.07);
  if (s.storm) {
    c.setColor('#A7B6C6'); c.setAlpha(0.4); c.setLineWidth(1);
    for (var rr = 0; rr < 120; rr++) { var ax = R() * w, ay = R() * h; c.drawLine(ax, ay, ax - 5, ay + 20); }
  }
  c.setAlpha(1); c.setLineWidth(1);
}

function mixHex(a, b, u) {
  var pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16), out = '#';
  for (var sh = 16; sh >= 0; sh -= 8) {
    var v = Math.round(((pa >> sh) & 255) * (1 - u) + ((pb >> sh) & 255) * u);
    out += (v < 16 ? '0' : '') + v.toString(16);
  }
  return out;
}

// ---- cards ---------------------------------------------------------------

function drawRock(c, sz, k, ink) {
  var R = rng(k.seed), pts = [], sh = [], n = 13, cx = sz / 2, cy = sz / 2;
  for (var i = 0; i < n; i++) {
    var a = i / n * Math.PI * 2, rr = k.r * (0.7 + 0.36 * R());
    pts.push(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr);
  }
  // the shadowed lower-right flank: the outline pulled toward that corner
  for (var j = 0; j < pts.length; j += 2) {
    var px = pts[j] - cx, py = pts[j + 1] - cy;
    sh.push(cx + k.r * 0.22 + px * 0.72, cy + k.r * 0.22 + py * 0.72);
  }
  c.setPaper(false); c.setAntialias(true);
  c.setColor(ink ? '#FFFFFF' : '#59626A'); c.fillPolygon(pts);
  if (!ink) { c.setColor('#262C31'); c.fillPolygon(sh); }
  c.setColor(ink ? '#000000' : '#14181B'); c.setLineWidth(Math.max(2, Math.round(k.r / 8)));
  c.strokePolyline(pts, true);
  if (ink) {
    // hatched shadow on the lower-right flank: texture only
    c.setLineWidth(Math.max(2, Math.round(k.r / 12)));
    for (var f = -2; f <= 2; f++) {
      var o = f * k.r * 0.2;
      c.drawLine(cx + k.r * 0.05 + o, cy + k.r * 0.55, cx + k.r * 0.55 + o * 0.4, cy + k.r * 0.05 - o * 0.6);
    }
  }
  c.setLineWidth(1);
}

function drawHalo(c, sz, k, ink) {
  var cx = sz / 2, cy = sz / 2, r = k.r * 1.38;
  c.setPaper(false); c.setAntialias(true);
  if (ink) {
    c.setColor('#FFFFFF'); c.setLineWidth(Math.max(4, Math.round(k.r / 6))); c.drawCircle(cx, cy, r);
    c.setColor('#000000'); c.setLineWidth(2); c.setLineDash([6, 6]); c.drawCircle(cx, cy, r);
    c.setLineDash([]);
  } else {
    c.setColor('#FFD98A'); c.setAlpha(0.18); c.fillCircle(cx, cy, r);
    c.setAlpha(1); c.setLineWidth(Math.max(2, Math.round(k.r / 10))); c.drawCircle(cx, cy, r);
  }
  c.setLineWidth(1); c.setAlpha(1);
}

// A boat drawn pointing right (+x); the card's rotation is its heading.
function drawBoat(c, sz, b, lit, ink, g) {
  var cx = sz / 2, cy = sz / 2, L = g.boatL, Wd = L * 0.42;
  var outline = ink ? '#000000' : '#0A0E12';
  c.setPaper(false); c.setAntialias(true);
  if (b.state === 'wreck') {
    c.setColor(ink ? '#FFFFFF' : '#8E7A62');
    c.fillPolygon([cx - L * 0.45, cy - Wd * 0.2, cx - L * 0.05, cy - Wd * 0.55, cx + L * 0.05, cy - Wd * 0.05, cx - L * 0.35, cy + Wd * 0.3]);
    c.fillPolygon([cx + L * 0.1, cy + Wd * 0.05, cx + L * 0.5, cy - Wd * 0.1, cx + L * 0.35, cy + Wd * 0.45, cx + L * 0.05, cy + Wd * 0.4]);
    c.setColor(outline); c.setLineWidth(2);
    c.strokePolyline([cx - L * 0.45, cy - Wd * 0.2, cx - L * 0.05, cy - Wd * 0.55, cx + L * 0.05, cy - Wd * 0.05, cx - L * 0.35, cy + Wd * 0.3], true);
    c.strokePolyline([cx + L * 0.1, cy + Wd * 0.05, cx + L * 0.5, cy - Wd * 0.1, cx + L * 0.35, cy + Wd * 0.45, cx + L * 0.05, cy + Wd * 0.4], true);
    c.setColor(ink ? '#FFFFFF' : '#C9D4DC');
    for (var d = 0; d < 5; d++) c.fillCircle(cx + Math.cos(d * 1.3) * L * 0.55, cy + Math.sin(d * 1.3) * L * 0.45, Math.max(2, L * 0.04));
    c.setLineWidth(1);
    return;
  }
  if (lit) {
    if (ink) { c.setColor('#FFFFFF'); c.setLineWidth(3); c.setLineDash([5, 4]); c.drawCircle(cx, cy, sz * 0.46); c.setLineDash([]); }
    else { c.setColor('#FFE3A0'); c.setAlpha(0.22); c.fillCircle(cx, cy, sz * 0.47); c.setAlpha(1); }
  }
  // wake
  c.setColor(ink ? '#FFFFFF' : '#9FB8CC'); c.setLineWidth(Math.max(2, Math.round(L / 18)));
  c.drawLine(cx - L * 0.48, cy - Wd * 0.3, cx - L * 0.8, cy - Wd * 0.75);
  c.drawLine(cx - L * 0.48, cy + Wd * 0.3, cx - L * 0.8, cy + Wd * 0.75);
  var hull = [cx + L * 0.5, cy, cx + L * 0.2, cy - Wd / 2, cx - L * 0.42, cy - Wd / 2, cx - L * 0.5, cy - Wd * 0.3,
              cx - L * 0.5, cy + Wd * 0.3, cx - L * 0.42, cy + Wd / 2, cx + L * 0.2, cy + Wd / 2];
  var hc = ['#E8DFCB', '#D8E2EA', '#E9CFC0'][b.kind % 3];
  c.setColor(ink ? '#FFFFFF' : hc); c.fillPolygon(hull);
  c.setColor(outline); c.setLineWidth(Math.max(2, Math.round(L / 16))); c.strokePolyline(hull, true);
  // cabin and lantern
  c.setColor(ink ? '#000000' : ['#7A4E34', '#35566E', '#8A3A2E'][b.kind % 3]);
  c.fillRect(Math.round(cx - L * 0.28), Math.round(cy - Wd * 0.26), Math.round(L * 0.3), Math.round(Wd * 0.52));
  c.setColor(ink ? '#FFFFFF' : (lit ? '#FFE07A' : '#E0A040'));
  c.fillCircle(cx + L * 0.16, cy, Math.max(2.5, Wd * 0.16));
  c.setColor(outline); c.setLineWidth(1); c.drawCircle(cx + L * 0.16, cy, Math.max(2.5, Wd * 0.16));
}

function drawLand(c, g, ink) {
  var dy = g.landY, pts = landPoly(g, dy);
  c.setPaper(false); c.setAntialias(true);
  c.setColor(ink ? '#FFFFFF' : '#1C231D'); c.fillPolygon(pts);
  // shore line: everything but the closing edge along the bottom
  c.setColor(ink ? '#000000' : '#4C5A48'); c.setLineWidth(3);
  c.strokePolyline(pts.slice(0, LAND.length * 2), false);
  // hatching (texture) on ink, grass dots in colour
  var R = rng(5);
  c.setColor(ink ? '#000000' : '#2C3A2A'); c.setLineWidth(2);
  for (var i = 0; i < Math.round(g.W * (g.H - dy) / 3000); i++) {
    var x = R() * g.W, y0 = landTop(g, x) - dy + 10 + R() * (g.H - landTop(g, x) - 14);
    if (x > g.mouth0 - 8 && x < g.mouth1 + 8) continue;
    if (y0 > g.H - dy - 4) continue;
    c.drawLine(x, y0, x + 7, y0 - 5);
  }
  // pier in the harbor
  var px = g.mouth1 - (g.mouth1 - g.mouth0) * 0.15, py = g.top + g.bodyH * 0.925 - dy;
  c.setColor(ink ? '#FFFFFF' : '#6B5540');
  c.fillRect(Math.round(px - 6), Math.round(py), 12, Math.round(g.H - dy - py));
  c.setColor(ink ? '#000000' : '#2A2018'); c.setLineWidth(2);
  c.strokeRect(Math.round(px - 6), Math.round(py), 12, Math.round(g.H - dy - py));
  // the tower: tapered, two bands, a gallery and the lantern room
  var tx = g.towerX, base = g.towerBase - dy, top = g.lampY - dy, bw = g.S * 0.05, tw = g.S * 0.032;
  var body = [tx - bw / 2, base, tx - tw / 2, top + g.towerH * 0.12, tx + tw / 2, top + g.towerH * 0.12, tx + bw / 2, base];
  c.setColor(ink ? '#FFFFFF' : '#EDE7DA'); c.fillPolygon(body);
  c.setColor(ink ? '#000000' : '#B4412F');
  for (var bnd = 0; bnd < 2; bnd++) {
    var f0 = 0.3 + bnd * 0.32, f1 = f0 + 0.14;
    var ya = base - (base - top) * f0, yb = base - (base - top) * f1;
    var wa = bw - (bw - tw) * f0, wb = bw - (bw - tw) * f1;
    c.fillPolygon([tx - wa / 2, ya, tx - wb / 2, yb, tx + wb / 2, yb, tx + wa / 2, ya]);
  }
  c.setColor(ink ? '#000000' : '#0E1210'); c.setLineWidth(2); c.strokePolyline(body, true);
  c.fillRect(Math.round(tx - tw * 0.9), Math.round(top + g.towerH * 0.1), Math.round(tw * 1.8), 3);
  c.setColor(ink ? '#000000' : '#2C2C2C');
  c.fillPolygon([tx - tw * 0.55, top - g.towerH * 0.04, tx, top - g.towerH * 0.16, tx + tw * 0.55, top - g.towerH * 0.04]);
  c.setLineWidth(1);
}

function drawLamp(c, sz, ink) {
  var cx = sz / 2, cy = sz / 2;
  c.setPaper(false); c.setAntialias(true);
  if (ink) {
    c.setColor('#FFFFFF'); c.fillCircle(cx, cy, sz * 0.3);
    c.setColor('#000000'); c.setLineWidth(2); c.drawCircle(cx, cy, sz * 0.3);
    c.fillCircle(cx, cy, sz * 0.1);
  } else {
    c.setColor('#FFE9A8'); c.setAlpha(0.25); c.fillCircle(cx, cy, sz * 0.48);
    c.setAlpha(0.5); c.fillCircle(cx, cy, sz * 0.32);
    c.setAlpha(1); c.setColor('#FFF6D6'); c.fillCircle(cx, cy, sz * 0.18);
  }
  c.setLineWidth(1); c.setAlpha(1);
}

// ---- the tree ------------------------------------------------------------

var CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };

function wrapLines(env, text, maxW, fs) {
  var out = [], paras = String(text).split('\n');
  for (var p = 0; p < paras.length; p++) {
    var words = paras[p].split(' '), line = '';
    for (var i = 0; i < words.length; i++) {
      var tryL = line ? line + ' ' + words[i] : words[i];
      if (line && uiMeasureText(env, tryL, fs).width > maxW) { out.push(line); line = words[i]; }
      else line = tryL;
    }
    out.push(line);
  }
  return out;
}

function overlayText(s) {
  var ink = s.g.ink;
  if (s.phase === 'title') {
    return { title: 'Lighthouse',
             body: ink
               ? 'Boats steer by the rocks your beam lit lately. A lit boat holds its course; a dark one drifts onto the rocks.\nTap toward a boat or rock to turn the beam one step (← → keys too). Each step is one turn.'
               : 'Boats steer by the rocks your beam lit lately. A lit boat holds its course; a dark one drifts onto the rocks.\nTwist two fingers, or drag one around the tower, to sweep the beam.',
             action: 'Tap to light the lamp' };
  }
  var best = s.best || 0;
  return { title: 'Dawn',
           body: s.docked + (s.docked === 1 ? ' boat' : ' boats') + ' docked in ' + s.wave + (s.wave === 1 ? ' wave' : ' waves') + '.\nBest night: ' + best + '.',
           action: 'Tap for a new night' };
}

function tree(env) {
  var s = night(env), g = s.g, animate = layersAnimate(env) && uiTreeMode(env) && !g.ink;
  var now = Date.now();
  if (animate && s.phase === 'play') {
    var dt = Math.min(0.5, (now - s.last) / 1000);
    if (dt >= TICK_MS * 0.7 / 1000) { stepSim(env, s, dt); s.last = now; }
  } else s.last = now;
  if (animate) {
    var fingers = pollTouches(env, s);
    if (fingers > 0) env.timer(POLL_MS);
    else if (s.phase === 'play') env.timer(TICK_MS);
    else env.cancelTimers();
  }
  if (s.phase === 'over' && (env.state.best || 0) < s.docked) env.state.best = s.docked;
  s.best = env.state.best || 0;
  flushSounds(env, s);
  if (animate) logStats(env, s);

  var kids = [];
  kids.push(ui.header(env, 'Lighthouse', { action: { label: 'New', id: 'new' } }));

  var gl = glLive(env) ? glResources(env, g) : null;
  if (gl) {
    kids.push(ui.image(gl.texture, {
      key: 'sea', x: 0, y: g.top, w: g.W, h: g.bodyH, z: 0, hit: 'sea', label: ' ',
      fill: g.ink ? '#000000' : '#06121E', border: g.ink ? '#000000' : '#06121E', transition: CUT
    }).enter({ opacity: 1, scale: 1 }));
  } else {
    var bq = Math.round(s.beam * 180 / Math.PI / 2);
    kids.push(ui.canvas({
      key: 'seaCpu', x: 0, y: g.top, w: g.W, h: g.bodyH, z: 0, hit: 'sea', transition: CUT,
      deps: [g.W, g.bodyH, g.ink, s.seed, s.wave, s.storm, bq, s.phase === 'play'],
      draw: function (c) { drawSeaCPU(c, s); }
    }).enter({ opacity: 1, scale: 1 }));
  }

  var mem = rockMem(s), tick = { duration: Math.round(TICK_MS * 1.15), ease: 'linear', enterScale: 1, exitScale: 1 };
  for (var i = 0; i < s.rocks.length; i++) {
    var k = s.rocks[i], rs = Math.ceil(k.r * 2.3), hs = Math.ceil(k.r * 3.0);
    var age = k.litAt >= 0 ? s.t - k.litAt : 1e9, frac = Math.max(0, 1 - age / mem);
    var hop = g.ink ? (frac > 0 ? 1 : 0) : Math.round(frac * 10) / 10;
    kids.push(ui.canvas({
      key: 'halo' + i, x: k.x - hs / 2, y: k.y - hs / 2, w: hs, h: hs, z: 5, opacity: hop,
      deps: [hs, g.ink], transition: animate ? tick : CUT,
      draw: (function (k, hs) { return function (c) { drawHalo(c, hs, k, g.ink); }; })(k, hs)
    }).enter({ opacity: hop, scale: 1 }));
    var rop = g.ink ? 1 : Math.round((frac > 0 ? 1 : 1 - 0.45 * s.fog) * 100) / 100;
    kids.push(ui.canvas({
      key: 'rock' + i, x: k.x - rs / 2, y: k.y - rs / 2, w: rs, h: rs, z: 10, opacity: rop,
      deps: [rs, k.seed, g.ink], transition: animate ? tick : CUT,
      draw: (function (k, rs) { return function (c) { drawRock(c, rs, k, g.ink); }; })(k, rs)
    }).enter({ opacity: rop, scale: 1 }));
  }

  kids.push(ui.canvas({
    key: 'land', x: 0, y: g.landY, w: g.W, h: g.H - g.landY, z: 15, transition: CUT,
    deps: [g.W, g.H, g.top, g.ink], draw: function (c) { drawLand(c, g, g.ink); }
  }).enter({ opacity: 1, scale: 1 }));
  var ls = Math.round(g.S * 0.09);
  kids.push(ui.canvas({
    key: 'lamp', x: g.lampX - ls / 2, y: g.lampY - ls / 2, w: ls, h: ls, z: 16, transition: CUT,
    deps: [ls, g.ink], draw: function (c) { drawLamp(c, ls, g.ink); }
  }).enter({ opacity: 1, scale: 1 }));

  var bs = Math.round(g.boatL * 1.7);
  for (var j = 0; j < s.boats.length; j++) {
    var b = s.boats[j], lit = b.state === 'sail' && s.t - b.litAt < boatMem(s);
    var bop = b.state === 'wreck' || lit || g.ink ? 1 : Math.round((1 - 0.4 * s.fog) * 100) / 100;
    kids.push(ui.canvas({
      key: 'boat' + b.id, x: b.x - bs / 2, y: b.y - bs / 2, w: bs, h: bs, z: 20 + (b.id % 40),
      rotation: Math.round(b.rot * 10) / 10, opacity: bop,
      deps: [bs, b.kind, b.state, lit, g.ink], transition: animate ? tick : CUT,
      draw: (function (b, lit) { return function (c) { drawBoat(c, bs, b, lit, g.ink, g); }; })(b, lit)
    }).enter({ opacity: 1, scale: animate ? 0.5 : 1 })
      .exit({ duration: animate ? 600 : 0 }));
  }

  // HUD chip
  var fs = FONT.small;
  var hud = 'Docked ' + s.docked + '  ·  Wrecks ' + s.wrecked + '/' + MAX_WRECKS + (s.wave ? '  ·  Wave ' + s.wave : '');
  var hm = uiMeasureText(env, hud, fs), hw = Math.min(g.W - PAD * 2, Math.ceil(hm.width) + PAD * 2), hh = fs + GAP * 2;
  kids.push(ui.text(hud, {
    key: 'hud', x: Math.round((g.W - hw) / 2), y: g.top + GAP, w: hw, h: hh, radius: Math.round(hh / 2),
    fill: '#FFFFFF', border: '#000000', color: '#000000', fontSize: fs, z: 60, transition: CUT
  }).enter({ opacity: 1, scale: 1 }));

  if (s.banner && s.phase === 'play') {
    var bfs = FONT.heading, bt = s.banner.text, bm = uiMeasureText(env, bt, bfs);
    var bw = Math.min(g.W - PAD * 2, Math.ceil(bm.width) + PAD * 3), bh = bfs + GAP * 3;
    kids.push(ui.text(bt, {
      key: 'banner', x: Math.round((g.W - bw) / 2), y: g.top + Math.round(g.bodyH * 0.3), w: bw, h: bh,
      radius: Math.round(bh / 2), fill: '#FFFFFF', border: '#000000', color: '#000000', fontSize: bfs, z: 62,
      transition: animate ? ui.FADE : CUT
    }).enter({ opacity: animate ? 0 : 1, scale: 1 }).exit({ duration: animate ? 400 : 0 }));
  }

  if (s.phase !== 'play') {
    var o = overlayText(s), ow = Math.min(g.W - PAD * 2, Math.max(300, Math.round(g.W * 0.82)));
    var tfs = FONT.heading, bfs2 = FONT.body, lh = Math.round(bfs2 * 1.4);
    var lines = wrapLines(env, o.body, ow - PAD * 2, bfs2);
    var oh = PAD + tfs + GAP * 2 + lines.length * lh + GAP * 2 + FONT.body + PAD * 2;
    var ox = Math.round((g.W - ow) / 2), oy = Math.round(g.top + (g.reefY - g.top) * 0.35);
    kids.push(ui.canvas({
      key: 'card', x: ox, y: oy, w: ow, h: oh, z: 70, hit: 'start', transition: CUT,
      deps: [ow, oh, o.title, o.body, o.action],
      draw: function (c) {
        c.setColor(THEME.bg); c.fillRect(0, 0, ow, oh);
        c.setColor(THEME.ink); c.setLineWidth(RULE); c.strokeRect(1, 1, ow - 2, oh - 2); c.setLineWidth(1);
        c.setFont(tfs); c.setTextAlign('center'); c.fillText(o.title, ow / 2, PAD);
        c.setFont(bfs2); c.setTextAlign('left');
        var y = PAD + tfs + GAP * 2;
        for (var li = 0; li < lines.length; li++) { c.fillText(lines[li], PAD, y); y += lh; }
        y += GAP;
        var bh2 = FONT.body + GAP * 2;
        c.fillRoundRect(PAD, y, ow - PAD * 2, bh2, Math.round(bh2 / 2));
        c.setColor(THEME.bg); c.setTextAlign('center'); c.fillText(o.action, ow / 2, y + GAP);
        c.setTextAlign('left');
      }
    }).enter({ opacity: 1, scale: 1 }).exit({ duration: animate ? 200 : 0 }));
  }
  return ui.zstack({ key: 'lh' }, kids);
}

function logStats(env, s) {
  var now = Date.now();
  if (now - _statsAt < 10000 || !env.layers || !env.layers.stats) return;
  _statsAt = now;
  var st = env.layers.stats() || {};
  env.log('lighthouse: fps=' + st.fps + ' p95Ms=' + st.p95Ms + ' worstMs=' + st.worstMs + ' gpu=' + !!st.gpu +
          ' cadence=' + st.cadence + ' wave=' + s.wave + ' boats=' + s.boats.length + ' sound=' + Sound.status());
}

// ---- input ---------------------------------------------------------------

// Two fingers: the beam turns by the change of the angle between them.
// One finger (no twist this gesture): the beam points at it.
function pollTouches(env, s) {
  var list = typeof env.touches === 'function' ? env.touches() || [] : null;
  if (!list) return fingerDown(env) ? 1 : 0;
  if (list.length >= 2) {
    var a = list[0], b = list[1];
    if (a.id > b.id) { var tmp = a; a = b; b = tmp; }
    var ang = Math.atan2(b.y - a.y, b.x - a.x), ids = a.id + ':' + b.id;
    if (_tw.ids === ids) sweepTo(env, s, s.beam + wrapA(ang - _tw.last));
    _tw.ids = ids; _tw.last = ang; _tw.twisted = true;
  } else {
    _tw.ids = null;
    if (list.length === 1 && !_tw.twisted && list[0].y > s.g.top) pointAt(env, s, list[0].x, list[0].y);
    if (list.length === 0) _tw.twisted = false;
  }
  return list.length;
}

function pointAt(env, s, x, y) {
  var g = s.g;
  if (Math.abs(x - g.lampX) + Math.abs(y - g.lampY) < 6) return;
  sweepTo(env, s, Math.atan2(y - g.lampY, x - g.lampX));
}

function inkStepToward(s, x, y) {
  var g = s.g, unit = Math.PI * 2 / INK_STEPS;
  var target = Math.round(Math.atan2(y - g.lampY, x - g.lampX) / unit);
  var cur = Math.round(s.beam / unit), d = ((target - cur) % INK_STEPS + INK_STEPS) % INK_STEPS;
  if (d === 0) return 0;
  return d <= INK_STEPS / 2 ? 1 : -1;
}

// One INK turn: beam one step (or none), boats one tick.
function inkTurn(env, s, dir) {
  var unit = Math.PI * 2 / INK_STEPS;
  var to = Math.round(s.beam / unit) * unit + dir * unit;
  sweepTo(env, s, to);
  stepSim(env, s, INK_DT);
  s.turn++;
}

function begin(env, s) {
  var ink = s.g.ink;
  s = startNight(env, s);
  s.beam = ink ? -Math.PI / 2 : -Math.PI / 2 + 0.35;
  if (ink) { stepSim(env, s, 0.5); s.turn++; }
  else env.timer(TICK_MS);
  return s;
}

// params.demo = N: start a night and play N sim seconds on autopilot (the
// beam on the dark boat closest to a rock), for testbed renders of a night
// in progress and for timing the GL path.
function demo(env, secs) {
  var s = begin(env, night(env)), ink = s.g.ink, t = 0;
  while (t < secs && s.phase === 'play') {
    var best = null, bd = 1e12;
    for (var i = 0; i < s.boats.length; i++) {
      var b = s.boats[i];
      if (b.state !== 'sail') continue;
      var nr = nearestRock(s, b.x, b.y), sc = (nr ? nr.d : 1e6) + (s.t - b.litAt < boatMem(s) ? 300 : 0);
      if (sc < bd) { bd = sc; best = b; }
    }
    if (ink) { inkTurn(env, s, best ? inkStepToward(s, best.x, best.y) : 0); t += INK_DT; continue; }
    if (best) sweepTo(env, s, Math.atan2(best.y - s.g.lampY, best.x - s.g.lampX));
    stepSim(env, s, 0.2); t += 0.2;
  }
  s.sounds = []; s.last = Date.now();
}

module.exports = {
  init(env) {
    night(env);
    if (env.params && +env.params.demo > 0 && _g.phase === 'title') demo(env, +env.params.demo);
    if (_g.phase === 'play' && !_g.g.ink && layersAnimate(env) && uiTreeMode(env)) env.timer(TICK_MS);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env, ev) {
      if (handleBack(env)) return true;
      var s = night(env), g = s.g, ink = g.ink;
      var hit = env.input.hit || '', key = env.input.key || '', t = env.input.touch || {};
      var txt = String(env.input.text || '').toLowerCase();
      if (hit === 'new') { begin(env, s); return claimed(); }
      var kind = ev && ev.kind;
      var isTap = (hit === 'sea' || hit === 'start') && (!kind || kind === 'tap');
      var left = key === 'ArrowLeft' || key === 'Left' || txt === 'a' || txt === 'j' || txt === 'q';
      var right = key === 'ArrowRight' || key === 'Right' || txt === 'd' || txt === 'l' || txt === 'e';
      var wait = key === ' ' || key === 'Space' || key === 'Enter' || txt === ' ' || txt === 's';
      if (s.phase !== 'play') {
        if (isTap || wait) {
          if (s.phase === 'over' && s.t - (s.overAt || 0) < (ink ? 0 : 0.8)) return true;
          begin(env, s); return claimed();
        }
        if (left || right) return claimed();
        return false;
      }
      if (ink) {
        if (left || right) { inkTurn(env, s, left ? -1 : 1); return claimed(); }
        if (wait) { inkTurn(env, s, 0); return claimed(); }
        if (isTap && t.x != null) { inkTurn(env, s, inkStepToward(s, t.x, t.y)); return claimed(); }
        return false;
      }
      if (left || right) { sweepTo(env, s, s.beam + (left ? -1 : 1) * 12 * Math.PI / 180); return claimed(); }
      // VSYNC touch: a twist (two fingers, env.touches) or one finger pointing.
      var two = typeof env.touches === 'function' ? (env.touches() || []).length >= 2 : false;
      if (two) { pollTouches(env, s); return claimed(); }
      var d = env.input.drag || {};
      if (t.gestureId != null && t.gestureId !== _tw.gid) { _tw.gid = t.gestureId; _tw.twisted = false; }
      if (_tw.twisted) return claimed();
      var px = d.active && d.x != null ? d.x : t.x, py = d.active && d.y != null ? d.y : t.y;
      if (px != null && py != null && py > g.top && (hit === 'sea' || d.active || t.active || t.down)) {
        pointAt(env, s, px, py);
        if (typeof env.touches === 'function') env.timer(POLL_MS);
        return claimed();
      }
      return false;
    });
  },

  layout(env) {
    return uiTreeMode(env) ? tree(env) : null;
  },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) { uiPaintTree(ctx, env, tree(env)); return; }
    var s = night(env), animate = layersAnimate(env) && !s.g.ink;
    if (!_res || !glLive(env)) return;
    var key = ui.layerKey(env, 'sea');
    if (key && !env.layers.useTexture(key, _res.texture)) { _res = null; _paintSig = null; env.timeout(1); return; }
    paintSea(env, s, animate);
  },

  destroy(env) {
    env.cancelTimers();
    if (env.layers && env.layers.gl && env.layers.gl.repeat) env.layers.gl.repeat(false);
    if (_res) _res.repeating = false;
    if (env.layers && env.layers.clear) env.layers.clear();
    uiDropScope(env);
    Sound.stop(env);
    _paintSig = null;
  }
};
