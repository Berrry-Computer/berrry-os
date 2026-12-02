// app.synthwave@full - Synthwave Racer, an endless three-lane runner.
//
// What it demonstrates, layer by layer:
//
//   * The road, the scrolling grid, the mountains and the striped sun are ONE
//     fragment shader (env.layers.gl through layerGL) drawn into a GL surface
//     whose texture is an image node of the retained tree. Its batch binds
//     u_time with uniformTime() and is committed with repeat(true), so the
//     render worker re-runs it every vsync with no JS frame at all. JS commits
//     it again only when the speed changes (gear shifts, start, crash).
//   * The car, barriers, pickups, the score HUD and the cards over the scene
//     are retained layer cards (layout() returns an env.ui tree). Barriers and
//     pickups share one texture per kind (opts.texture), painted once; the
//     sim moves them one row per step and the compositor glides them between
//     steps (a linear transition as long as the step), so JS runs at the sim
//     rate (6-16 Hz) while the picture moves at the panel's.
//   * The only canvas the CPU repaints during a race is the HUD (its deps are
//     the score). Tap the score for the debug card: it counts every canvas
//     paint by kind next to env.layers.stats() (damage, fps, cadence).
//   * The soundtrack is env.midi into the host PCM stream (_music.js); the
//     engine note's pitch bend follows the speed. No SoundFont: silent.
//
// Three hosts:
//   VSYNC (Android LCD, iPad)  real time; GL shader when the host runs app GL
//                              (capabilities.appGl + stats().gpu), otherwise a
//                              static CPU backdrop under the same cards.
//   INK (MP01 e-ink, Kindle)   "photo finish": no clock at all. Each tap or
//                              key is one step of the same simulation, and the
//                              frame it produces is 1-bit (the shader's ink
//                              program thresholds against a Bayer screen; the
//                              Kindle, with no app GL, gets the CPU backdrop
//                              drawn in black and white).
//
// Input: tap left/right half of the road (or drag the car, or swipe), arrow
// keys / A D. Space/Enter starts; on INK, Space/Up/W/the Go button steps
// straight on. M toggles sound.

var Music = require('./_music.js');

var ROOT = 'sw';
var SKY_KEY = 'root/sw/sky';
var NR = 14;            // rows from the car (row 0) to the horizon spawn row
var DZ = 0.6;           // world depth of one row
var LANES = [-1, 0, 1];
var CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };
var STILL_ENTER = { opacity: 1, scale: 1 };

// Neon palette (VSYNC) -- e-ink draws in black and white only.
var NEON = { sky0: '#0D0221', sky1: '#541A6E', sun0: '#FFD319', sun1: '#FF2975',
             grid: '#FF2BD6', cyan: '#2DE2E6', ground: '#0B0221', road: '#12062A',
             body: '#FF2975', cabin: '#7A1FA2', glass: '#1B0B3A', hud: '#0D0221' };

// ---- module state (one singleton) -------------------------------------------
// The live race is module state, not env.state: it changes every step and is
// worth nothing after a restart. env.state keeps best, sound, debug.
var G = null;
var _paints = { backdrop: 0, car: 0, block: 0, orb: 0, hud: 0, card: 0, debug: 0, bar: 0 };
var _gl = null;          // shader resources (handles die with the engine)
var _glSig = '';         // what the last commit drew
var _glCommits = 0;
var _glRepeat = false, _glT0 = 0;
var _phase = { base: 0, tb: 0, speed: 0 };
var _jsFrames = [], _stats = null, _canSound = false, _autoStarted = false;

function newGame() {
  var g = { phase: 'ready', lane: 0, steps: 0, score: 0, gear: 0, obs: [], nextId: 1,
            since: 0, nextAt: 0, crashedAt: 0, hitLane: null, dragGesture: -1 };
  // A poster frame: traffic already on the road, clear of the car's lane
  // and of the card over the middle of the scene.
  g.obs.push({ id: g.nextId++, lane: -1, row: 2, kind: 'block' },
             { id: g.nextId++, lane: 1, row: 1, kind: 'orb' },
             { id: g.nextId++, lane: 1, row: 7, kind: 'block' },
             { id: g.nextId++, lane: 0, row: 10, kind: 'block' });
  return g;
}

function game() { return G || (G = newGame()); }

function speedOf(g) { return 6 + g.gear; }               // rows per second
function kmh(g) { return g.phase === 'run' || g.phase === 'crashed' ? speedOf(g) * 18 : 0; }

function rand(n) { return Math.floor(Math.random() * n); }

// One row of traffic at `row`: one or two barriers (never three: there is
// always a way through) and sometimes a pickup in a free lane.
function spawnRow(g, row) {
  var free = LANES.slice(), r = Math.random();
  var blocks = r < 0.15 ? 0 : r < 0.68 ? 1 : 2;
  for (var i = 0; i < blocks; i++) {
    var lane = free.splice(rand(free.length), 1)[0];
    g.obs.push({ id: g.nextId++, lane: lane, row: row, kind: 'block' });
  }
  if (blocks === 0 || Math.random() < 0.35)
    g.obs.push({ id: g.nextId++, lane: free[rand(free.length)], row: row, kind: 'orb' });
}

// What is at the car's depth in its lane right now: crash or pickup.
function resolveRow0(g) {
  for (var i = g.obs.length - 1; i >= 0; i--) {
    var o = g.obs[i];
    if (o.row !== 0 || o.lane !== g.lane) continue;
    if (o.kind === 'block') { g.phase = 'crashed'; g.hitLane = o.lane; g.crashedAt = Date.now(); return; }
    g.score += 25; g.obs.splice(i, 1);
  }
}

// One step of the simulation. Real time checks what ARRIVED at the car
// during the step (so a late dodge counts), then moves everything a row.
// Photo finish moves first and then checks, so the frame a tap produces
// shows exactly the outcome of that tap.
function step(g, ink) {
  if (!ink) { resolveRow0(g); if (g.phase !== 'run') return; }
  for (var i = g.obs.length - 1; i >= 0; i--) {
    g.obs[i].row--;
    if (g.obs[i].row < -1) g.obs.splice(i, 1);
  }
  g.steps++;
  g.score += ink ? 1 : 1 + g.gear;
  if (++g.since >= 2 + (Math.random() < 0.4 ? 1 : 0)) { spawnRow(g, NR); g.since = 0; }
  if (ink) resolveRow0(g);
  var gear = Math.min(10, Math.floor(g.steps / 30));
  if (gear !== g.gear) g.gear = gear;
}

