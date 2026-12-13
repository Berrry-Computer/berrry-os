// app.tidepool@full - Tide Garden, a calm tide-pool garden.
//
// Draw in the water and it answers: a finger leaves a wake (a trail of ripple
// sources) and a current (a few flow jets). Fish ride the currents and dart
// from strong waves, the crab hides under a rock, anemones close, snails tuck
// in, food drifts downstream, at night plankton glow where you stir. Feeding a
// fish earns a pearl (once per fish per 90 s); grown plants offer one pearl
// each on a real-time clock. Pearls buy seeds from the Garden tray (kelp,
// anemone, coral); plants grow over real time, also while the app is closed.
// The tide (a 24-minute cycle) moves the water line and bares the tall rock;
// the light follows the local clock (day / dusk / night / dawn); a starfish
// crosses the pool once every 90 minutes.
//
// Controls: tap water = ripple; drag in water = wake + current; tap fish =
// feed it (pearl); tap crab / snail = it hides; tap a pearl or its plant =
// collect; hold a plant = uproot; Garden (header) = tray: Feed, Kelp 3,
// Anemone 4, Coral 5 pearls, then tap the sand to plant. Back closes the tray
// or cancels planting before it leaves.
//
// What it shows off: an app GL shader painting the water (caustics, a
// refraction shimmer, 24 ripple/wake sources, 4 current jets, tide line,
// day/night, additive plankton glow) into ONE retained layer, with ordinary
// retained cards (fish, rocks, plants, crab, snails, starfish, food, pearls)
// riding above it, and layer hit routing deciding which of them a tap belongs
// to: a creature card takes its own tap, anything else falls through to the
// water layer under it.
//
// Three hosts, one tree:
//   VSYNC + appGl (Android LCD, iPad, web gl=1): the shader batch repeats
//     every vsync on the engine's clock (uniformTime), so water, wakes and
//     plankton move with no JS. A drag re-commits the batch from onInput (new
//     sources) and asks for a layout at most every 100 ms. Cards glide on
//     their transitions; a 250 ms tick while currents or food are live, 1 s
//     when calm, picks new targets, drifts food and moves the tide.
//   INK + appGl (MP01): the 1-bit ink program (halftone caustics, solid ring
//     lines, black plankton specks, streaked currents) is drawn once per
//     interaction with a frozen clock; a drag draws nothing until the finger
//     lifts, then one frame shows its whole wake. A 60 s tick moves tide,
//     growth, the starfish and lets fish eat, one frame only if something
//     changed (tide in 8 px steps).
//   No appGl (Kindle, host runner, web gl=0): the water is a CPU canvas
//     (caustic net, sand stipple, ring ripples, wake rings, current dashes,
//     plankton dots); everything else is the same tree.
//
// Water sources are analytic (uniform vec4 arrays: x, y, start, amplitude),
// not a simulated height field, so the app GL command set (CLEAR,
// USE_PROGRAM, BIND_BUFFER, UNIFORM1/2/4, DRAW) is enough. With texture
// sampling a ping-pong height field could replace rip(): stamp s.src as
// impulses into it each commit and keep everything else (sources, currents
// and creature reactions are already decoupled from how the water is drawn).
//
// No rotated cards: a rotated layer costs the CPU compositor (web, software
// hosts) a per-pixel inverse map; kelp leans with the current by repainting
// its card at one of five lean steps instead.
//
// Feature detection only: hostSupports(env, 'appGl'), env.layers.gl,
// env.layers.stats().gpu, layersAnimate(env), isEinkSlow(env) for the palette.
// env.params.hour / env.params.tide pin the clock for previews (testbed).

// ---- constants -------------------------------------------------------------

var STATE_V = 2;
var MAX_SRC = 24;             // ripple / wake sources in the shader
var MAX_FLOW = 4;             // current jets in the shader
var MAX_CURRENTS = 6;
var TAP_LIFE = 5, WAKE_LIFE = 3;   // seconds a source lives in the shader
var FOOD_LIFE = 9000;         // ms a pellet stays before it fades
var CURRENT_LIFE = 7000;      // ms a current takes to die down
var TIDE_MS = 24 * 60 * 1000; // one tide cycle
var STAR_MS = 90 * 60 * 1000; // the starfish crosses the pool and back
var FEED_PEARL_MS = 90 * 1000;
var MAX_PLANTS = 12;
var SEEDS = {
  kelp:    { label: 'Kelp',    cost: 3, growMs: 20 * 60000, yieldMs: 20 * 60000 },
  anemone: { label: 'Anemone', cost: 4, growMs: 10 * 60000, yieldMs: 15 * 60000 },
  coral:   { label: 'Coral',   cost: 5, growMs: 60 * 60000, yieldMs: 12 * 60000 }
};
var SEED_ORDER = ['kelp', 'anemone', 'coral'];
var _t0 = Date.now();
var _sim = null;              // module scope: positions are not worth a save
var _res = null;              // GL handles (die with the JS context)
var _paintSig = null;         // what the last committed batch drew
var _gen = 1;

function jsSec() { return (Date.now() - _t0) / 1000; }

