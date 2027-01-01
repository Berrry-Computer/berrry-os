// app.fireworks@full -- New Year fireworks.
//
// LCD (VSYNC cadence): live particle fireworks, auto-launching; tap the sky
// to send a rocket to that spot. E-ink (INK cadence): no animation; every
// tap (or Space/Enter) draws a fresh still "long exposure" of bursts.

var COLORS = ['#FF4D4D', '#FFD23F', '#3EC1FF', '#7CFF6B', '#FF7AE0',
              '#FFFFFF', '#FF9A3C', '#B18CFF'];
var G = 160;             // gravity, px/s^2 (scaled by screen height below)
var MAXP = 900;

var _sim = null;         // module-scope particle state (animated mode only)

function rnd(a, b) { return a + Math.random() * (b - a); }

function seeded(seed) {
  var s = (seed >>> 0) || 1;
  return function () {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function yearLabel(env) {
  var d = new Date(env.system && env.system.time ? env.system.time : Date.now());
  // Late December: celebrate the year that is about to start.
  return d.getMonth() === 11 ? String(d.getFullYear() + 1) : String(d.getFullYear());
}

function scaleOf(env) { return Math.max(1, Math.min(env.w, env.h) / 600); }

// ---------------------------------------------------------------- live sim

function newSim() { return { rockets: [], parts: [], t: 0, last: 0, nextAuto: 0 }; }

function launch(env, tx, ty) {
  var w = env.w, h = env.h, k = scaleOf(env);
  if (tx == null) { tx = rnd(w * 0.15, w * 0.85); ty = rnd(h * 0.12, h * 0.45); }
  var x0 = tx + rnd(-w * 0.08, w * 0.08);
  var g = G * h / 800;
  var dy = h - ty;
  var vy = -Math.sqrt(2 * g * dy);          // apex lands at ty
  var tApex = -vy / g;
  _sim.rockets.push({ x: x0, y: h, vx: (tx - x0) / tApex, vy: vy,
                      c: COLORS[(Math.random() * COLORS.length) | 0], k: k });
}

function burst(env, r) {
  var n = 50 + ((Math.random() * 40) | 0);
  var speed = rnd(90, 170) * env.h / 800;
  var c2 = Math.random() < 0.35 ? COLORS[(Math.random() * COLORS.length) | 0] : r.c;
  var ring = Math.random() < 0.3;
  for (var i = 0; i < n && _sim.parts.length < MAXP; i++) {
    var a = (i / n) * Math.PI * 2 + rnd(-0.05, 0.05);
    var v = ring ? speed : speed * Math.sqrt(Math.random());
    _sim.parts.push({ x: r.x, y: r.y, px: r.x, py: r.y,
                      vx: Math.cos(a) * v, vy: Math.sin(a) * v,
                      life: rnd(1.1, 1.9), age: 0, c: i % 2 ? r.c : c2 });
  }
}

function step(env, dt) {
  var g = G * env.h / 800;
  var i, r, p;
  for (i = _sim.rockets.length - 1; i >= 0; i--) {
    r = _sim.rockets[i];
    r.px = r.x; r.py = r.y;
    r.x += r.vx * dt; r.y += r.vy * dt; r.vy += g * dt;
    if (r.vy >= 0) { burst(env, r); _sim.rockets.splice(i, 1); }
  }
  var keep = [];
  for (i = 0; i < _sim.parts.length; i++) {
    p = _sim.parts[i];
    p.age += dt;
    if (p.age >= p.life) continue;
    p.px = p.x; p.py = p.y;
    p.vx *= 1 - 1.2 * dt; p.vy *= 1 - 1.2 * dt;
    p.vy += g * 0.5 * dt;
    p.x += p.vx * dt; p.y += p.vy * dt;
    keep.push(p);
  }
  _sim.parts = keep;
  _sim.t += dt;
  if (_sim.t >= _sim.nextAuto) {
    launch(env);
    _sim.nextAuto = _sim.t + rnd(0.5, 1.3);
  }
}

function drawLive(ctx, env) {
  var now = Date.now();
  var dt = _sim.last ? Math.min(0.05, (now - _sim.last) / 1000) : 0.016;
  _sim.last = now;
  step(env, dt);
  var k = scaleOf(env), i, p, r, f;
  ctx.setLineWidth(Math.max(2, Math.round(2 * k)));
  for (i = 0; i < _sim.rockets.length; i++) {
    r = _sim.rockets[i];
    ctx.setColor('#FFE9B0');
    ctx.setAlpha(0.9);
    ctx.drawLine(r.x, r.y, r.x - r.vx * 0.05, r.y - r.vy * 0.05);
  }
  var sz = Math.max(2, Math.round(3 * k));
  for (i = 0; i < _sim.parts.length; i++) {
    p = _sim.parts[i];
    f = 1 - p.age / p.life;
    // late sparks twinkle
    if (f < 0.35 && Math.random() < 0.4) continue;
    ctx.setColor(p.c);
    ctx.setAlpha(Math.max(0.15, f));
    ctx.drawLine(p.px, p.py, p.x, p.y);
    ctx.fillRect(p.x - sz / 2, p.y - sz / 2, sz, sz);
  }
  ctx.setAlpha(1);
}

// ---------------------------------------------------------------- still (e-ink)

function drawStill(ctx, env, seed, emb) {
  var R = seeded(seed), w = env.w, h = env.h, k = scaleOf(env);
  var n = 3 + ((R() * 3) | 0);
  ctx.setColor('#FFFFFF');
  for (var b = 0; b < n; b++) {
    var cx = w * ((b + 0.2 + R() * 0.6) / n), cy = h * (emb ? 0.2 + R() * 0.08 : 0.1 + R() * 0.38);
    var rad = emb ? h * (0.14 + R() * 0.05) : Math.min(w, h) * (0.12 + R() * 0.12);
    var rays = 14 + ((R() * 14) | 0);
    var style = (R() * 3) | 0;           // 0 streaks, 1 dotted, 2 double ring
    // rising trail: dashes from the bottom
    ctx.setLineWidth(Math.max(2, Math.round(2 * k)));
    var bx = cx + (R() - 0.5) * w * 0.1;
    var tEnd = cy + rad * 0.4, tTop = Math.min(h * 0.6, tEnd + h * 0.18);
    for (var t = tTop; t > tEnd; t -= 18 * k) {
      var u = (tTop - t) / (tTop - cy);
      ctx.drawLine(bx + (cx - bx) * u, t, bx + (cx - bx) * u, t - 8 * k);
    }
    for (var i = 0; i < rays; i++) {
      var a = (i / rays) * Math.PI * 2 + R() * 0.1;
      var ca = Math.cos(a), sa = Math.sin(a);
      var droop = rad * 0.18;
      if (style === 0) {
        ctx.setLineWidth(Math.max(2, Math.round(3 * k)));
        ctx.drawLine(cx + ca * rad * 0.25, cy + sa * rad * 0.25,
                     cx + ca * rad, cy + sa * rad + droop);
        ctx.fillCircle(cx + ca * rad, cy + sa * rad + droop, Math.round(3 * k));
      } else if (style === 1) {
        for (var d = 0.3; d <= 1.001; d += 0.14) {
          ctx.fillCircle(cx + ca * rad * d, cy + sa * rad * d + droop * d * d,
                         Math.max(2, Math.round((1 + d * 3) * k)));
        }
      } else {
        ctx.fillCircle(cx + ca * rad, cy + sa * rad + droop, Math.round(4 * k));
        ctx.fillCircle(cx + ca * rad * 0.55, cy + sa * rad * 0.55 + droop * 0.3,
                       Math.round(3 * k));
      }
    }
    ctx.fillCircle(cx, cy, Math.round(5 * k));
  }
}

// ---------------------------------------------------------------- widget

module.exports = {
  name: 'app.fireworks',
  params: {},

  init(env) {
    initState(env, { seed: 2027 });
    if (layersAnimate(env)) {
      if (!_sim) _sim = newSim();
      _sim.last = 0;
      if (!_sim.rockets.length && !_sim.parts.length) { launch(env); launch(env); }
      env.timer(33);
    }
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var hit = env.input.hit, key = env.input.key;
      var t = env.input.touch;
      var fire = hit === 'sky' || key === ' ' || key === 'Enter';
      if (!fire) return false;
      if (layersAnimate(env) && _sim) {
        if (hit === 'sky' && t) launch(env, t.x, Math.min(t.y, env.h * 0.7));
        else launch(env);
        return false;      // the timer repaints
      }
      env.state.seed = (Math.random() * 1e9) | 0;
      return true;
    });
  },

  render(ctx, env) {
    var w = env.w, h = env.h, k = scaleOf(env);
    var live = layersAnimate(env) && _sim;
    var emb = isEmbedded(env) || h < 500;
    ctx.setPaper(false);
    ctx.clear('#000000');

    env.hitZone(0, 0, w, h, 'sky');

    if (live) drawLive(ctx, env);
    else drawStill(ctx, env, env.state.seed, emb);

    // Greeting, lower third
    var big = Math.round(Math.min(w / 5.2, 120 * k, emb ? h * 0.3 : 1e9));
    var ty = Math.round(h * (emb ? 0.46 : 0.66));
    ctx.setAlpha(1);
    ctx.setColor(live ? '#FFD23F' : '#FFFFFF');
    ctx.setFont(big);
    centerText(ctx, yearLabel(env), ty, w);
    ctx.setColor('#FFFFFF');
    var fs = Math.round(Math.max(emb ? FONT.small : FONT.title, Math.min(w / 14, 40 * k, emb ? h * 0.1 : 1e9)));
    ctx.setFont(fs);
    centerText(ctx, 'Happy New Year!', ty + big + GAP, w);
    if (emb) return;
    ctx.setFont(Math.round(FONT.small * k));
    centerText(ctx, live ? 'Tap the sky to launch' : 'Tap for more fireworks',
               h - Math.round(FONT.small * k) - PAD, w);

    // Back
    var bs = uiTouchSize(env, 56);
    env.hitZone(0, 0, bs * 2, bs, 'back_btn');
    ctx.setFont(Math.round(FONT.back * k));
    ctx.fillText('‹ Back', PAD, Math.round((bs - FONT.back * k) / 2));
  },

  destroy(env) {
    if (env.cancelTimers) env.cancelTimers();
    _sim = null;
  }
};