// ---- geometry ---------------------------------------------------------------
// One projection for the shader, the CPU backdrop and the cards: camera height
// 1, ground at depth z lands f/z below the horizon, lane X lands fx*X/z off
// centre. The car sits at z = 1 (0.92 of the scene), lanes are X = -1, 0, 1,
// the road edges X = +-1.5.
function geom(env) {
  var W = env.w, H = env.h, ink = !animated(env);
  var top = uiHeaderHeight(env);
  var barH = ink ? Math.max(76, FONT.body * 2 + GAP * 3) + GAP * 2 : 0;
  var sh = Math.max(200, H - top - barH);
  var hyF = 0.40, fF = 0.52, fxF = 0.30;
  return {
    W: W, H: H, ink: ink, top: top, barH: barH, sh: sh,
    hyF: hyF, fF: fF, fxF: fxF,
    hy: sh * hyF, f: sh * fF, fx: W * fxF,
    carW: Math.round(W * fxF * 0.78), carH: Math.round(W * fxF * 0.78 * 0.56),
    blkW: Math.round(W * fxF * 0.74), blkH: Math.round(W * fxF * 0.74 * 0.62),
    orbW: Math.round(W * fxF * 0.40)
  };
}

function animated(env) { return !!(env.layers && layersAnimate(env)); }

// Screen centre (widget coordinates) of something `h` tall standing on the
// ground at lane X, depth z, and its scale.
function place(gm, X, z, h) {
  var s = 1 / z;
  return { cx: gm.W / 2 + X * gm.fx * s, cy: gm.top + gm.hy + gm.f * s - h * s / 2, s: s };
}

// ---- the shader -------------------------------------------------------------

function glLive(env) {
  if (!hostSupports(env, 'appGl')) return false;
  var gl = env.layers && env.layers.gl;
  if (!gl || !gl.createProgram || !gl.createSurface || !gl.buffer) return false;
  var st = _stats || (env.layers.stats && env.layers.stats());
  return !!(st && st.gpu);
}

var VS =
  'attribute vec2 a_position;\n' +
  'varying vec2 v_uv;\n' +
  'void main(){ v_uv=a_position*.5+.5; gl_Position=vec4(a_position,0.,1.); }\n';

// Shared head: uniforms, helpers and the projection. sx/sy are 0..1 across
// and DOWN the scene (v_uv.y is up). phase counts rows travelled.
var FS_HEAD =
  'precision highp float;\n' +
  'uniform vec2 u_res;\n' +
  'uniform float u_hy; uniform float u_f; uniform float u_fx; uniform float u_dz;\n' +
  'uniform float u_base; uniform float u_tb; uniform float u_speed; uniform float u_time;\n' +
  'varying vec2 v_uv;\n' +
  'float hash(vec2 p){ return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453); }\n' +
  'float ridge(float x){ float v=.055+.035*sin(x*11.+1.3)+.022*sin(x*27.+.4)+.012*sin(x*63.+2.1);\n' +
  '  return v*(.2+.8*smoothstep(.1,.36,abs(x-.5))); }\n' +
  'float bayer2(vec2 a){ a=floor(a); return fract(a.x*.5+a.y*a.y*.75); }\n' +
  'float bayer4(vec2 a){ return bayer2(.5*a)*.25+bayer2(a); }\n';

var FS_COLOR = FS_HEAD +
  'void main(){\n' +
  ' float sx=v_uv.x, sy=1.-v_uv.y, asp=u_res.x/u_res.y;\n' +
  ' float phase=u_base+(u_time-u_tb)*u_speed;\n' +
  ' vec3 c;\n' +
  ' if(sy<u_hy){\n' +
  '  float k=sy/u_hy;\n' +
  '  c=mix(vec3(.05,.01,.13),vec3(.55,.08,.42),k*k);\n' +
  '  float star=step(.996,hash(floor(v_uv*u_res/3.)))*(1.-k);\n' +
  '  c+=vec3(star*(.6+.4*sin(u_time*3.+hash(floor(v_uv*u_res/3.)+7.)*6.2831)));\n' +
  '  float R=min(.16,.30*asp);\n' +
  '  vec2 sp=vec2((sx-.5)*asp,sy-(u_hy-R*.35));\n' +
  '  float sd=length(sp);\n' +
  '  c+=vec3(1.,.25,.55)*.35*exp(-7.*max(sd-R,0.)/R)*step(R,sd);\n' +
  '  if(sd<R){\n' +
  '   float ky=sp.y/R;\n' +
  '   vec3 sun=mix(vec3(1.,.86,.25),vec3(1.,.18,.52),ky*.5+.5);\n' +
  '   float band=1.;\n' +
  '   float u=ky+.45;\n' +
  '   if(u>0.) band=step(u*.4,fract(u*4.-u_time*.35));\n' +
  '   c=mix(c,sun,band);\n' +
  '  }\n' +
  '  float m=ridge(sx), h=u_hy-sy;\n' +
  '  if(h<m){\n' +
  '   c=mix(vec3(.04,.01,.10),vec3(.16,.04,.28),h/m);\n' +
  '   if(m-h<2./u_res.y) c=vec3(.18,.9,.95);\n' +
  '  }\n' +
  ' } else {\n' +
  '  float dy=max(sy-u_hy,1e-4);\n' +
  '  float z=u_f/dy, X=(sx-.5)*z/u_fx, ax=abs(X);\n' +
  '  float pz=z*z/(u_f*u_res.y), px=z/(u_fx*u_res.x);\n' +
  '  float row=(z-1.)/u_dz+phase;\n' +
  '  float dr=abs(fract(row+.5)-.5)*u_dz;\n' +
  '  float fade=clamp(1.-pz/(u_dz*.3),0.,1.);\n' +
  '  float lz=(1.-smoothstep(pz*.8,pz*1.8,dr))*fade;\n' +
  '  float gx=abs(fract(X/.75+.5)-.5)*.75;\n' +
  '  float lx=(1.-smoothstep(px*.8,px*1.8,gx))*fade*step(1.6,ax);\n' +
  '  vec3 grid=vec3(1.,.17,.84);\n' +
  '  c=vec3(.04,0.,.10)+grid*max(lz,lx);\n' +
  '  if(ax<1.5){\n' +
  '   c=vec3(.07,.02,.16)+grid*lz*.35;\n' +
  '   float dash=step(.5,fract(row*.5));\n' +
  '   c=mix(c,vec3(.92,.9,1.),(1.-smoothstep(px*1.5,px*3.,abs(ax-.5)))*dash*fade);\n' +
  '  }\n' +
  '  c=mix(c,vec3(.18,.9,.95),1.-smoothstep(px*2.,px*4.,abs(ax-1.5)));\n' +
  '  c=mix(c,vec3(.55,.08,.42),exp(-dy*14.));\n' +
  ' }\n' +
  ' gl_FragColor=vec4(c,1.);\n' +
  '}\n';