function rng(seed) {
  var s = seed >>> 0 || 1;
  return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
function hash01(n) { return rng(n * 2654435761 + 7)(); }

function geom(env) {
  var W = env.w, H = env.h, top = uiHeaderHeight(env);
  var bodyH = Math.max(1, H - top);
  var L = Math.round(clamp(W * 0.17, 64, 240));     // fish length
  var sandH = Math.round(bodyH * 0.14);
  return { W: W, H: H, top: top, bodyH: bodyH, L: L, sandTop: H - sandH, sandH: sandH,
           ink: isEinkSlow(env) };
}

// ---- clock: tide and daylight ------------------------------------------------

function tideOf(env, now) {
  var p = env.params || {};
  if (p.tide != null && p.tide !== '' && isFinite(+p.tide)) return clamp(+p.tide, 0, 1);
  return 0.5 + 0.5 * Math.cos(2 * Math.PI * (now % TIDE_MS) / TIDE_MS);
}
function tideRising(now) { return (now % TIDE_MS) > TIDE_MS / 2; }

function hourOf(env, now) {
  var p = env.params || {};
  if (p.hour != null && p.hour !== '' && isFinite(+p.hour)) return ((+p.hour % 24) + 24) % 24;
  var d = new Date(now);
  return d.getHours() + d.getMinutes() / 60;
}
// 0 = day (7-18 h), 1 = night (20-5 h), ramps at dusk and dawn.
function nightOf(h) {
  if (h >= 7 && h <= 18) return 0;
  if (h > 18 && h < 20) return (h - 18) / 2;
  if (h >= 5 && h < 7) return 1 - (h - 5) / 2;
  return 1;
}
function dayWord(h) {
  return h >= 7 && h <= 18 ? 'Day' : h > 18 && h < 20 ? 'Dusk' : h >= 5 && h < 7 ? 'Dawn' : 'Night';
}

// Water line: 3% of the body under the header at high tide, 40% at low
// (low enough to bare the top of the tall rock).
function surfaceY(g, tide) { return g.top + g.bodyH * (0.03 + 0.37 * (1 - tide)); }

// Card colours darken toward a night blue in three steps (repainted only when
// the step changes); the ink palette never changes.
var _tintCache = {};
function tc(look, hex) {
  if (look.ink || !look.nq) return hex;
  var key = hex + look.nq;
  if (_tintCache[key]) return _tintCache[key];
  var k = [0, 0.32, 0.55][look.nq], n = [0x14, 0x22, 0x3A];
  var out = '#';
  for (var i = 0; i < 3; i++) {
    var v = parseInt(hex.substr(1 + i * 2, 2), 16);
    v = Math.round(v + (n[i] - v) * k);
    out += (v < 16 ? '0' : '') + v.toString(16);
  }
  return (_tintCache[key] = out.toUpperCase());
}

// ---- the garden (persisted) ------------------------------------------------

// v1 (Tide Pool) kept only {fed}. v2 adds pearls, plants, per-fish feed
// times, the stir counter. A v1 save keeps its feed count and gets the old
// pool's kelp, grown, plus one anemone.
function garden(env) {
  var st = env.state;
  if (st.v === STATE_V) return st;
  var now = Date.now();
  if (!st.v) {
    var grown = function (k, x, id) {
      return { id: id, k: k, x: x, at: now - SEEDS[k].growMs, last: now - SEEDS[k].yieldMs / 2 };
    };
    st.fed = st.fed || 0;
    st.pearls = 6;
    st.plants = [grown('kelp', 0.18, 1), grown('kelp', 0.27, 2), grown('anemone', 0.45, 3),
                 grown('kelp', 0.54, 4), grown('kelp', 0.74, 5)];
    st.nextId = 6;
    st.fishFed = {};
    st.stirs = 0;
  }
  st.v = STATE_V;
  return st;
}

function growth(p, now) { var sd = SEEDS[p.k]; return sd ? clamp((now - p.at) / sd.growMs, 0, 1) : 1; }
function pearlReady(p, now) { var sd = SEEDS[p.k]; return !!sd && growth(p, now) >= 1 && now - p.last >= sd.yieldMs; }

// ---- scene (module scope) --------------------------------------------------

var FISH_KINDS = [
  { name: 'clownfish', body: '#F28A2E', fin: '#D0661A', stripe: '#FFFFFF' },
  { name: 'tang',      body: '#2E6FD8', fin: '#173E86', stripe: '#F2D14B' },
  { name: 'sunfish',   body: '#F2CF3A', fin: '#C9A21E', stripe: null },
  { name: 'koi',       body: '#F5F2EA', fin: '#E0563A', stripe: '#E0563A' },
  { name: 'tetra',     body: '#6FC9D8', fin: '#D8455A', stripe: '#D8455A' }
];

function swimBox(s) {
  var g = s.g, L = g.L, sy = s.surfY != null ? s.surfY : g.top;
  var y0 = Math.max(g.top + L * 0.55, sy + L * 0.45);
  return { x0: L * 0.65, x1: g.W - L * 0.65, y0: y0, y1: Math.max(y0 + L * 0.1, g.sandTop - L * 0.45) };
}

function initSim(env) {
  var g = geom(env), R = rng(7), L = g.L;
  var s = { key: [g.W, g.H, g.top].join('x'), g: g, fish: [], rocks: [], snails: [],
            food: [], src: [], currents: [], waves: [], anem: {}, rnd: rng(1234),
            mode: null, toast: null, gest: null, quick: false, lastLayout: 0, lastWander: 0,
            surfY: surfaceY(g, tideOf(env, Date.now())) };
  var box = swimBox(s);
  var n = g.W * g.bodyH > 900000 ? 5 : 4;
  for (var i = 0; i < n; i++) {
    s.fish.push({
      id: i, kind: i % FISH_KINDS.length,
      x: Math.round(box.x0 + (box.x1 - box.x0) * ((i + 0.5) / n)),
      y: Math.round(box.y0 + (box.y1 - box.y0) * (0.15 + 0.7 * R())),
      dir: i % 2 ? -1 : 1, dur: 0, until: 0, arrive: 0, speed: g.W * (0.10 + 0.08 * R()),
      size: 0.8 + 0.35 * R()
    });
  }
  // Rocks sit on the sand line; [2] is the tall one the low tide bares.
  var rocks = [[0.08, 1.25, 0.62], [0.36, 0.8, 0.62], [0.63, 1.2, 0.62], [0.89, 1.3, 0]];
  for (var r = 0; r < rocks.length; r++) {
    var tall = !rocks[r][2], rw = Math.round(tall ? Math.max(L * rocks[r][1], g.bodyH * 0.12) : L * rocks[r][1]);
    var rh = tall ? Math.round(g.bodyH * 0.64) : Math.round(rw * rocks[r][2]);
    var above = tall ? rh - g.sandH * 0.5 : rh * 0.55;
    s.rocks.push({ x: Math.round(g.W * rocks[r][0] - rw / 2), y: g.sandTop - Math.round(above), w: rw, h: rh,
                   seed: 31 + r * 17, tall: tall });
  }
  var cw = Math.round(L * 1.05), ch = Math.round(L * 0.62);
  s.crab = { x: Math.round(g.W * 0.48), y: g.H - Math.round(g.sandH * 0.5) - Math.round(ch / 2),
             homeY: g.H - Math.round(g.sandH * 0.5) - Math.round(ch / 2),
             w: cw, h: ch, dir: 1, dur: 0, until: 0, snap: false, hide: -1, hideUntil: 0 };
  var sw = Math.round(L * 0.55), sh = Math.round(L * 0.38);
  var snailX = [0.30, 0.80];
  for (var k = 0; k < snailX.length; k++) {
    s.snails.push({ id: k, x: Math.round(g.W * snailX[k]), y: g.sandTop + Math.round(g.sandH * 0.62) - sh,
                    w: sw, h: sh, dir: k ? -1 : 1, dur: 0, until: 0, tuckUntil: 0 });
  }
  return s;
}

function sim(env) {
  var g = geom(env), key = [g.W, g.H, g.top].join('x');
  if (!_sim || _sim.key !== key || _sim.g.ink !== g.ink) _sim = initSim(env);
  _sim.g = g;
  return _sim;
}

// ---- water field: sources, currents, waves -------------------------------

// Source start times live on the clock the shader sees. While the batch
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

function addSource(env, s, x, y, amp, animate) {
  // INK draws one frozen frame: start the source a beat in the past so its
  // rings have left the point and read as a ripple, not a dot.
  var t = rippleNow(env) - (animate ? 0 : (amp > 0.75 ? 0.6 : 0.4));
  s.src.push({ x: x, y: y, t: t, amp: amp, id: _gen++ });
  while (s.src.length > MAX_SRC) s.src.shift();
}

// A disturbance creatures react to (ms clock); str 1 = a tap, >1 a fast drag.
function addWave(s, x, y, str, now) {
  s.waves.push({ x: x, y: y, str: str, t: now });
  while (s.waves.length > 16) s.waves.shift();
}
function waveNear(s, x, y, r, since, now) {
  for (var i = s.waves.length - 1; i >= 0; i--) {
    var w = s.waves[i];
    if (now - w.t > since) break;
    var dx = w.x - x, dy = w.y - y;
    if (dx * dx + dy * dy < r * r) return w;
  }
  return null;
}

function flowAt(s, x, y, now) {
  var vx = 0, vy = 0, R = s.g.L * 2.2, R2 = R * R;
  for (var i = 0; i < s.currents.length; i++) {
    var c = s.currents[i], age = now - c.born;
    if (age > CURRENT_LIFE) continue;
    var dx = x - c.x, dy = y - c.y, k = (1 - age / CURRENT_LIFE) * Math.exp(-(dx * dx + dy * dy) / R2);
    vx += c.vx * k; vy += c.vy * k;
  }
  return { x: vx, y: vy };
}
function currentsLive(s, now) {
  for (var i = 0; i < s.currents.length; i++) if (now - s.currents[i].born < CURRENT_LIFE) return true;
  return false;
}

// The 4 strongest currents as the shader sees them (p space: x and y in
// body heights, y up; velocity in heights per second), decayed to now.
function shaderFlows(s, now) {
  var g = s.g, out = [];
  for (var i = 0; i < s.currents.length; i++) {
    var c = s.currents[i], age = now - c.born;
    if (age > CURRENT_LIFE) continue;
    var k = 1 - age / CURRENT_LIFE;
    out.push({ k: k * Math.sqrt(c.vx * c.vx + c.vy * c.vy),
               v: [c.x / g.bodyH, 1 - (c.y - g.top) / g.bodyH, c.vx * k / g.bodyH, -c.vy * k / g.bodyH] });
  }
  out.sort(function (a, b) { return b.k - a.k; });
  return out.slice(0, MAX_FLOW).map(function (f) {
    return f.v.map(function (v) { return Math.round(v * 50) / 50; });
  });
}

// ---- creatures -------------------------------------------------------------

function moveFish(s, f, tx, ty, now, durMs, pause) {
  var box = swimBox(s);
  tx = Math.round(clamp(tx, box.x0, box.x1)); ty = Math.round(clamp(ty, box.y0, box.y1));
  if (Math.abs(tx - f.x) > 4) f.dir = tx > f.x ? 1 : -1;
  var dist = Math.sqrt((tx - f.x) * (tx - f.x) + (ty - f.y) * (ty - f.y));
  f.dur = Math.round(durMs != null ? durMs : clamp(dist / f.speed * 1000, 700, 4200));
  f.x = tx; f.y = ty;
  f.arrive = now + f.dur;
  f.until = f.arrive + (pause != null ? pause : 250 + s.rnd() * 1200);
}

function scatterFrom(s, x, y, r, now) {
  var r2 = r * r;
  for (var i = 0; i < s.fish.length; i++) {
    var f = s.fish[i], dx = f.x - x, dy = f.y - y, d2 = dx * dx + dy * dy;
    if (d2 < r2) {
      var d = Math.sqrt(d2) || 1;
      moveFish(s, f, f.x + dx / d * s.g.L * 1.4, f.y + dy / d * s.g.L * 0.8, now, 420, 900);
    }
  }
}

function hideCrab(s, now) {
  var c = s.crab, best = -1, bd = 1e12;
  for (var i = 0; i < s.rocks.length; i++) {
    var rk = s.rocks[i];
    if (rk.tall || rk.w < c.w * 1.1) continue;
    var d = Math.abs(rk.x + rk.w / 2 - c.x);
    if (d < bd) { bd = d; best = i; }
  }
  if (best < 0) return;
  var r = s.rocks[best], nx = Math.round(r.x + r.w / 2);
  c.dir = nx >= c.x ? 1 : -1;
  c.dur = c.hide === best ? 0 : Math.round(clamp(Math.abs(nx - c.x) / (s.g.W * 0.5) * 1000, 250, 900));
  c.x = nx; c.y = r.y + r.h - c.h; c.hide = best; c.snap = false;
  c.hideUntil = now + 6000 + s.rnd() * 3000; c.until = c.hideUntil;
}

// Something disturbed the water at (x, y): everyone nearby reacts.
function disturb(env, s, x, y, str, now) {
  addWave(s, x, y, str, now);
  var L = s.g.L;
  if (str >= 1) scatterFrom(s, x, y, L * (str > 1.5 ? 1.8 : 1.5), now);
  var c = s.crab;
  if (str >= 1 && Math.abs(c.x - x) < L * 1.8 && Math.abs(c.y + c.h / 2 - y) < L * 2.4) hideCrab(s, now);
  for (var i = 0; i < s.snails.length; i++) {
    var sn = s.snails[i];
    if (Math.abs(sn.x - x) < L * 1.3 && Math.abs(sn.y - y) < L * 1.8) sn.tuckUntil = now + 5000;
  }
  var st = env.state;
  for (var j = 0; j < (st.plants || []).length; j++) {
    var p = st.plants[j];
    if (p.k !== 'anemone') continue;
    var px = p.x * s.g.W, py = s.g.sandTop - L * 0.4;
    if (Math.abs(px - x) < L * 1.5 && Math.abs(py - y) < L * 2.2) s.anem[p.id] = now + 4000;
  }
}

function nearestFood(s, f, now) {
  var best = null, bd = 1e12;
  for (var i = 0; i < s.food.length; i++) {
    var p = s.food[i];
    if (now - p.born > FOOD_LIFE - 800) continue;
    var py = p.sink ? p.ty : p.y;
    var d = (p.x - f.x) * (p.x - f.x) + (py - f.y) * (py - f.y);
    if (d < bd && d < s.g.W * s.g.W * 0.3) { bd = d; best = { x: p.x, y: py }; }
  }
  return best;
}

function burstFood(env, s, x, y, n, now, animate) {
  var R = s.rnd, g = s.g, sz = Math.max(8, Math.round(g.W * 0.016)), box = swimBox(s);
  for (var i = 0; i < n; i++) {
    var a = (i / n) * Math.PI * 2 + R();
    var px = Math.round(clamp(x + Math.cos(a) * g.L * 0.35 * (0.5 + R()), sz, g.W - sz));
    var py = Math.round(clamp(y + Math.sin(a) * g.L * 0.2, box.y0 - g.L * 0.3, g.sandTop - sz));
    var ty = Math.round(clamp(py + g.L * (0.6 + R() * 1.2), box.y0 - g.L * 0.3, g.sandTop - sz * 2));
    s.food.push({ id: _gen++, x: px, y: py, ty: ty, sz: sz, born: now, drift: now,
                  sink: animate ? 0 : 1, dur: Math.round(1500 + R() * 900) });
  }
  while (s.food.length > 24) s.food.shift();
  // First frame seeds the pellets where they burst; the next one drops them.
  if (animate) s.quick = true;
}

// Called from layout(): advance whatever is due. `animate` (VSYNC) moves
// things on their own; on INK a 60 s tick may let fish wander once.
function step(env, s, now, animate) {
  var g = s.g, L = g.L, st = env.state;
  for (var i = s.food.length - 1; i >= 0; i--)
    if (now - s.food[i].born > FOOD_LIFE) s.food.splice(i, 1);
  var t = rippleNow(env);
  for (var j = s.src.length - 1; j >= 0; j--) {
    var life = s.src[j].amp > 0.75 ? TAP_LIFE : WAKE_LIFE;
    if (t - s.src[j].t > life + 0.7 || t < s.src[j].t - 1) s.src.splice(j, 1);
  }
  for (var c0 = s.currents.length - 1; c0 >= 0; c0--)
    if (now - s.currents[c0].born > CURRENT_LIFE) s.currents.splice(c0, 1);

  // Food drifts with the current (and sinks on its first declared frame).
  for (var fi = 0; fi < s.food.length; fi++) {
    var fd = s.food[fi];
    if (animate && fd.declared && !fd.sink) fd.sink = 1;
    var dt = Math.min(2, (now - fd.drift) / 1000);
    fd.drift = now;
    if (dt <= 0) continue;
    var fl = flowAt(s, fd.x, fd.sink ? fd.ty : fd.y, now);
    if (fl.x || fl.y) {
      fd.x = Math.round(clamp(fd.x + fl.x * dt * 0.8, fd.sz, g.W - fd.sz));
      fd.ty = Math.round(clamp(fd.ty + fl.y * dt * 0.5, swimBox(s).y0 - L * 0.3, g.sandTop - fd.sz * 2));
    }
  }

  // Fish: eat what they reached, keep under the water line, then wander,
  // chase food, or ride a current.
  var box = swimBox(s), wander = animate || now - s.lastWander > 50000;
  if (!animate && wander) s.lastWander = now;
  for (var k = 0; k < s.fish.length; k++) {
    var f = s.fish[k];
    if (now >= f.arrive) {
      for (var p = s.food.length - 1; p >= 0; p--) {
        var pe = s.food[p], py = pe.sink ? pe.ty : pe.y;
        if (Math.abs(pe.x - f.x) < L * 0.5 && Math.abs(py - f.y) < L * 0.4) s.food.splice(p, 1);
      }
    }
    if (f.y < box.y0 - 1 || f.y > box.y1 + 1) { moveFish(s, f, f.x, f.y, now, animate ? 1200 : 0); continue; }
    if (!wander || now < f.until) continue;
    var bait = nearestFood(s, f, now), cur = flowAt(s, f.x, f.y, now);
    var cs = Math.sqrt(cur.x * cur.x + cur.y * cur.y);
    if (bait) moveFish(s, f, bait.x, bait.y, now, null, 200);
    else if (cs > g.W * 0.12) moveFish(s, f, f.x + cur.x * 1.4, f.y + cur.y * 1.4, now, 1100, 150);
    else moveFish(s, f, box.x0 + (box.x1 - box.x0) * s.rnd(), f.y + (s.rnd() - 0.5) * L * 1.6, now);
  }

  // Crab: out of hiding once the water has been calm a while.
  var c = s.crab;
  if (c.hide >= 0) {
    if (now >= c.hideUntil && !waveNear(s, c.x, c.y, L * 2.5, 3000, now)) {
      var nx = clamp(c.x + (s.rnd() < 0.5 ? -1 : 1) * L * (0.8 + s.rnd() * 0.6), c.w / 2, g.W - c.w / 2);
      c.dir = nx >= c.x ? 1 : -1; c.dur = animate ? 900 : 0; c.x = Math.round(nx); c.y = c.homeY;
      c.hide = -1; c.until = now + c.dur + 2500;
    }
  } else if (animate && now >= c.until) {
    var cx = clamp(c.x + (s.rnd() < 0.5 ? -1 : 1) * L * (0.6 + s.rnd()), c.w / 2, g.W - c.w / 2);
    c.dir = cx >= c.x ? 1 : -1; c.dur = Math.round(Math.abs(cx - c.x) / (g.W * 0.12) * 1000);
    c.x = Math.round(cx); c.snap = false; c.until = now + c.dur + 1500 + s.rnd() * 3000;
  }

  // Snails: a slow crawl along the sand, turning at the edges.
  if (animate) {
    for (var q = 0; q < s.snails.length; q++) {
      var sn = s.snails[q];
      if (now < sn.until || now < sn.tuckUntil) continue;
      if (s.rnd() < 0.2) sn.dir = -sn.dir;
      var tx = sn.x + sn.dir * L * 0.35;
      if (tx < sn.w || tx > g.W - sn.w) { sn.dir = -sn.dir; tx = sn.x + sn.dir * L * 0.35; }
      sn.x = Math.round(tx); sn.dur = 9000; sn.until = now + 9000;
    }
  }
  return st;
}

// The starfish's place is a function of the clock, so it has moved on when
// you come back. INK quantizes it to tenth-of-a-fish steps (fewer frames).
function starPos(s, now, ink) {
  var g = s.g, u = 0.5 + 0.42 * Math.sin(2 * Math.PI * (now % STAR_MS) / STAR_MS);
  var sz = Math.round(g.L * 0.55), x = u * g.W - sz / 2;
  if (ink) x = Math.round(x / (g.L * 0.1)) * g.L * 0.1;
  return { x: Math.round(x), y: g.H - Math.round(g.sandH * 0.42) - Math.round(sz / 2), w: sz, h: sz };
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
    'uniform vec2 u_res; uniform float u_time; uniform vec2 u_ct;\n' +
    // x sand line, y water line (uv, from the bottom), z night 0..1
    'uniform vec4 u_scene;\n' +
    'uniform vec4 u_src[' + MAX_SRC + '];\n' +    // x, y (p space), start, amp (1 tap, .5 wake)
    'uniform vec4 u_flow[' + MAX_FLOW + '];\n' +  // x, y, vx, vy (heights, heights/s)
    'varying vec2 v_uv;\n' +
    // sin-free hash (Hoskins): no banding from sin() of large arguments
    'float hash(vec2 v){ vec3 p3=fract(vec3(v.xyx)*.1031); p3+=dot(p3,p3.yzx+33.33); return fract((p3.x+p3.y)*p3.z); }\n' +
    // One source: a ring front spreading at .32 heights/s, a damped wave
    // packet around it. Returns the refraction push; adds the crest height
    // and the plankton glow (a soft spot at the source plus the ring).
    'vec2 rip(vec4 r, vec2 p, float t, inout float crest, inout float glow){\n' +
    ' float life=r.w>.75?' + TAP_LIFE.toFixed(1) + ':' + WAKE_LIFE.toFixed(1) + ';\n' +
    ' float age=t-r.z;\n' +
    ' if(r.w<=0.0||age<0.0||age>life) return vec2(0.0);\n' +
    ' vec2 d=p-r.xy; float dist=length(d);\n' +
    ' float x=dist-age*.32;\n' +
    ' float fade=1.0-age/life;\n' +
    ' float amp=exp(-x*x*90.0)*fade*r.w;\n' +
    ' float wave=sin(x*70.0)*amp;\n' +
    ' crest+=wave;\n' +
    ' glow+=r.w*fade*(exp(-dist*dist*300.0)*1.4+abs(wave)*.12);\n' +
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
    ' float night=u_scene.z;\n' +
    ' vec2 p=vec2(v_uv.x*u_res.x/u_res.y,v_uv.y);\n' +
    ' float crest=0.0, glow=0.0; vec2 off=vec2(0.0);\n' +
    ' for(int i=0;i<' + MAX_SRC + ';i++) off+=rip(u_src[i],p,t,crest,glow);\n' +
    // currents: bend the caustics downstream, streaks that travel with them
    ' vec2 fl=vec2(0.0);\n' +
    ' for(int j=0;j<' + MAX_FLOW + ';j++){ vec2 d=p-u_flow[j].xy; fl+=u_flow[j].zw*exp(-dot(d,d)*22.0); }\n' +
    ' float flen=length(fl), streak=0.0;\n' +
    ' if(flen>.01){ vec2 fd=fl/flen;\n' +
    '  float st=sin(dot(p,fd)*95.0-ct*8.0+sin(dot(p,vec2(-fd.y,fd.x))*31.0)*1.6);\n' +
    '  streak=smoothstep(.55,1.0,st)*min(flen*1.6,1.0); }\n' +
    // refraction shimmer: a small travelling wobble of the lookup
    ' vec2 sh=vec2(sin(p.y*23.0+ct*1.7)+sin(p.x*17.0-ct*1.3),cos(p.x*19.0+ct*1.1)+sin(p.y*29.0-ct*1.9))*.0025;\n' +
    ' vec2 q=p+sh+off+fl*.04;\n' +
    ' float light=clamp(caustic(q*1.3,ct*.5)*.7+caustic(q*2.1+3.7,ct*.37+1.0)*.35,0.0,1.0);\n' +
    ' float sand=1.0-smoothstep(u_scene.x-.012,u_scene.x+.012,v_uv.y+.008*sin(q.x*14.0)+off.y);\n' +
    // the water line, nudged by the crests that reach it
    ' float sy=u_scene.y+.006*sin(p.x*22.0+ct*1.4)+crest*.006;\n' +
    ' float air=step(sy,v_uv.y);\n' +
    // plankton: twinkling specks lit by the stir, a few drifting on their own
    ' float tw=hash(floor(gl_FragCoord.xy)+floor(t*4.0)*17.0);\n' +
    ' float plank=min(glow,1.0)*(.12+.9*step(.8,tw))+step(.9985,hash(floor(q*vec2(277.0,263.0))+vec2(floor(t*.7)*3.1,0.0)))*.6;\n' +
    ' plank*=night*(1.0-air)*(1.0-sand*.7);\n';
  var body = ink
    ? ' vec2 fc=gl_FragCoord.xy;\n' +
      ' float scr=.5+.25*sin((fc.x+fc.y)*.7)+.25*sin((fc.x-fc.y)*.7);\n' +
      ' float g=light*mix(.8,.45,night)*(1.0-sand);\n' +
      ' float pen=step(scr,g);\n' +
      ' pen=max(pen,step(.42,abs(crest)));\n' +
      ' pen=max(pen,step(.5,streak)*step(.5,fract(dot(fc,vec2(.11,.07)))));\n' +
      ' float n=fract(sin(dot(floor(fc/3.0),vec2(12.9898,78.233)))*43758.5453);\n' +
      ' pen=max(pen,sand*step(.88,n));\n' +
      ' pen=max(pen,step(.45,plank)*step(.5,hash(floor(fc/2.0))));\n' +
      ' float edge=abs(v_uv.y+.008*sin(q.x*14.0)-u_scene.x);\n' +
      ' pen=max(pen,step(edge,1.5/u_res.y));\n' +
      ' pen*=1.0-air;\n' +
      ' pen=max(pen,step(abs(v_uv.y-sy),1.5/u_res.y));\n' +
      ' pen=max(pen,air*night*step(.997,hash(floor(fc/2.0))));\n' +
      ' gl_FragColor=vec4(vec3(1.0-pen),1.0);\n'
    : ' vec3 deep=mix(vec3(.04,.30,.42),vec3(.01,.06,.13),night);\n' +
      ' vec3 shallow=mix(vec3(.16,.58,.68),vec3(.03,.15,.24),night);\n' +
      ' vec3 sandc=mix(vec3(.84,.76,.56),vec3(.22,.22,.26),night);\n' +
      ' float lt=light*mix(1.0,.28,night);\n' +
      ' vec3 base=mix(deep,shallow,clamp(v_uv.y*.7+.15,0.0,1.0));\n' +
      ' base=mix(base,sandc*(.85+.15*lt),sand);\n' +
      ' vec3 col=base+vec3(.75,.95,1.0)*lt*mix(.55,.35,sand)+vec3(crest*mix(.16,.08,night));\n' +
      ' col+=vec3(.70,.92,1.0)*streak*mix(.22,.10,night);\n' +
      ' vec3 sky=mix(mix(vec3(.78,.89,.92),vec3(.93,.96,.97),v_uv.y),mix(vec3(.06,.08,.17),vec3(.02,.03,.08),v_uv.y),night);\n' +
      ' sky+=vec3(night*step(.997,hash(floor(gl_FragCoord.xy/2.0))));\n' +
      ' col=mix(col,sky,air);\n' +
      ' col=mix(col,mix(vec3(1.0),vec3(.55,.65,.8),night),(1.0-smoothstep(0.0,2.0/u_res.y,abs(v_uv.y-sy)))*.85);\n' +
      ' col+=vec3(.25,1.0,.75)*plank;\n' +      // additive glow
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
            surface: surface.surface, texture: surface.texture, src: [], flow: [], repeating: false };
  r.res = gl.uniform(program, 'u_res');
  r.time = gl.uniform(program, 'u_time');
  r.ct = gl.uniform(program, 'u_ct');
  r.scene = gl.uniform(program, 'u_scene');
  for (var i = 0; i < MAX_SRC; i++) r.src.push(gl.uniform(program, 'u_src[' + i + ']'));
  for (var j = 0; j < MAX_FLOW; j++) r.flow.push(gl.uniform(program, 'u_flow[' + j + ']'));
  _res = r; _paintSig = null;
  return r;
}