// The same scene as ink coverage g (0 white .. 1 black), thresholded against
// a 4x4 Bayer screen: 1-bit out, density carries tone. Solid black for what
// carries meaning (sun, road edges, lane dashes, grid), halftone for décor.
var FS_INK = FS_HEAD +
  'void main(){\n' +
  ' float sx=v_uv.x, sy=1.-v_uv.y, asp=u_res.x/u_res.y;\n' +
  ' float phase=u_base+(u_time-u_tb)*u_speed;\n' +
  ' float g=0.;\n' +
  ' if(sy<u_hy){\n' +
  '  float R=min(.16,.30*asp);\n' +
  '  vec2 sp=vec2((sx-.5)*asp,sy-(u_hy-R*.35));\n' +
  '  float sd=length(sp);\n' +
  '  if(sd<R){ float u=sp.y/R+.45; g=u>0.?step(u*.4,fract(u*4.)):1.; }\n' +
  '  float m=ridge(sx), h=u_hy-sy;\n' +
  '  if(h<m) g=(m-h<3./u_res.y)?1.:.42;\n' +
  ' } else {\n' +
  '  float dy=max(sy-u_hy,1e-4);\n' +
  '  float z=u_f/dy, X=(sx-.5)*z/u_fx, ax=abs(X);\n' +
  '  float pz=z*z/(u_f*u_res.y), px=z/(u_fx*u_res.x);\n' +
  '  float row=(z-1.)/u_dz+phase;\n' +
  '  float dr=abs(fract(row+.5)-.5)*u_dz;\n' +
  '  float far=step(u_dz*.25,pz);\n' +
  '  float lz=step(dr,pz*1.5);\n' +
  '  float gx=abs(fract(X/.75+.5)-.5)*.75;\n' +
  '  float lx=step(gx,px*1.5)*step(1.6,ax);\n' +
  '  g=mix(max(lz,lx),.3,far);\n' +
  '  if(ax<1.5){\n' +
  '   g=mix(.16,.3,far);\n' +
  '   float dash=step(.5,fract(row*.5));\n' +
  '   if(abs(ax-.5)<px*3.) g=max(g,dash);\n' +
  '  }\n' +
  '  if(abs(ax-1.5)<px*3.) g=1.;\n' +
  ' }\n' +
  ' float pen=step(bayer4(gl_FragCoord.xy)+.03,g);\n' +
  ' gl_FragColor=vec4(vec3(1.-pen),1.);\n' +
  '}\n';

// Surface at scene resolution (1:1 on the MP01, so the Bayer screen is not
// resampled), capped at 1024 on the long side.
function surfaceSize(gm) {
  var sw = gm.W, sh = gm.sh, k = Math.min(1, 1024 / Math.max(sw, sh));
  return [Math.max(16, Math.round(sw * k)), Math.max(16, Math.round(sh * k))];
}

function shader(env, gm) {
  var gl = env.layers.gl, size = surfaceSize(gm), ink = gm.ink ? 1 : 0;
  var r = _gl;
  if (r && r.ink === ink && r.sw === size[0] && r.sh === size[1]) return r;
  var surface = gl.createSurface(size[0], size[1]);
  if (!surface) return null;
  r = { ink: ink, sw: size[0], sh: size[1],
        program: gl.createProgram(VS, ink ? FS_INK : FS_COLOR),
        vertices: gl.createBuffer(new Float32Array([-1, -1, -1, 1, 1, -1, 1, 1])),
        surface: surface.surface, texture: surface.texture };
  if (!r.program) { env.log('synthwave: shader did not compile'); return null; }
  ['res', 'hy', 'f', 'fx', 'dz', 'base', 'tb', 'speed', 'time'].forEach(function (n) {
    r[n] = gl.uniform(r.program, 'u_' + n);
  });
  _gl = r; _glSig = '';
  return r;
}

// Seconds on the worker's u_time clock: it starts at the first replay after
// repeat(true), which is the next vsync after we switched it on.
function glNow() { return _glRepeat ? (Date.now() - _glT0) / 1000 : 0; }

// Commit the shader batch when what it shows changed. `rows` is the speed in
// rows per second (0 = still); `at` is the phase now (the step count: at a
// step boundary the grid lines sit exactly under the rows the cards are on).
function paintShader(env, gm, rows, at) {
  var r = shader(env, gm), batch = layerGL(env);
  if (!r || !batch) return false;
  var live = !gm.ink && rows > 0;
  var sig = [r.texture, live, rows, gm.ink ? at % 2 : 0].join('|');
  if (sig === _glSig) return true;
  var tb = glNow();
  // Repeat is switched BEFORE the commit: the worker copies a batch into its
  // repeat buffer only if repeat is on when it drains it, and a still batch
  // must not be replaced by the replay of the old one.
  if (batch.repeat) batch.repeat(live);
  if (live && !_glRepeat) { _glRepeat = true; _glT0 = Date.now(); tb = 0; }
  if (!live) _glRepeat = false;
  _phase = { base: at % 2, tb: tb, speed: rows };
  batch.target(r.surface)
    .clear(0, 0, 0, 1)
    .use(r.program)
    .bind(r.vertices, 2, 0)
    .uniform(r.res, [r.sw, r.sh])
    .uniform(r.hy, [gm.hyF])
    .uniform(r.f, [gm.fF])
    .uniform(r.fx, [gm.fxF])
    .uniform(r.dz, [DZ])
    .uniform(r.base, [_phase.base])
    .uniform(r.tb, [tb])
    .uniform(r.speed, [rows]);
  if (live) batch.uniformTime(r.time); else batch.uniform(r.time, [0]);
  batch.draw(batch.modes.TRIANGLE_STRIP, 0, 4).commit();
  // From here the worker re-runs this batch every vsync with a fresh u_time:
  // the road scrolls and the sun's bands roll with no JS. A still scene
  // (INK, a crash) is one commit and no repeat.
  _glSig = sig; _glCommits++;
  return true;
}

// ---- simulation clock (real time) -------------------------------------------
// Runs from layout(): every frame catches the sim up to the wall clock and
// asks for one more frame at the next step. Between steps nothing in JS runs.
function advance(env, gm) {
  var g = game();
  if (gm.ink || g.phase !== 'run') return;
  var now = Date.now(), n = 0;
  while (now >= g.nextAt && g.phase === 'run' && n < 4) {
    var gear = g.gear;
    step(g, false);
    g.nextAt += 1000 / speedOf(g);
    n++;
    if (g.gear !== gear) paintShader(env, gm, speedOf(g), g.steps);
  }
  if (now > g.nextAt + 500) g.nextAt = now + 1000 / speedOf(g);   // a stall: don't sprint
  if (g.phase === 'crashed') { crashed(env, gm); return; }
  if (n && env.state.sound !== false) Music.pump(env, speedOf(g));
  env.timeout(Math.max(1, Math.ceil(g.nextAt - Date.now())));
}

function crashed(env, gm) {
  var g = game();
  if (g.score > (env.state.best || 0)) env.state.best = g.score;
  if (!gm.ink) { Music.crash(env); paintShader(env, gm, 0, g.steps); }
  // The debug card's paint counts lag a frame; the race asks for no more.
  if (env.state.debug) env.timeout(60);
}

function start(env, gm) {
  var g = G = newGame();
  g.phase = 'run';
  g.obs = [];
  spawnRow(g, 8); spawnRow(g, 11);
  if (gm.ink) return;
  g.nextAt = Date.now() + 1000 / speedOf(g);
  paintShader(env, gm, speedOf(g), 0);
  if (env.state.sound !== false) Music.start(env, speedOf(g));
}

// ---- input ------------------------------------------------------------------

function steer(env, gm, d, advanceInk) {
  var g = game();
  if (g.phase !== 'run') return false;
  var lane = Math.max(-1, Math.min(1, g.lane + d));
  var moved = lane !== g.lane;
  g.lane = lane;
  if (gm.ink && advanceInk) { step(g, true); if (g.phase === 'crashed') crashed(env, gm); return true; }
  return moved;
}

function laneAt(gm, x) { return x < gm.W / 3 ? -1 : x > gm.W * 2 / 3 ? 1 : 0; }

function primary(env, gm) {
  var g = game();
  if (g.phase === 'run') return gm.ink ? steer(env, gm, 0, true) : false;
  if (g.phase === 'crashed' && Date.now() - g.crashedAt < 400) return false;
  start(env, gm);
  return true;
}

function toggleSound(env) {
  env.state.sound = env.state.sound === false;
  var g = game();
  if (env.state.sound === false) Music.stop(env);
  else if (g.phase === 'run' && animated(env)) Music.start(env, speedOf(g));
  return true;
}

// ---- drawing: cards ---------------------------------------------------------

function paperOff(c) { if (c.setPaper) c.setPaper(false); }

function drawCar(c, w, h, ink) {
  _paints.car++;
  paperOff(c);
  var body = [w * .03, h * .80, w * .97, h * .80, w * .93, h * .42, w * .07, h * .42];
  var cabin = [w * .20, h * .43, w * .80, h * .43, w * .68, h * .08, w * .32, h * .08];
  var glass = [w * .26, h * .40, w * .74, h * .40, w * .65, h * .14, w * .35, h * .14];
  c.setColor('#000000');
  c.fillRect(Math.round(w * .07), Math.round(h * .70), Math.round(w * .17), Math.round(h * .30));
  c.fillRect(Math.round(w * .76), Math.round(h * .70), Math.round(w * .17), Math.round(h * .30));
  if (ink) {
    c.fillPolygon(body);
    c.fillPolygon(cabin);
    c.setColor('#FFFFFF'); c.fillPolygon(glass);
    c.fillRect(Math.round(w * .12), Math.round(h * .50), Math.round(w * .76), Math.round(h * .12));
    c.setColor('#000000');
    c.fillRect(Math.round(w * .40), Math.round(h * .50), Math.round(w * .20), Math.round(h * .12));
    c.setColor('#FFFFFF');
    c.fillRect(Math.round(w * .10), Math.round(h * .70), Math.round(w * .80), Math.max(2, Math.round(h * .04)));
    return;
  }
  c.setColor(NEON.body); c.fillPolygon(body);
  c.setColor(NEON.cabin); c.fillPolygon(cabin);
  c.setColor(NEON.glass); c.fillPolygon(glass);
  c.setColor(NEON.cyan);
  c.fillRect(Math.round(w * .11), Math.round(h * .50), Math.round(w * .78), Math.round(h * .09));
  c.setColor(NEON.glass);
  c.fillRect(Math.round(w * .40), Math.round(h * .62), Math.round(w * .20), Math.round(h * .08));
  c.fillRect(Math.round(w * .05), Math.round(h * .72), Math.round(w * .90), Math.round(h * .06));
}

function drawBlock(c, w, h, ink) {
  _paints.block++;
  paperOff(c);
  var ph = Math.round(h * .66), lw = Math.max(3, Math.round(w / 40));
  c.setColor(ink ? '#000000' : NEON.cyan);
  c.fillRect(Math.round(w * .12), ph, lw * 2, h - ph);
  c.fillRect(Math.round(w * .88) - lw * 2, ph, lw * 2, h - ph);
  c.setColor(ink ? '#FFFFFF' : NEON.glass);
  c.fillRect(0, 0, w, ph);
  c.clip(0, 0, w, ph);
  c.setColor(ink ? '#000000' : NEON.grid);
  var sw = Math.max(8, Math.round(w / 7));
  for (var x = -ph; x < w + ph; x += sw * 2)
    c.fillPolygon([x, ph, x + sw, ph, x + sw + ph, 0, x + ph, 0]);
  c.unclip();
  c.setColor(ink ? '#000000' : NEON.cyan);
  c.setLineWidth(lw);
  c.strokeRect(Math.floor(lw / 2), Math.floor(lw / 2), w - lw, ph - lw);
  c.setLineWidth(1);
}