function sceneUniform(s, look) {
  var g = s.g;
  return [g.sandH / g.bodyH, 1 - (s.surfY - g.top) / g.bodyH, look.night, 0];
}

function paintWater(env, s, animate, look) {
  var r = _res, batch = layerGL(env);
  if (!r || !batch) return false;
  var g = s.g, now = Date.now(), flows = shaderFlows(s, now), scene = sceneUniform(s, look);
  var sig = JSON.stringify([r.key, animate, s.src.map(function (p) { return p.id; }), flows,
                            scene.map(function (v) { return Math.round(v * 1000); })]);
  if (sig === _paintSig) return false;
  _paintSig = sig;
  batch.target(r.surface).clear(0, 0, 0, 1).use(r.program).bind(r.vertices, 2, 0)
    .uniform(r.res, [r.w, r.h])
    .uniform(r.ct, animate ? [1, 0] : [0, 9.0])
    .uniform(r.scene, scene);
  for (var i = 0; i < MAX_SRC; i++) {
    var p = s.src[i];
    batch.uniform(r.src[i], p
      ? [p.x / g.bodyH, 1 - (p.y - g.top) / g.bodyH, p.t, p.amp]
      : [0, 0, -100, 0]);
  }
  for (var j = 0; j < MAX_FLOW; j++) batch.uniform(r.flow[j], flows[j] || [0, 0, 0, 0]);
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

function drawFish(c, w, h, f, look) {
  var k = FISH_KINDS[f.kind], d = f.dir, ink = look.ink;
  function X(x) { return d > 0 ? x : w - x; }
  var bx = w * 0.56, by = h * 0.5, rx = w * 0.34, ry = h * 0.30;
  var lw = Math.max(2, Math.round(h / 18));
  c.setAntialias(true);
  var tail = [X(w * 0.24), by, X(w * 0.04), by - h * 0.28, X(w * 0.10), by, X(w * 0.04), by + h * 0.28];
  c.setColor(ink ? '#000000' : tc(look, k.fin)); c.fillPolygon(tail);
  c.fillPolygon([X(bx - rx * 0.4), by - ry * 0.8, X(bx + rx * 0.1), by - ry * 1.55, X(bx + rx * 0.45), by - ry * 0.8]);
  c.fillPolygon([X(bx - rx * 0.1), by + ry * 0.8, X(bx + rx * 0.15), by + ry * 1.35, X(bx + rx * 0.4), by + ry * 0.8]);
  ellipsePath(c, X(bx), by, rx, ry);
  c.setColor(ink ? '#FFFFFF' : tc(look, k.body)); c.fill('nonzero');
  if (k.stripe || ink) {
    c.save(); c.clip(Math.round(X(bx) - rx), Math.round(by - ry), Math.round(rx * 2), Math.round(ry * 2));
    c.setColor(ink ? '#000000' : tc(look, k.stripe));
    var sw = Math.max(3, Math.round(rx * (ink ? 0.10 : 0.14)));
    for (var s = -1; s <= 0; s++) {
      var sx = X(bx + s * rx * 0.48) - sw / 2;
      c.beginPath(); c.ellipse(sx + sw / 2, by, sw / 2, ry * (s === 0 ? 0.98 : 0.8), 0, 0, Math.PI * 2, false); c.fill('nonzero');
    }
    c.unclip(); c.restore();
  }
  c.setColor(THEME.ink); c.setLineWidth(lw);
  ellipsePath(c, X(bx), by, rx, ry); c.stroke();
  var er = Math.max(3, ry * 0.22);
  c.setColor(THEME.bg); c.fillCircle(X(bx + rx * 0.62), by - ry * 0.25, er);
  c.setColor(THEME.ink); c.drawCircle(X(bx + rx * 0.62), by - ry * 0.25, er);
  c.fillCircle(X(bx + rx * 0.66), by - ry * 0.25, Math.max(2, er * 0.5));
  c.setLineWidth(1);
}

// wetY: the water line in card coordinates (rock above it is dry, lighter).
function drawRock(c, w, h, seed, look, wetY, tall) {
  var R = rng(seed), pts = [], n = 11, ink = look.ink, i;
  if (tall) {
    // a stack: two leaning sides under a rounded crown
    var side = 6, top = h * 0.16;
    for (i = 0; i <= side; i++) { var t = i / side; pts.push(w * (0.05 + 0.13 * t + (R() - 0.5) * 0.05), h - (h - top) * t); }
    for (i = 1; i < 8; i++) { var a0 = Math.PI + i / 8 * Math.PI; pts.push(w * 0.5 + Math.cos(a0) * w * 0.32, top + Math.sin(a0) * top * 0.9); }
    for (i = side; i >= 0; i--) { var t2 = i / side; pts.push(w * (0.95 - 0.13 * t2 + (R() - 0.5) * 0.05), h - (h - top) * t2); }
  } else {
    for (i = 0; i < n; i++) {
      var a = Math.PI + (i / (n - 1)) * Math.PI;
      var rr = 0.82 + 0.18 * R();
      pts.push(w / 2 + Math.cos(a) * w * 0.48 * rr, h * 0.97 + Math.sin(a) * h * 0.95 * rr);
    }
  }
  c.setAntialias(true);
  c.setColor(ink ? '#FFFFFF' : tc(look, '#7D7A72')); c.fillPolygon(pts);
  if (wetY > 0 && wetY < h) {
    // the bared part: dry stone and a few barnacles
    c.save(); c.clip(0, 0, w, Math.round(wetY));
    c.setColor(ink ? '#FFFFFF' : tc(look, '#B5AFA3')); c.fillPolygon(pts);
    c.unclip(); c.restore();
    c.setColor(THEME.ink); c.setLineWidth(2);
    var bR = rng(seed + 3);
    for (var b = 0; b < 7; b++) {
      var bx = w * (0.3 + 0.4 * bR()), by = Math.max(h * 0.12, wetY * (0.3 + 0.6 * bR()));
      c.drawCircle(bx, by, Math.max(3, w * 0.025));
    }
  }
  c.setColor(THEME.ink); c.setLineWidth(Math.max(2, Math.round(Math.min(w, h) / 22)));
  c.strokePolyline(pts, true);
  c.setColor(ink ? '#000000' : tc(look, '#5E5B55'));
  if (tall) {
    // strata: a few ledges across the stack
    c.setLineWidth(Math.max(2, Math.round(w / 60)));
    for (var sl = 1; sl <= 4; sl++) {
      var ly = h * (0.2 + sl * 0.16), lx = w * (0.2 + 0.1 * R());
      c.drawLine(lx, ly, lx + w * (0.25 + 0.2 * R()), ly + h * 0.015);
    }
  }
  var dots = Math.min(tall ? 50 : 80, Math.round(w * h / 1400));
  for (var d = 0; d < dots; d++) {
    var dx = w * (0.18 + 0.64 * R()), dy = h * (tall ? 0.2 + 0.75 * R() : 0.35 + 0.55 * R()), dr = Math.max(1.5, Math.min(w, h) * 0.025);
    c.fillCircle(dx, dy, dr);
  }
  c.setLineWidth(1);
}

// Three wavy blades from one holdfast; `lean` -2..2 bends the tips with the
// current.
function drawKelp(c, w, h, seed, look, lean) {
  var R = rng(seed), n = 14, mid = w / 2, ink = look.ink;
  c.setAntialias(true);
  var blades = [[1.0, -0.10, 0.15], [0.72, 0.18, 0.13], [0.55, -0.26, 0.11]];
  for (var b = blades.length - 1; b >= 0; b--) {
    var len = blades[b][0] * (0.9 + 0.1 * R()), lv = blades[b][1] * w, wid = blades[b][2] * w;
    var left = [], right = [], rib = [];
    for (var i = 0; i <= n; i++) {
      var t = i / n, y = h - t * h * len;
      var x = mid + lv * t + Math.sin(t * 5 + seed + b) * w * 0.10 * t + lean * w * 0.11 * t * t;
      var half = Math.max(1, wid * Math.pow(Math.sin(Math.PI * Math.min(0.98, t * 0.92 + 0.06)), 0.7));
      left.push(x - half, y); right.unshift(x + half, y); rib.push(x, y);
    }
    var blade = left.concat(right);
    c.setColor(ink ? '#FFFFFF' : tc(look, b ? '#58A85F' : '#3E8A4C')); c.fillPolygon(blade);
    c.setColor(THEME.ink); c.setLineWidth(Math.max(2, Math.round(w / 30)));
    c.strokePolyline(blade, true);
    c.setLineWidth(Math.max(1, Math.round(w / 64)));
    c.strokePolyline(rib.slice(0, rib.length - 4), false);
  }
  c.setLineWidth(1);
}

function drawAnemone(c, w, h, open, look) {
  var ink = look.ink, cx = w / 2, lw = Math.max(2, Math.round(w / 26));
  var colBody = ink ? '#FFFFFF' : tc(look, '#C2507A'), colTip = ink ? '#FFFFFF' : tc(look, '#F29BB8');
  c.setAntialias(true);
  var stemTop = h * (open ? 0.55 : 0.45), sw = w * 0.22;
  var stem = [cx - sw, h, cx - sw * 0.8, stemTop, cx + sw * 0.8, stemTop, cx + sw, h];
  if (open) {
    var n = 9;
    for (var i = 0; i < n; i++) {
      var a = Math.PI * (0.08 + 0.84 * i / (n - 1)), len = h * (0.40 + 0.12 * ((i * 7) % 3) / 2);
      var ex = cx - Math.cos(a) * w * 0.44, ey = stemTop - Math.sin(a) * len;
      var mx = cx - Math.cos(a) * w * 0.20, my = stemTop - Math.sin(a) * len * 0.7 - h * 0.05;
      var pts = [cx, stemTop, mx, my, ex, ey];
      c.setColor(THEME.ink); c.setLineWidth(lw + 4); c.setLineCap('round'); c.setLineJoin('round');
      c.strokePolyline(pts, false);
      c.setColor(colTip); c.setLineWidth(lw + 1); c.strokePolyline(pts, false);
      c.setColor(THEME.ink); c.fillCircle(ex, ey, lw * 0.9 + 1);
    }
    c.setLineCap('butt'); c.setLineJoin('miter');
  } else {
    ellipsePath(c, cx, stemTop, w * 0.27, h * 0.2);
    c.setColor(colTip); c.fill('nonzero');
    c.setColor(THEME.ink); c.setLineWidth(lw); c.stroke();
  }
  c.setColor(colBody); c.fillPolygon(stem);
  c.setColor(THEME.ink); c.setLineWidth(lw); c.strokePolyline(stem, false);
  if (ink) { for (var d = 0; d < 3; d++) c.fillCircle(cx - sw * 0.4 + d * sw * 0.4, h * 0.8, Math.max(2, lw * 0.6)); }
  c.setLineWidth(1);
}

function drawCoral(c, w, h, seed, look) {
  var R = rng(seed), ink = look.ink, segs = [];
  function branch(x, y, a, len, depth) {
    var x2 = x + Math.cos(a) * len, y2 = y - Math.sin(a) * len;
    segs.push([x, y, x2, y2, depth]);
    if (depth >= 3) return;
    branch(x2, y2, a + 0.45 + R() * 0.2, len * 0.7, depth + 1);
    branch(x2, y2, a - 0.45 - R() * 0.2, len * 0.7, depth + 1);
  }
  branch(w / 2, h, Math.PI / 2, h * 0.36, 0);
  var lw = Math.max(4, Math.round(w / 9));
  c.setAntialias(true); c.setLineCap('round');
  c.setColor(THEME.ink);
  for (var i = 0; i < segs.length; i++) {
    c.setLineWidth(Math.max(3, lw - segs[i][4] * lw * 0.18) + 4);
    c.drawLine(segs[i][0], segs[i][1], segs[i][2], segs[i][3]);
  }
  c.setColor(ink ? '#FFFFFF' : tc(look, '#E8775A'));
  for (var j = 0; j < segs.length; j++) {
    c.setLineWidth(Math.max(3, lw - segs[j][4] * lw * 0.18));
    c.drawLine(segs[j][0], segs[j][1], segs[j][2], segs[j][3]);
  }
  c.setLineCap('butt');
  c.setColor(ink ? '#000000' : tc(look, '#B9503A'));
  for (var k = 0; k < segs.length; k++) if (segs[k][4] >= 2) c.fillCircle(segs[k][2], segs[k][3], Math.max(1.5, lw * 0.12));
  c.setLineWidth(1);
}

function drawCrab(c, w, h, crab, look) {
  var ink = look.ink, cx = w / 2, cy = h * 0.6, rx = w * 0.26, ry = h * 0.24, lw = Math.max(2, Math.round(h / 16));
  c.setAntialias(true);
  c.setColor(THEME.ink); c.setLineWidth(lw);
  for (var s = -1; s <= 1; s += 2) for (var l = 0; l < 3; l++) {
    var lx = cx + s * rx * (0.5 + l * 0.2), ly = cy + ry * 0.4;
    c.drawLine(lx, ly, lx + s * w * 0.12, ly + h * 0.18);
    c.drawLine(lx + s * w * 0.12, ly + h * 0.18, lx + s * w * 0.16, h - lw);
  }
  var shell = ink ? '#000000' : tc(look, '#D9442E');
  for (var t = -1; t <= 1; t += 2) {
    var ax = cx + t * w * 0.36, ay = cy - h * 0.32;
    c.setColor(THEME.ink); c.drawLine(cx + t * rx * 0.7, cy - ry * 0.4, ax, ay + h * 0.08);
    c.setColor(shell); c.fillCircle(ax, ay, h * 0.16);
    c.setColor(THEME.ink); c.drawCircle(ax, ay, h * 0.16);
    c.setColor(ink ? '#FFFFFF' : tc(look, '#BFE3E8'));
    var gap = crab.snap ? 0.55 : 0.18;
    c.fillPolygon([ax, ay, ax + t * h * 0.2, ay - h * 0.2 * gap - h * 0.02, ax + t * h * 0.2, ay - h * 0.02]);
  }
  ellipsePath(c, cx, cy, rx, ry);
  c.setColor(shell); c.fill('nonzero');
  c.setColor(THEME.ink); c.stroke();
  for (var e = -1; e <= 1; e += 2) {
    var ex = cx + e * rx * 0.35;
    c.setColor(THEME.ink); c.drawLine(ex, cy - ry * 0.8, ex, cy - ry * 1.5);
    c.setColor(THEME.bg); c.fillCircle(ex, cy - ry * 1.6, h * 0.07);
    c.setColor(THEME.ink); c.drawCircle(ex, cy - ry * 1.6, h * 0.07); c.fillCircle(ex, cy - ry * 1.6, h * 0.03);
  }
  if (ink) { c.setColor(THEME.bg); c.fillCircle(cx - rx * 0.3, cy, h * 0.04); c.fillCircle(cx + rx * 0.25, cy + ry * 0.2, h * 0.035); }
  c.setLineWidth(1);
}

// Two eyes on stalks peeking over a rock while the crab hides.
function drawPeek(c, w, h) {
  var lw = Math.max(2, Math.round(h / 8)), r = h * 0.2;
  c.setAntialias(true);
  for (var e = -1; e <= 1; e += 2) {
    var ex = w / 2 + e * w * 0.2;
    c.setColor(THEME.ink); c.setLineWidth(lw); c.drawLine(ex, h, ex, r * 2);
    c.setColor(THEME.bg); c.fillCircle(ex, r + 1, r);
    c.setColor(THEME.ink); c.drawCircle(ex, r + 1, r); c.fillCircle(ex, r + 1, r * 0.45);
  }
  c.setLineWidth(1);
}

function drawSnail(c, w, h, dir, tucked, look) {
  var ink = look.ink, lw = Math.max(2, Math.round(h / 14));
  function X(x) { return dir > 0 ? x : w - x; }
  c.setAntialias(true);
  if (!tucked) {
    var foot = [X(w * 0.12), h * 0.98, X(w * 0.20), h * 0.72, X(w * 0.92), h * 0.72, X(w * 0.98), h * 0.98];
    c.setColor(ink ? '#FFFFFF' : tc(look, '#D9C7A0')); c.fillPolygon(foot);
    c.setColor(THEME.ink); c.setLineWidth(lw); c.strokePolyline(foot, true);
    c.drawLine(X(w * 0.86), h * 0.74, X(w * 0.94), h * 0.28);
    c.drawLine(X(w * 0.80), h * 0.74, X(w * 0.82), h * 0.36);
    c.fillCircle(X(w * 0.94), h * 0.26, lw);
  }
  var sx = X(w * 0.45), sy = h * 0.52, sr = h * 0.42;
  c.setColor(ink ? '#FFFFFF' : tc(look, '#B07A3A')); c.fillCircle(sx, sy, sr);
  c.setColor(THEME.ink); c.setLineWidth(lw); c.drawCircle(sx, sy, sr);
  var sp = [];
  for (var i = 0; i <= 24; i++) {
    var a = i / 24 * Math.PI * 3.2, rr = sr * (0.85 - i / 24 * 0.75);
    sp.push(sx + Math.cos(a) * rr * dir, sy + Math.sin(a) * rr);
  }
  c.setLineWidth(Math.max(2, lw - 1)); c.strokePolyline(sp, false);
  c.setLineWidth(1);
}

function drawStar(c, w, h, look) {
  var ink = look.ink, cx = w / 2, cy = h / 2, R = w * 0.47, r = w * 0.2, pts = [];
  for (var i = 0; i < 10; i++) {
    var a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r : R;
    pts.push(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr);
  }
  c.setAntialias(true);
  c.setColor(ink ? '#FFFFFF' : tc(look, '#E66A3C')); c.fillPolygon(pts);
  c.setColor(THEME.ink); c.setLineWidth(Math.max(2, Math.round(w / 22))); c.setLineJoin('round');
  c.strokePolyline(pts, true); c.setLineJoin('miter');
  c.setColor(ink ? '#000000' : tc(look, '#A9431F'));
  for (var k = 0; k < 5; k++) {
    var a2 = -Math.PI / 2 + k * Math.PI * 2 / 5;
    for (var d = 1; d <= 2; d++) c.fillCircle(cx + Math.cos(a2) * R * 0.3 * d, cy + Math.sin(a2) * R * 0.3 * d, Math.max(1.5, w * 0.03));
  }
  c.setLineWidth(1);
}

function drawPearl(c, w, h) {
  var r = Math.min(w, h) * 0.26, cx = w / 2, cy = h / 2;
  c.setAntialias(true);
  c.setColor('#FFFFFF'); c.fillCircle(cx, cy, r);
  c.setColor(THEME.ink); c.setLineWidth(Math.max(2, Math.round(r / 6))); c.drawCircle(cx, cy, r);
  c.fillCircle(cx - r * 0.35, cy - r * 0.35, Math.max(2, r * 0.16));
  c.setLineWidth(1);
}

// CPU water: the same picture in a register every host can print.
function drawWaterCPU(c, s, w, h, v) {
  var g = s.g, ink = g.ink, look = v.look, sandY = g.sandTop - g.top, surf = Math.round(v.surf);
  c.setColor(ink ? '#FFFFFF' : tc(look, '#2F8FA0')); c.fillRect(0, 0, w, h);
  if (!ink) { c.setColor(tc(look, '#3FA3B2')); c.fillRect(0, surf, w, Math.max(0, Math.round((sandY - surf) * 0.45))); }
  var R = rng(99), cell = Math.max(48, Math.round(g.L * 0.75));
  c.setAntialias(true);
  // caustic net: decorative light lines (grey on ink, pale on colour)
  c.save(); c.clip(0, surf, w, Math.max(1, sandY - surf));
  c.setColor(ink ? '#D2D2D2' : tc(look, '#9ED8DF')); c.setLineWidth(2);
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
  c.unclip(); c.restore();
  // air above the water line, and the line itself
  if (surf > 0) {
    c.setColor(ink ? '#FFFFFF' : (look.nq ? tc(look, '#9DB6C8') : '#D8EAEE')); c.fillRect(0, 0, w, surf);
    if (look.nq === 2 && !ink) {
      c.setColor('#FFFFFF');
      for (var st = 0; st < 18; st++) c.fillCircle(R() * w, R() * surf, 1.5);
    }
  }
  var line = [];
  for (var lx = 0; lx <= w + 8; lx += 8) line.push(lx, surf + Math.sin(lx * 0.05) * 3);
  c.setColor(ink ? '#000000' : '#FFFFFF'); c.setLineWidth(3); c.strokePolyline(line, false);
  // sand: a wavy edge and stipple
  var edge = [];
  for (var ex = 0; ex <= w + 8; ex += 8) edge.push(ex, sandY + Math.sin(ex * 0.03) * g.sandH * 0.08);
  var sandPoly = edge.concat([w + 8, h, 0, h]);
  c.setColor(ink ? '#FFFFFF' : tc(look, '#D8C79A')); c.fillPolygon(sandPoly);
  c.setColor(THEME.ink); c.setLineWidth(3); c.strokePolyline(edge, false);
  c.setColor(ink ? '#000000' : tc(look, '#A8946A'));
  var n = Math.round(w * g.sandH / 260), dr = Math.max(1.5, g.W / 500);
  for (var i = 0; i < n; i++) c.fillCircle(R() * w, sandY + g.sandH * 0.12 + R() * (h - sandY), dr);
  // currents: a few dashes along each jet
  c.setLineDash([Math.round(g.L * 0.18), Math.round(g.L * 0.12)]);
  for (var f = 0; f < v.flows.length; f++) {
    var fl = v.flows[f], len = Math.min(g.L * 1.6, Math.sqrt(fl[2] * fl[2] + fl[3] * fl[3]) * 1.2);
    if (len < g.L * 0.2) continue;
    var ux = fl[2] / Math.max(1, Math.abs(fl[2]) + Math.abs(fl[3])), uy = fl[3] / Math.max(1, Math.abs(fl[2]) + Math.abs(fl[3]));
    var nl = Math.sqrt(ux * ux + uy * uy) || 1; ux /= nl; uy /= nl;
    c.setColor(ink ? '#000000' : '#E6F7F9'); c.setLineWidth(ink ? 3 : 2);
    for (var k2 = -1; k2 <= 1; k2++) {
      var ox = fl[0] - uy * k2 * g.L * 0.22, oy = fl[1] - g.top + ux * k2 * g.L * 0.22;
      c.drawLine(ox - ux * len / 2, oy - uy * len / 2, ox + ux * len / 2, oy + uy * len / 2);
    }
  }
  c.setLineDash([]);
  // wake: small rings, older ones wider; plankton dots around them at night
  var base = Math.max(24, g.L * 0.35);
  for (var wi = 0; wi < v.wakes.length; wi++) {
    var wk = v.wakes[wi], wy = wk[1] - g.top;
    if (wy < surf) continue;
    c.setColor(ink ? '#000000' : '#FFFFFF'); c.setLineWidth(2);
    c.drawCircle(wk[0], wy, base * (0.35 + 0.12 * wk[2]));
    if (look.nq >= 1) {
      var pr = rng(wk[3]);
      for (var pd = 0; pd < 7; pd++) {
        var px = wk[0] + (pr() - 0.5) * base * 1.4, py = wy + (pr() - 0.5) * base * 1.4;
        if (!ink) { c.setColor('#7DFFD0'); c.setAlpha(0.35); c.fillCircle(px, py, 6); c.setAlpha(1); }
        c.setColor(ink ? '#000000' : '#D8FFF0'); c.fillCircle(px, py, ink ? 2.5 : 2);
      }
    }
  }
  // ripples: rings, the newest tightest; older ones further out and thinner
  for (var k = 0; k < v.ranks.length; k++) {
    var rp = v.ranks[k], age = rp.rank, cx = rp.x, cy = rp.y - g.top;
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

var CUT = { duration: 0, ease: 'linear', enterScale: 1, exitScale: 1 };
function glide(animate, ms, ease) {
  return animate ? { duration: ms || 0, ease: ease || 'ease', enterScale: 1, exitScale: 1 } : CUT;
}

function plantRect(g, p, gq) {
  var sz = 0.3 + 0.7 * gq, L = g.L, w, h;
  if (p.k === 'kelp') { w = L * 0.95 * Math.max(0.6, sz); h = g.bodyH * (0.30 + 0.16 * hash01(p.id)) * sz; }
  else if (p.k === 'anemone') { w = L * 0.95 * sz; h = L * 0.85 * sz; }
  else { w = L * 1.05 * sz; h = L * 0.95 * sz; }
  w = Math.max(24, Math.round(w)); h = Math.max(24, Math.round(h));
  var base = g.sandTop + Math.round(g.sandH * 0.3);
  return { x: Math.round(p.x * g.W - w / 2), y: base - h, w: w, h: h };
}

function chipText(st, s, now, h) {
  var tide = s.tide, tw = tide > 0.85 ? 'High tide' : tide < 0.15 ? 'Low tide' :
    (tideRising(now) ? 'Tide rising' : 'Tide falling');
  return st.pearls + (st.pearls === 1 ? ' pearl' : ' pearls') + '  ·  ' + tw + '  ·  ' + dayWord(h);
}

// INK toasts stay up until the next interaction (there is no frame to take
// them down); VSYNC ones for 2.6 s.
function hintText(st, s, now, animate) {
  if (s.toast && (now < s.toast.until || !animate)) return s.toast.text;
  if (s.mode && s.mode.plant) return 'Tap the sand to plant ' + SEEDS[s.mode.plant].label.toLowerCase();
  if (!st.stirs) return 'Draw in the water to stir it.';
  if (!st.fed) return 'Tap a fish to feed it. Fed fish give pearls.';
  return null;
}

function toast(s, text, now) { s.toast = { text: text, until: now + 2600 }; }

function tree(env) {
  var s = sim(env), g = s.g, animate = layersAnimate(env) && uiTreeMode(env);
  var now = Date.now(), st = garden(env), L = g.L;
  var hour = hourOf(env, now), night = nightOf(hour);
  s.tide = tideOf(env, now);
  var sy = surfaceY(g, s.tide);
  s.surfY = animate ? Math.round(sy) : Math.round(sy / 8) * 8;
  var look = s.look = { ink: g.ink, nq: g.ink ? 0 : Math.round(night * 2),
                        night: g.ink ? (night > 0.5 ? 1 : 0) : Math.round(night * 20) / 20 };
  step(env, s, now, animate);

  // Timers: VSYNC ticks fast while something drifts, slowly when calm; a
  // pellet burst asks for one quick frame to start the sink. INK: one
  // minute, for the tide, growth and the starfish.
  if (uiTreeMode(env)) {
    if (!animate) env.timer(60000);
    else if (s.quick) { s.quick = false; env.timeout(40); }
    else env.timer(currentsLive(s, now) || s.food.length ? 250 : 1000);
  }
  s.lastLayout = now;

  var kids = [];
  kids.push(ui.header(env, 'Tide Garden', { action: { label: s.mode ? 'Close' : 'Garden', id: 'garden', filled: !s.mode } }));

  // Water: the shader's layer, or the CPU picture. Either way it is the
  // bottom layer and owns the 'water' hit, so a tap no card claims lands here.
  var r = glLive(env) ? glResources(env, g) : null;
  if (r) {
    kids.push(ui.image(r.texture, {
      key: 'water', x: 0, y: g.top, w: g.W, h: g.bodyH, z: 0, hit: 'water',
      label: ' ', fill: g.ink ? '#FFFFFF' : '#1B5E6E', border: g.ink ? '#FFFFFF' : '#1B5E6E',
      transition: CUT
    }).enter({ opacity: 1, scale: 1 }));
  } else {
    var taps = s.src.filter(function (p) { return p.amp > 0.75; });
    var ranks = taps.slice(-3).reverse().map(function (p, i) { return { x: Math.round(p.x), y: Math.round(p.y), rank: i }; });
    var wk = s.src.filter(function (p) { return p.amp <= 0.75; }).slice(-14);
    var wakes = wk.map(function (p, i) { return [Math.round(p.x), Math.round(p.y), wk.length - 1 - i, p.id]; });
    var flows = shaderFlows(s, now).map(function (f) {
      return [Math.round(f[0] * g.bodyH), Math.round(g.top + (1 - f[1]) * g.bodyH),
              Math.round(f[2] * g.bodyH / 40) * 40, Math.round(-f[3] * g.bodyH / 40) * 40];
    });
    var surfLocal = s.surfY - g.top;
    kids.push(ui.canvas({
      key: 'waterCpu', x: 0, y: g.top, w: g.W, h: g.bodyH, z: 0, hit: 'water',
      deps: [g.W, g.bodyH, g.ink, surfLocal, look.nq, ranks.map(function (p) { return [p.x, p.y]; }),
             wakes.map(function (p) { return p[3]; }), flows],
      transition: CUT,
      draw: function (c) { drawWaterCPU(c, s, g.W, g.bodyH, { look: look, surf: surfLocal, ranks: ranks, wakes: wakes, flows: flows }); }
    }).enter({ opacity: 1, scale: 1 }));
  }

  // Plants: grown in steps of a tenth (each step repaints the card), kelp
  // leaning with the local current, anemones open while the water is calm.
  var plants = st.plants || [];
  for (var pi = 0; pi < plants.length; pi++) {
    var p = plants[pi], gr = growth(p, now), gq = Math.floor(gr * 10) / 10;
    var pr = plantRect(g, p, gq), kind = p.k;
    var fl = flowAt(s, pr.x + pr.w / 2, pr.y + pr.h * 0.4, now);
    var lean = kind === 'kelp' ? clamp(Math.round(fl.x / (g.W * 0.12)), -2, 2) : 0;
    var open = kind === 'anemone' ? (gr >= 0.25 && !(s.anem[p.id] > now)) : false;
    kids.push(ui.canvas({
      key: 'plant' + p.id, x: pr.x, y: pr.y, w: pr.w, h: pr.h, z: kind === 'kelp' ? 5 : kind === 'coral' ? 6 : 7,
      hit: 'plant:' + p.id, deps: [kind, pr.w, pr.h, lean, open, g.ink, look.nq],
      transition: CUT,
      draw: (function (p, pr, lean, open) {
        return function (c) {
          if (p.k === 'kelp') drawKelp(c, pr.w, pr.h, 5 + p.id * 11, look, lean);
          else if (p.k === 'anemone') drawAnemone(c, pr.w, pr.h, open, look);
          else drawCoral(c, pr.w, pr.h, 9 + p.id * 13, look);
        };
      })(p, pr, lean, open)
    }).enter({ opacity: 1, scale: animate ? 0.6 : 1 }).exit({ duration: animate ? 300 : 0 }));
    if (pearlReady(p, now)) {
      var ps = Math.max(72, Math.round(L * 0.6));
      kids.push(ui.canvas({
        key: 'pearl' + p.id, x: Math.round(pr.x + pr.w / 2 - ps / 2), y: Math.max(Math.round(s.surfY), pr.y - Math.round(ps * 0.6)),
        w: ps, h: ps, z: 65, hit: 'pearl:' + p.id, deps: [ps], transition: CUT,
        draw: (function (ps) { return function (c) { drawPearl(c, ps, ps); }; })(ps)
      }).enter({ opacity: 1, scale: animate ? 0.4 : 1 }).exit({ duration: animate ? 250 : 0 }));
    }
  }

  // Fish: one card each, carrying its own hit. Moves are declared as a new
  // spot with the move's duration as the transition, so the engine glides it
  // (VSYNC) or cuts (INK); the hit rect rides the layer either way.
  for (var i = 0; i < s.fish.length; i++) {
    var f = s.fish[i], fw = Math.round(L * f.size), fh = Math.round(fw * 0.62);
    kids.push(ui.canvas({
      key: 'fish' + f.id, x: f.x - fw / 2, y: f.y - fh / 2, w: fw, h: fh, z: 20 + i, hit: 'fish:' + f.id,
      deps: [f.kind, f.dir, fw, fh, g.ink, look.nq],
      transition: glide(animate, f.dur || 600),
      draw: (function (f, fw, fh) { return function (c) { drawFish(c, fw, fh, f, look); }; })(f, fw, fh)
    }).enter({ opacity: 1, scale: 1 }));
  }

  // The crab: in front of the rocks when out, behind its rock (eyes peeking
  // over the top) when hiding.
  var cr = s.crab, hiding = cr.hide >= 0;
  kids.push(ui.canvas({
    key: 'crab', x: cr.x - cr.w / 2, y: cr.y, w: cr.w, h: cr.h, z: hiding ? 38 : 45, hit: 'crab',
    deps: [cr.w, cr.h, cr.snap, g.ink, look.nq],
    transition: glide(animate, cr.dur || 400),
    draw: function (c) { drawCrab(c, cr.w, cr.h, cr, look); }
  }).enter({ opacity: 1, scale: 1 }));
  var hr = hiding ? s.rocks[cr.hide] : null, pw = Math.round(L * 0.4), ph = Math.round(L * 0.28);
  kids.push(ui.canvas({
    key: 'peek', x: hr ? Math.round(hr.x + hr.w / 2 - pw / 2) : cr.x - pw / 2, y: hr ? hr.y - ph + Math.round(ph * 0.25) : cr.y,
    w: pw, h: ph, z: 41, opacity: hiding ? 1 : 0, deps: [pw, ph], transition: glide(animate, 300),
    draw: function (c) { drawPeek(c, pw, ph); }
  }).enter({ opacity: hiding ? 1 : 0, scale: 1 }));

  // Rocks in front of plant roots and fish bellies; no hit, so a tap on a
  // rock falls through to the water. The bared part of a rock is dry.
  for (var q = 0; q < s.rocks.length; q++) {
    var rk = s.rocks[q], wet = Math.round(s.surfY - rk.y);
    var wetQ = wet > 0 && wet < rk.h ? wet : (wet <= 0 ? 0 : rk.h);
    kids.push(ui.canvas({
      key: 'rock' + q, x: rk.x, y: rk.y, w: rk.w, h: rk.h, z: 40, deps: [rk.w, rk.h, g.ink, look.nq, wetQ], transition: CUT,
      draw: (function (rk, wetQ) { return function (c) { drawRock(c, rk.w, rk.h, rk.seed, look, wetQ, rk.tall); }; })(rk, wetQ)
    }).enter({ opacity: 1, scale: 1 }));
  }

  for (var sn = 0; sn < s.snails.length; sn++) {
    var sl = s.snails[sn], tucked = now < sl.tuckUntil;
    kids.push(ui.canvas({
      key: 'snail' + sl.id, x: sl.x - sl.w / 2, y: sl.y, w: sl.w, h: sl.h, z: 46, hit: 'snail:' + sl.id,
      deps: [sl.w, sl.h, sl.dir, tucked, g.ink, look.nq],
      transition: glide(animate, sl.dur || 0, 'linear'),
      draw: (function (sl, tucked) { return function (c) { drawSnail(c, sl.w, sl.h, sl.dir, tucked, look); }; })(sl, tucked)
    }).enter({ opacity: 1, scale: 1 }));
  }

  var sp = starPos(s, now, !animate);
  kids.push(ui.canvas({
    key: 'star', x: sp.x, y: sp.y, w: sp.w, h: sp.h, z: 47, hit: 'star', deps: [sp.w, g.ink, look.nq],
    transition: glide(animate, 1000, 'linear'),
    draw: function (c) { drawStar(c, sp.w, sp.h, look); }
  }).enter({ opacity: 1, scale: 1 }));

  // Food: seeded at the burst, then (next frame) declared at the depth it
  // sinks to; the transition is the sink, then the drift. Gone pellets fade.
  for (var fp = 0; fp < s.food.length; fp++) {
    var fd = s.food[fp], fy = fd.sink ? fd.ty : fd.y, first = !fd.declared;
    fd.declared = true;
    kids.push(ui.box({
      key: 'food' + fd.id, x: fd.x - fd.sz / 2, y: fy - fd.sz / 2, w: fd.sz, h: fd.sz, radius: Math.round(fd.sz / 2),
      fill: g.ink ? '#000000' : '#8A5A2B', border: '#000000', z: 60,
      transition: animate ? { duration: first ? 0 : fd.sink === 1 ? fd.dur : Math.max(260, (fd.sinkEnd || 0) - now), ease: 'ease', enterScale: 0.3, exitScale: 0.5 } : CUT
    }).enter({ opacity: 1, scale: animate ? 0.3 : 1 }).exit({ duration: animate ? 400 : 0 }));
    if (fd.sink === 1 && !first) { fd.sink = 2; fd.sinkEnd = now + fd.dur; }
  }

  // Status chip: pearls, tide, daylight; a hint chip under it when useful.
  var fs = FONT.small, chip = chipText(st, s, now, hour), m = uiMeasureText(env, chip, fs);
  var cw = Math.min(g.W - PAD * 2, Math.ceil(m.width) + PAD * 2), ch = fs + GAP * 2;
  kids.push(ui.text(chip, {
    key: 'chip', x: Math.round((g.W - cw) / 2), y: g.top + GAP * 2, w: cw, h: ch, radius: Math.round(ch / 2),
    fill: '#FFFFFF', border: '#000000', color: '#000000', fontSize: fs, z: 70, transition: CUT
  }).enter({ opacity: 1, scale: 1 }));
  var hint = hintText(st, s, now, animate);
  if (hint) {
    var hm = uiMeasureText(env, hint, fs), hw = Math.min(g.W - PAD * 2, Math.ceil(hm.width) + PAD * 2);
    kids.push(ui.text(hint, {
      key: 'hint', x: Math.round((g.W - hw) / 2), y: g.top + GAP * 3 + ch, w: hw, h: ch, radius: Math.round(ch / 2),
      fill: '#000000', border: '#000000', color: '#FFFFFF', fontSize: fs, z: 71, transition: CUT
    }).enter({ opacity: 1, scale: 1 }).exit({ duration: 0 }));
  }

  if (s.mode && s.mode.tray) kids.push(trayNode(env, s, st));
  return ui.zstack({ key: 'tp' }, kids);
}

// The Garden tray: Feed (free) and the three seeds, two by two, over the
// sand. A seed you cannot afford is drawn hollow and says what it needs.
function trayNode(env, s, st) {
  var g = s.g, bh = Math.max(72, Math.round(g.L * 0.62)), tw = g.W - PAD * 2;
  var titleH = FONT.body + GAP * 2, th = PAD + titleH + bh * 2 + GAP + PAD;
  var tx = PAD, ty = g.H - th - PAD, bw = Math.floor((tw - PAD * 2 - GAP) / 2);
  var kids = [ui.box({ key: 'panel', x: tx, y: ty, w: tw, h: th, radius: 12, fill: '#FFFFFF', border: '#000000', z: 80, hit: 'tray:panel' }),
    ui.text('Garden  ·  ' + st.pearls + (st.pearls === 1 ? ' pearl' : ' pearls'), {
      key: 'title', x: tx + PAD, y: ty + PAD, w: tw - PAD * 2, h: titleH - GAP, fill: '#FFFFFF', border: '#FFFFFF',
      color: '#000000', fontSize: FONT.body, z: 81 })];
  var items = [{ id: 'feed', label: 'Feed  ·  free', ok: true }];
  for (var i = 0; i < SEED_ORDER.length; i++) {
    var sd = SEEDS[SEED_ORDER[i]], ok = st.pearls >= sd.cost;
    items.push({ id: SEED_ORDER[i], label: sd.label + '  ·  ' + (ok ? sd.cost + ' pearls' : 'needs ' + sd.cost), ok: ok });
  }
  var full = (st.plants || []).length >= MAX_PLANTS;
  for (var j = 0; j < items.length; j++) {
    var it = items[j], filled = it.ok && !(full && it.id !== 'feed');
    kids.push(ui.text(it.label, {
      key: 'b_' + it.id, x: tx + PAD + (j % 2) * (bw + GAP), y: ty + PAD + titleH + Math.floor(j / 2) * (bh + GAP),
      w: bw, h: bh, radius: 10, fill: filled ? '#000000' : '#FFFFFF', border: '#000000',
      color: filled ? '#FFFFFF' : '#000000', fontSize: FONT.small, z: 82, hit: 'tray:' + it.id
    }));
  }
  return ui.zstack({ key: 'tray' }, kids.map(function (k) { return k.transition(CUT).enter({ opacity: 1, scale: 1 }).exit({ duration: 0 }); }));
}

// ---- input ---------------------------------------------------------------

function feedFish(env, s, f, tx, ty, animate) {
  var now = Date.now(), st = garden(env);
  burstFood(env, s, tx, ty, 7, now, animate);
  moveFish(s, f, f.x + f.dir * s.g.L * 1.3, f.y - s.g.L * 0.25, now, 360, animate ? 250 : 0);
  if (!animate) f.dir = tx >= f.x ? 1 : -1;   // INK has no second move: nose-on to the food
  st.fed = (st.fed || 0) + 1;
  st.fishFed = st.fishFed || {};
  var last = st.fishFed[f.id] || 0;
  if (now - last >= FEED_PEARL_MS) {
    st.pearls = (st.pearls || 0) + 1;
    toast(s, '+1 pearl: the ' + FISH_KINDS[f.kind].name + ' is happy', now);
  } else toast(s, 'The ' + FISH_KINDS[f.kind].name + ' is still full', now);
  st.fishFed[f.id] = now;
}

function plantAt(env, s, x) {
  var st = garden(env), now = Date.now(), k = s.mode.plant, sd = SEEDS[k], g = s.g;
  var fx = clamp(x / g.W, 0.06, 0.94), plants = st.plants || (st.plants = []);
  if (plants.length >= MAX_PLANTS) { toast(s, 'The garden is full. Hold a plant to uproot it.', now); s.mode = null; return; }
  if (st.pearls < sd.cost) { toast(s, sd.label + ' needs ' + sd.cost + ' pearls', now); s.mode = null; return; }
  for (var i = 0; i < plants.length; i++) {
    if (Math.abs(plants[i].x - fx) * g.W < g.L * 0.3) { toast(s, 'Too close to another plant', now); return; }
  }
  st.pearls -= sd.cost;
  var id = st.nextId || (plants.length + 1);
  st.nextId = id + 1;
  plants.push({ id: id, k: k, x: Math.round(fx * 1000) / 1000, at: now, last: now });
  s.mode = null;
  var mins = Math.round(sd.growMs / 60000);
  toast(s, 'Planted ' + sd.label.toLowerCase() + '. Grown in ' + mins + ' min.', now);
}

function plantById(st, id) {
  var plants = st.plants || [];
  for (var i = 0; i < plants.length; i++) if (plants[i].id === id) return i;
  return -1;
}

function collect(env, s, idx) {
  var st = garden(env), p = st.plants[idx], now = Date.now();
  if (!pearlReady(p, now)) return false;
  p.last = now; st.pearls = (st.pearls || 0) + 1;
  toast(s, '+1 pearl from the ' + SEEDS[p.k].label.toLowerCase(), now);
  return true;
}

// A drag in the water: one wake source per finger step, one current per
// step (merged with the gesture's last one when close), the creatures it
// passes react. VSYNC re-commits the water batch right here and asks for a
// layout at most every 100 ms; INK only records until the finger lifts.
function stirTo(env, s, ev, sx, syy, x, y, animate, ended) {
  var g = s.g, now = Date.now(), t = ev.touch || {};
  if (sx == null || syy == null) { sx = x; syy = y; }
  var gid = (t.gestureId || 0) + ':' + Math.round(sx) + ',' + Math.round(syy);
  if (!s.gest || s.gest.id !== gid) {
    s.gest = { id: gid, x: sx, y: syy, t: now, cur: -1 };
    if (syy > g.top) addSource(env, s, sx, syy, 0.5, animate);
    var st = garden(env); st.stirs = (st.stirs || 0) + 1;
  }
  var gs = s.gest, dx = x - gs.x, dy = y - gs.y, dist = Math.sqrt(dx * dx + dy * dy);
  var stepPx = Math.max(18, g.L * 0.3), changed = false;
  if (dist >= stepPx || (ended && dist > 4)) {
    var dt = Math.max(16, now - gs.t), speed = dist / dt * 1000;   // px/s
    var k = Math.min(speed, g.W * 1.5) / Math.max(1, dist);
    var cx = (gs.x + x) / 2, cy = (gs.y + y) / 2, cur = s.currents[gs.cur];
    if (cur && cur.gid === gid && Math.abs(cur.x - cx) + Math.abs(cur.y - cy) < g.L * 0.9) {
      cur.vx = (cur.vx + dx * k) / 2; cur.vy = (cur.vy + dy * k) / 2; cur.born = now;
    } else {
      s.currents.push({ x: cx, y: cy, vx: dx * k, vy: dy * k, born: now, gid: gid });
      while (s.currents.length > MAX_CURRENTS) s.currents.shift();
      gs.cur = s.currents.length - 1;
    }
    if (y > s.surfY) addSource(env, s, x, y, 0.5, animate);
    disturb(env, s, x, y, speed > g.W * 1.1 ? 2 : speed > g.W * 0.45 ? 1 : 0.5, now);
    gs.x = x; gs.y = y; gs.t = now;
    changed = true;
  }
  if (!animate) return { handled: true, repaint: !!ended };
  if (changed && _res && glLive(env)) paintWater(env, s, true, s.look || { night: 0 });
  var due = ended || now - s.lastLayout >= 100;
  return { handled: true, repaint: due && (changed || ended) };
}

module.exports = {
  init(env) {
    garden(env);
    sim(env);
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env, ev) {
      var s = sim(env), g = s.g, st = garden(env), now = Date.now();
      var k = ev.kind, hit = ev.hit || '', t = ev.touch || {}, dr = ev.drag || {};
      var animate = layersAnimate(env) && uiTreeMode(env);
      if (!animate && s.toast && k !== 'drag') s.toast = null;
      // Back / Escape close the tray or cancel planting before they leave.
      if (s.mode && (ev.key === 'Escape' || ev.key === 'Back' || hit === 'back_btn')) {
        s.mode = null; return claimed();
      }
      if (handleBack(env)) return true;
      if (k === 'hold' && ev.held && String(ev.held).indexOf('plant:') === 0) {
        var hi = plantById(st, parseInt(String(ev.held).slice(6), 10));
        if (hi >= 0) {
          var gone = st.plants.splice(hi, 1)[0];
          toast(s, 'Uprooted the ' + SEEDS[gone.k].label.toLowerCase(), now);
          return claimed();
        }
        return false;
      }
      // Drags and flicks in the water stir it.
      if (k === 'drag' || k === 'dragend' || k === 'swipe') {
        if (s.mode && s.mode.tray) return { handled: true, repaint: false };
        // a swipe reports where the finger went down on touch (its drag
        // object can be a stale one from an earlier gesture)
        var sw = k === 'swipe';
        var x = sw ? t.x : dr.x, y = sw ? t.y : dr.y;
        var x0 = sw ? t.downX : dr.startX, y0 = sw ? t.downY : dr.startY;
        if (x == null || y == null || (y0 != null && y0 < g.top)) return false;
        return stirTo(env, s, ev, x0, y0, x, y, animate, k !== 'drag' || !!dr.ended);
      }
      if (!hit || k === 'hold') return false;
      var tx = t.x != null ? t.x : g.W / 2, ty = t.y != null ? t.y : (g.top + g.sandTop) / 2;

      if (hit === 'garden') { s.mode = s.mode ? null : { tray: true }; return claimed(); }
      if (hit.indexOf('tray:') === 0) {
        var what = hit.slice(5);
        if (what === 'panel') return claimed(false);
        if (what === 'feed') {
          s.mode = null;
          var fx = g.W * (0.3 + 0.4 * s.rnd()), fy = Math.max(s.surfY + g.L * 0.4, g.top + g.L * 0.6);
          burstFood(env, s, fx, fy, 10, now, animate);
          addSource(env, s, fx, fy, 1, animate);
          if (!animate) for (var j = 0; j < s.fish.length; j++) s.fish[j].dir = fx >= s.fish[j].x ? 1 : -1;
          else for (var q = 0; q < s.fish.length; q++) s.fish[q].until = 0;
          return claimed();
        }
        var sd = SEEDS[what];
        if (sd) {
          if ((st.plants || []).length >= MAX_PLANTS) toast(s, 'The garden is full. Hold a plant to uproot it.', now);
          else if (st.pearls < sd.cost) toast(s, sd.label + ' needs ' + sd.cost + ' pearls. Feed the fish.', now);
          else { s.mode = { plant: what }; return claimed(); }
          return claimed();
        }
        return claimed(false);
      }
      // With the tray open, a tap anywhere else just closes it.
      if (s.mode && s.mode.tray) { s.mode = null; return claimed(); }
      if (s.mode && s.mode.plant && (hit === 'water' || hit.indexOf('plant:') === 0 || hit === 'star' ||
                                     hit.indexOf('snail:') === 0 || hit === 'crab')) {
        plantAt(env, s, tx);
        addSource(env, s, tx, Math.min(ty, g.sandTop), 1, animate);
        return claimed();
      }
      if (hit.indexOf('fish:') === 0) {
        var id = parseInt(hit.slice(5), 10);
        for (var i = 0; i < s.fish.length; i++) if (s.fish[i].id === id) {
          feedFish(env, s, s.fish[i], tx, ty, animate);
          return claimed();
        }
        return true;
      }
      if (hit.indexOf('pearl:') === 0 || hit.indexOf('plant:') === 0) {
        var pidx = plantById(st, parseInt(hit.slice(hit.indexOf(':') + 1), 10));
        if (pidx >= 0 && collect(env, s, pidx)) return claimed();
        if (hit.indexOf('pearl:') === 0) return claimed();
        // a plant without a pearl: the tap is a ripple through its leaves
      }
      if (hit === 'crab') {
        var c = s.crab;
        c.snap = true;
        hideCrab(s, now);
        addSource(env, s, tx, Math.min(ty, g.sandTop), 1, animate);
        addWave(s, tx, ty, 1, now);
        return claimed();
      }
      if (hit.indexOf('snail:') === 0) {
        var sn = s.snails[parseInt(hit.slice(6), 10)];
        if (sn) sn.tuckUntil = now + 5000;
        return claimed();
      }
      if (hit === 'star') {
        toast(s, 'A starfish. It crosses the pool every ' + Math.round(STAR_MS / 60000) + ' min.', now);
        return claimed();
      }
      if (hit === 'water' || hit.indexOf('plant:') === 0) {
        if (ty < s.surfY) return claimed(false);   // air: nothing to ripple
        addSource(env, s, tx, ty, 1, animate);
        disturb(env, s, tx, ty, 1, now);
        st.stirs = (st.stirs || 0) + 1;
        return claimed();
      }
      return false;
    });
  },

  layout(env) {
    if (!uiTreeMode(env)) return null;
    var root = tree(env);
    return root;
  },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) { uiPaintTree(ctx, env, tree(env)); return; }
    var s = sim(env), animate = layersAnimate(env);
    if (!_res || !glLive(env)) return;
    // Stale-handle probe (a context reload keeps layers, loses our ids).
    var key = ui.layerKey(env, 'water');
    if (key && !env.layers.useTexture(key, _res.texture)) { _res = null; _paintSig = null; env.timeout(1); return; }
    paintWater(env, s, animate, s.look || { night: 0 });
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