function drawOrb(c, w, h, ink) {
  _paints.orb++;
  paperOff(c);
  var cx = w / 2, cy = h / 2, r = w * .46, r2 = w * .2;
  if (!ink) {
    c.setColor(NEON.sun0); c.setAlpha(0.28); c.fillCircle(Math.round(cx), Math.round(cy), Math.round(r));
    c.setAlpha(1);
    c.setColor(NEON.sun0); c.fillPolygon([cx, cy - r * .9, cx + r * .7, cy, cx, cy + r * .9, cx - r * .7, cy]);
    c.setColor('#FFFFFF'); c.fillPolygon([cx, cy - r2, cx + r2 * .7, cy, cx, cy + r2, cx - r2 * .7, cy]);
    return;
  }
  c.setColor('#000000');
  c.fillPolygon([cx, cy - r, cx + r * .75, cy, cx, cy + r, cx - r * .75, cy]);
  c.setColor('#FFFFFF');
  var r1 = r * .62;
  c.fillPolygon([cx, cy - r1, cx + r1 * .75, cy, cx, cy + r1, cx - r1 * .75, cy]);
  c.setColor('#000000');
  c.fillPolygon([cx, cy - r2, cx + r2 * .75, cy, cx, cy + r2, cx - r2 * .75, cy]);
}

// The CPU backdrop: the shader's scene in ctx calls, for hosts without app GL
// (Kindle, the host runner). Static: on VSYNC the cards still move over it.
function drawBackdrop(c, gm) {
  _paints.backdrop++;
  paperOff(c);
  var W = gm.W, sh = gm.sh, hy = Math.round(gm.hy), ink = gm.ink;
  var line = ink ? Math.max(2, RULE) : Math.max(2, Math.round(W / 400));
  c.setColor(ink ? '#FFFFFF' : NEON.sky0); c.fillRect(0, 0, W, sh);
  if (!ink) {                                       // sky bands (LCD only)
    for (var b = 0; b < 8; b++) {
      var k = (b + 1) / 8;
      c.setColor(mixHex(NEON.sky0, NEON.sky1, k * k));
      c.fillRect(0, Math.round(hy * b / 8), W, Math.ceil(hy / 8) + 1);
    }
  }
  // sun: a disc with bands cut out of its lower half
  var R = Math.min(sh * 0.16, W * 0.30), scx = Math.round(W / 2), scy = Math.round(hy - R * 0.35);
  c.setColor(ink ? '#000000' : NEON.sun0);
  c.fillCircle(scx, scy, Math.round(R));
  if (!ink) { c.setColor(NEON.sun1); c.clip(0, scy, W, Math.round(R) + 1); c.fillCircle(scx, scy, Math.round(R)); c.unclip(); }
  c.setColor(ink ? '#FFFFFF' : NEON.sky1);
  // the shader's bands: gaps where fract(4u) < 0.4u, u = ky + 0.45
  for (var s = 1; s <= 6; s++) {
    var u = s / 4, gap = Math.max(3, Math.round(u * 0.1 * R));
    c.fillRect(scx - Math.round(R) - 1, Math.round(scy + (u - 0.45) * R), Math.round(R * 2) + 2, gap);
  }
  // mountains, in front of the sun: the ridge as a polygon, filled
  var pts = [0, hy], step = Math.max(4, Math.round(W / 120)), ridge = [];
  for (var x = 0; x <= W + step; x += step) {
    var ry = Math.round(hy - ridgeAt(Math.min(x, W) / W) * sh);
    pts.push(Math.min(x, W), ry); ridge.push(ry);
  }
  pts.push(W, hy);
  c.setColor(ink ? '#FFFFFF' : '#1A0636'); c.fillPolygon(pts);
  if (ink) {
    // 1-bit halftone: 2px rules every 6px, each column cut at the ridge
    c.setColor('#000000');
    for (var col = 0; col < ridge.length; col++) {
      var x0 = col * step, top = Math.max(ridge[col], col + 1 < ridge.length ? ridge[col + 1] : ridge[col]);
      for (var yy = hy - 3; yy > top + 2; yy -= 6) c.fillRect(x0, yy, step, 2);
    }
  }
  c.setColor(ink ? '#000000' : NEON.cyan);
  c.setLineWidth(line);
  c.strokePolyline(pts.slice(2, pts.length - 2), false);
  // ground
  c.setColor(ink ? '#FFFFFF' : NEON.ground); c.fillRect(0, hy, W, sh - hy);
  var cx = W / 2;
  function px(X, z) { return cx + X * gm.fx / z; }
  function py(z) { return hy + gm.f / z; }
  // road
  c.setColor(ink ? '#FFFFFF' : NEON.road);
  c.fillPolygon([px(-1.5, 40), py(40), px(1.5, 40), py(40), px(1.5, 0.6), py(0.6), px(-1.5, 0.6), py(0.6)]);
  c.setColor(ink ? '#000000' : NEON.grid);
  // cross lines at every row; dropped once they crowd the horizon
  for (var r = 0; r < 60; r++) {
    var z = 1 + (r - 1) * DZ;
    if (z <= 0.3) continue;
    var y = Math.round(py(z));
    if (y > sh) continue;
    if (gm.f / z - gm.f / (z + DZ) < line * 3) break;
    c.fillRect(0, y - Math.floor(line / 2), Math.round(px(-1.5, z)), line);
    c.fillRect(Math.round(px(1.5, z)), y - Math.floor(line / 2), W, line);
  }
  // long lines off the road, converging on the vanishing point
  for (var gx = -12; gx <= 12; gx++) {
    var X = gx * 0.75;
    if (Math.abs(X) < 1.6) continue;
    c.drawLine(Math.round(px(X, 30)), Math.round(py(30)), Math.round(px(X, 0.3)), Math.round(py(0.3)));
  }
  // lane dashes (every other row) and the road edges
  c.setColor(ink ? '#000000' : '#E8E4FF');
  for (var d = 0; d < 30; d += 2) {
    var z0 = 1 + (d - 1) * DZ, z1 = z0 + DZ;
    if (z0 <= 0.3) continue;
    if (gm.f / z0 - gm.f / z1 < 3) break;
    for (var sgn = -1; sgn <= 1; sgn += 2)
      c.fillPolygon([px(0.5 * sgn - 0.03, z0), py(z0), px(0.5 * sgn + 0.03, z0), py(z0),
                     px(0.5 * sgn + 0.03, z1), py(z1), px(0.5 * sgn - 0.03, z1), py(z1)]);
  }
  c.setColor(ink ? '#000000' : NEON.cyan);
  for (var e = -1; e <= 1; e += 2)
    c.fillPolygon([px(1.5 * e - 0.05, 0.6), py(0.6), px(1.5 * e + 0.05, 0.6), py(0.6),
                   px(1.5 * e + 0.05, 40), py(40), px(1.5 * e - 0.05, 40), py(40)]);
  c.setLineWidth(1);
  if (ink) { c.setColor('#000000'); c.fillRect(0, hy - 1, W, 2); }
}

// The mountain profile, in scene heights above the horizon: the shader's
// ridge(), low in the middle so the sun sits in a valley.
function ridgeAt(t) {
  var v = 0.055 + 0.035 * Math.sin(t * 11 + 1.3) + 0.022 * Math.sin(t * 27 + 0.4) + 0.012 * Math.sin(t * 63 + 2.1);
  var e = Math.max(0, Math.min(1, (Math.abs(t - 0.5) - 0.1) / 0.26));
  return v * (0.2 + 0.8 * e * e * (3 - 2 * e));
}

function mixHex(a, b, t) {
  function ch(h, i) { return parseInt(h.substr(1 + i * 2, 2), 16); }
  var out = '#';
  for (var i = 0; i < 3; i++) {
    var v = Math.round(ch(a, i) + (ch(b, i) - ch(a, i)) * t);
    out += (v < 16 ? '0' : '') + v.toString(16);
  }
  return out;
}

// ---- the tree -----------------------------------------------------------------

function hudRect(gm) {
  var h = FONT.small + FONT.heading + GAP * 3;
  return { x: PAD, y: gm.top + PAD, w: gm.W - PAD * 2, h: h };
}

function tree(env) {
  var gm = geom(env), g = game(), ink = gm.ink, s = env.state;
  _stats = env.layers && env.layers.stats ? env.layers.stats() : null;
  var now = Date.now();
  _jsFrames.push(now);
  while (_jsFrames.length && _jsFrames[0] < now - 1000) _jsFrames.shift();
  // params.autostart / params.debug: start racing at once (host-runner
  // checks of the real-time path, which have no way to tap at the right time).
  if (env.params && env.params.autostart && !_autoStarted) { _autoStarted = true; start(env, gm); }
  if (env.params && env.params.debug) s.debug = true;
  advance(env, gm);
  g = game();

  var nodes = [ui.header(env, 'Synthwave', _canSound ? {
    action: { id: 'sound', label: s.sound === false ? 'Sound off' : 'Sound on' }
  } : {})];
  var rowTr = ink ? CUT : { duration: Math.round(1000 / speedOf(g)), ease: 'linear', enterScale: 1, exitScale: 1 };

  // The scene: the shader's texture, or the CPU backdrop.
  var live = env.layers && glLive(env) && shader(env, gm);
  if (live) {
    if (g.phase === 'ready') paintShader(env, gm, ink ? 0 : 2.5, g.steps);
    else if (g.phase === 'run') paintShader(env, gm, ink ? 0 : speedOf(g), g.steps);
    else paintShader(env, gm, 0, g.steps);
    nodes.push(ui.image(_gl.texture, {
      key: 'sky', x: 0, y: gm.top, w: gm.W, h: gm.sh, label: ' ',
      fill: ink ? '#FFFFFF' : '#000000', border: ink ? '#FFFFFF' : '#000000',
      z: 0, transition: CUT
    }).enter(STILL_ENTER));
  } else {
    nodes.push(ui.canvas({
      key: 'backdrop', x: 0, y: gm.top, w: gm.W, h: gm.sh, z: 0,
      deps: [ink, gm.W, gm.sh], transition: CUT,
      draw: function (c) { drawBackdrop(c, gm); }
    }).enter(STILL_ENTER));
  }

  // Traffic: one card per barrier / pickup, sharing one texture per kind.
  for (var i = 0; i < g.obs.length; i++) {
    var o = g.obs[i];
    if (ink && o.row < 0) continue;
    var blk = o.kind === 'block', w = blk ? gm.blkW : gm.orbW, h = blk ? gm.blkH : gm.orbW;
    var z = 1 + o.row * DZ, p = place(gm, o.lane, z, blk ? h : h * 1.6);
    var far = o.row >= NR;
    nodes.push(ui.canvas({
      key: 'o' + o.id, texture: o.kind, x: p.cx - w / 2, y: p.cy - h / 2, w: w, h: h,
      scale: p.s, opacity: far && !ink ? 0.55 : 1, z: 10 + (NR - o.row) * 2,
      deps: [o.kind, ink, w, h], transition: rowTr, exit: { duration: 0 },
      draw: blk ? function (c, e, item) { drawBlock(c, item.w, item.h, ink); }
                : function (c, e, item) { drawOrb(c, item.w, item.h, ink); }
    }).enter({ opacity: o.row >= NR ? 0 : 1, scale: p.s }));
  }

  // The car.
  var cp = place(gm, g.lane, 1, gm.carH);
  nodes.push(ui.canvas({
    key: 'car', x: cp.cx - gm.carW / 2, y: cp.cy - gm.carH / 2, w: gm.carW, h: gm.carH,
    z: 11 + NR * 2, deps: [ink, gm.carW, gm.carH],
    rotation: g.phase === 'crashed' && !ink ? (g.hitLane >= g.lane ? -9 : 9) : 0,
    transition: ink ? CUT : { duration: 110, ease: 'ease', enterScale: 1, exitScale: 1 },
    draw: function (c) { drawCar(c, gm.carW, gm.carH, ink); }
  }).enter(STILL_ENTER));

  // HUD: the one canvas a race repaints (deps = what it shows).
  var hr = hudRect(gm), best = s.best || 0;
  nodes.push(ui.canvas({
    key: 'hud', x: hr.x, y: hr.y, w: hr.w, h: hr.h, z: 100,
    deps: [g.score, kmh(g), best, ink, g.steps * (ink ? 1 : 0), !!s.debug, hr.w],
    transition: CUT,
    draw: function (c) { drawHud(c, gm, hr, g, best, !!s.debug); }
  }).enter(STILL_ENTER));

  if (g.phase !== 'run') {
    var cr = cardRect(gm, g, best, env);
    nodes.push(ui.canvas({
      key: 'card', x: cr.x, y: cr.y, w: cr.w, h: cr.h, z: 110,
      deps: [g.phase, g.score, best, ink, cr.w, cr.h], transition: CUT,
      draw: function (c) { drawCard(c, gm, cr, g, best); }
    }).enter(STILL_ENTER));
  }

  if (s.debug) {
    var lines = debugLines(env, gm, g, !!live);
    var dr = { x: PAD, y: hr.y + hr.h + GAP, w: Math.min(gm.W - PAD * 2, 560),
               h: lines.length * (FONT.small + 6) + GAP * 2 };
    nodes.push(ui.canvas({
      key: 'debug', x: dr.x, y: dr.y, w: dr.w, h: dr.h, z: 120,
      deps: [lines.join('\n'), dr.w], transition: CUT,
      draw: function (c) { drawDebug(c, dr, lines, ink); }
    }).enter(STILL_ENTER));
  }

  if (ink) {
    var by = gm.H - gm.barH;
    nodes.push(ui.canvas({
      key: 'bar', x: 0, y: by, w: gm.W, h: gm.barH, z: 100, origin: 'widget', zones: true,
      deps: [g.phase, gm.W, gm.barH], transition: CUT,
      draw: function (c) { drawBar(c, env, gm, by, g); }
    }).enter(STILL_ENTER));
  }
  return ui.zstack({ key: ROOT }, nodes);
}

// The intro / wreck card's words. Sized from measured text (not FONT.* as
// pixels, not a 620 px cap): on a 420 dpi screen the old fixed card cut every
// line to "...".
function cardText(gm, g, best) {
  var title = g.phase === 'crashed' ? 'WRECKED' : gm.ink ? 'PHOTO FINISH' : 'SYNTHWAVE RACER';
  var msg;
  if (g.phase === 'crashed') msg = ['Score ' + g.score + (g.score >= best && g.score > 0 ? '  ·  new best' : '  ·  best ' + best), 'Tap to race again'];
  else if (gm.ink) msg = ["A paper screen can't show a race,", 'so this one moves when you do:', 'each tap is one step. Dodge the bars.'];
  else msg = ['Dodge the barriers, grab the diamonds.', 'Tap a side or drag to steer.', 'Tap to start'];
  return { title: title, msg: msg };
}

// Lay the card out with measurer M ({font, measure}): wraps each message
// line to the card width, returns {w, h, titleH, lineH, lines}.
function cardLayout(M, gm, g, best) {
  var t = cardText(gm, g, best), maxW = gm.W - PAD * 4;
  M.font(FONT.heading, 'bold');
  var tm = M.measure(t.title), titleH = Math.ceil(tm.height);
  M.font(FONT.body);
  var widest = tm.width, lineH = Math.ceil(M.measure('Mg').height);
  for (var i = 0; i < t.msg.length; i++) widest = Math.max(widest, M.measure(t.msg[i]).width);
  var w = Math.min(maxW, Math.ceil(widest) + PAD * 2);
  var lines = [];
  var mc = M.ctx;
  for (var j = 0; j < t.msg.length; j++) {
    if (M.measure(t.msg[j]).width <= w - PAD * 2) lines.push(t.msg[j]);
    else lines = lines.concat(wrapText(mc, t.msg[j], w - PAD * 2));
  }
  var h = GAP * 3 + titleH + GAP * 2 + lines.length * (lineH + GAP) + GAP * 3;
  return { w: w, h: h, title: t.title, titleH: titleH, lineH: lineH, lines: lines };
}

function cardRect(gm, g, best, env) {
  var L = cardLayout(_uiMeasurer(env), gm, g, best), w = L.w, h = L.h;
  return { x: Math.round((gm.W - w) / 2), y: Math.round(gm.top + gm.sh * 0.52 - h / 2), w: w, h: h };
}

function drawHud(c, gm, hr, g, best, debug) {
  _paints.hud++;
  paperOff(c);
  var ink = gm.ink, w = hr.w, h = hr.h;
  c.setColor(ink ? '#FFFFFF' : NEON.hud);
  if (!ink) c.setAlpha(0.82);
  c.fillRoundRect(0, 0, w, h, 12);
  c.setAlpha(1);
  c.setColor(ink ? '#000000' : NEON.cyan);
  c.setLineWidth(RULE);
  c.strokeRect(1, 1, w - 2, h - 2);
  c.setLineWidth(1);
  var fg = ink ? '#000000' : '#FFFFFF';
  c.setColor(ink ? '#000000' : NEON.grid);
  c.setFont(FONT.small, 'bold');
  c.fillText(debug ? 'SCORE  (tap: hide debug)' : 'SCORE', GAP * 2, GAP);
  c.setColor(fg);
  c.setFont(FONT.heading, 'bold');
  c.fillText(String(g.score), GAP * 2, GAP * 2 + FONT.small);
  var right = ink ? 'STEP ' + g.steps : kmh(g) + ' km/h';
  c.setFont(FONT.heading, 'bold');
  var rm = c.measureText(right);
  c.fillText(right, w - GAP * 2 - rm.width, GAP * 2 + FONT.small);
  c.setColor(ink ? '#000000' : NEON.grid);
  c.setFont(FONT.small, 'bold');
  var b = (ink ? 'PHOTO FINISH · ' : '') + 'BEST ' + best;
  var bm = c.measureText(b);
  c.fillText(b, w - GAP * 2 - bm.width, GAP);
}

function drawCard(c, gm, cr, g, best) {
  _paints.card++;
  paperOff(c);
  var ink = gm.ink, w = cr.w, h = cr.h;
  c.setColor(ink ? '#FFFFFF' : NEON.hud);
  if (!ink) c.setAlpha(0.9);
  c.fillRoundRect(0, 0, w, h, 16);
  c.setAlpha(1);
  c.setColor(ink ? '#000000' : NEON.grid);
  c.setLineWidth(RULE * 2);
  c.strokeRect(2, 2, w - 4, h - 4);
  c.setLineWidth(1);
  var M = { font: function (s, f) { c.setFont(s, f); }, measure: function (t) { return c.measureText(t); } };
  M.ctx = c;
  var L = cardLayout(M, gm, g, best);
  var y = GAP * 3, fg = ink ? '#000000' : '#FFFFFF';
  c.setColor(ink ? '#000000' : NEON.sun0);
  c.setFont(FONT.heading, 'bold');
  centerText(c, truncateText(c, L.title, w - PAD * 2), y, w);
  y += L.titleH + GAP * 2;
  c.setColor(fg);
  c.setFont(FONT.body);
  for (var i = 0; i < L.lines.length; i++) {
    centerText(c, truncateText(c, L.lines[i], w - PAD * 2), y, w);
    y += L.lineH + GAP;
  }
}

function drawDebug(c, dr, lines, ink) {
  _paints.debug++;
  paperOff(c);
  c.setColor(ink ? '#FFFFFF' : '#000000');
  if (!ink) c.setAlpha(0.8);
  c.fillRect(0, 0, dr.w, dr.h);
  c.setAlpha(1);
  c.setColor(ink ? '#000000' : NEON.cyan);
  c.setLineWidth(RULE);
  c.strokeRect(1, 1, dr.w - 2, dr.h - 2);
  c.setLineWidth(1);
  c.setColor(ink ? '#000000' : '#FFFFFF');
  c.setFont(FONT.small, 'mono');
  for (var i = 0; i < lines.length; i++)
    c.fillText(truncateText(c, lines[i], dr.w - GAP * 2), GAP, GAP + i * (FONT.small + 6));
}

function debugLines(env, gm, g, live) {
  var st = _stats || {}, d = st.damage;
  var p = _paints;
  return [
    'cadence ' + (st.cadence || (gm.ink ? 'ink' : 'vsync')) + '  gpu ' + (st.gpu ? 'yes' : 'no') +
      (st.compositor ? '  ' + st.compositor : ''),
    live ? 'scene: GL shader, ' + _glCommits + ' commits, repeat ' + (_glRepeat ? 'on' : 'off')
         : 'scene: CPU backdrop (no app GL)',
    'CPU paints: hud ' + p.hud + '  car ' + p.car + '  barrier ' + p.block + '  gem ' + p.orb,
    '  backdrop ' + p.backdrop + '  card ' + p.card + '  debug ' + p.debug + (gm.ink ? '  buttons ' + p.bar : ''),
    'damage ' + (d ? d.x + ',' + d.y + ' ' + d.w + 'x' + d.h : 'none') + '  layers ' + (st.count || 0),
    'compositor ' + Math.round(st.fps || 0) + ' fps  JS ' + _jsFrames.length + ' frames/s',
    'music: ' + (env.state.sound === false ? 'muted' : Music.status(env))
  ];
}

function drawBar(c, env, gm, by, g) {
  _paints.bar++;
  c.setColor('#FFFFFF'); c.fillRect(0, by, gm.W, gm.barH);
  c.setColor('#000000'); c.fillRect(0, by, gm.W, RULE);
  var bh = gm.barH - GAP * 3, bw = Math.floor((gm.W - PAD * 2 - GAP * 2) / 3), y = by + GAP * 2;
  var run = g.phase === 'run';
  drawButton(c, env, '← Left', PAD, y, bw, bh, 'btn_left', { size: FONT.body });
  drawButton(c, env, run ? 'Go ↑' : 'Start', PAD + bw + GAP, y, bw, bh, 'btn_go', { filled: true, size: FONT.body });
  drawButton(c, env, 'Right →', PAD + (bw + GAP) * 2, y, bw, bh, 'btn_right', { size: FONT.body });
}

// ---- widget -------------------------------------------------------------------

module.exports = {
  name: 'app.synthwave',

  init: function (env) {
    initState(env, { best: 0, sound: true, debug: false });
    _canSound = Music.possible(env);
  },

  onInput: function (events, env) {
    var gm = geom(env);
    return eachInputEvent(env, events, function (env, ev) {
      if (handleBack(env)) return true;
      var g = game(), kind = ev && ev.kind, hit = env.input.hit;
      var key = env.input.key || '', txt = String(env.input.text || '').toLowerCase();
      if (key) {
        if (key === 'ArrowLeft' || txt === 'a') return g.phase === 'run' ? steer(env, gm, -1, true) || true : false;
        if (key === 'ArrowRight' || txt === 'd') return g.phase === 'run' ? steer(env, gm, 1, true) || true : false;
        if (key === 'Enter' || key === ' ' || key === 'Space' || txt === ' ' ||
            (gm.ink && (key === 'ArrowUp' || txt === 'w'))) return primary(env, gm);
        if (txt === 'm' && _canSound) return toggleSound(env);
        return false;
      }
      // Drag: the car follows the finger by thirds of the screen (real time).
      if (kind === 'drag' && !gm.ink && g.phase === 'run') {
        var dr = env.input.drag || {}, t = env.input.touch || {};
        if (dr.x == null) return false;
        g.dragGesture = t.gestureId;
        var lane = laneAt(gm, dr.x);
        if (lane === g.lane) return false;
        g.lane = lane;
        return true;
      }
      if (kind === 'swipe') {
        var sw = env.input.swipe || {}, tt = env.input.touch || {};
        if (tt.gestureId != null && tt.gestureId === g.dragGesture) return false;
        if (sw.dir === 'left') return steer(env, gm, -1, true);
        if (sw.dir === 'right') return steer(env, gm, 1, true);
        return false;
      }
      // A press / cancel names the zone under the finger too: act on taps only.
      if (!hit || (kind && kind !== 'tap' && kind !== 'hold')) return false;
      if (hit === 'sound') return toggleSound(env);
      if (hit === 'hud') { env.state.debug = !env.state.debug; return true; }
      if (hit === 'btn_left') return g.phase === 'run' ? steer(env, gm, -1, true) || true : primary(env, gm);
      if (hit === 'btn_right') return g.phase === 'run' ? steer(env, gm, 1, true) || true : primary(env, gm);
      if (hit === 'btn_go' || hit === 'start') return primary(env, gm);
      if (hit === 'steer_l') return steer(env, gm, -1, true);
      if (hit === 'steer_r') return steer(env, gm, 1, true);
      return false;
    });
  },

  layout: function (env) { return uiTreeMode(env) ? tree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#000000');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, tree(env));
    // Zones on the base, under the cards (cards carry no hit of their own,
    // so taps fall through to these): the road halves, the HUD, start.
    var gm = geom(env), g = game(), hr = hudRect(gm);
    if (g.phase === 'run') {
      env.hitZone(0, gm.top, Math.floor(gm.W / 2), gm.sh, 'steer_l');
      env.hitZone(Math.floor(gm.W / 2), gm.top, gm.W - Math.floor(gm.W / 2), gm.sh, 'steer_r');
    } else {
      env.hitZone(0, gm.top, gm.W, gm.sh, 'start');
    }
    env.hitZone(hr.x, hr.y, hr.w, hr.h, 'hud');
    // The shader's texture is bound by the tree; a dead bind means the GL
    // resources died with an engine (a reload): rebuild them next frame.
    if (_gl && uiTreeMode(env) && env.layers.present && env.layers.present(SKY_KEY) &&
        !env.layers.useTexture(SKY_KEY, _gl.texture)) {
      _gl = null; _glSig = ''; env.timeout(1);
    }
  },

  destroy: function (env) {
    var gl = env.layers && env.layers.gl;
    if (gl && gl.repeat && _glRepeat) gl.repeat(false);
    _glRepeat = false; _glSig = '';
    Music.stop(env);
    if (G && G.phase === 'run') G.phase = 'ready';
    if (typeof uiDropScope === 'function') uiDropScope(env);
  }
};
