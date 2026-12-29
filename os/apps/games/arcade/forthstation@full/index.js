// app.forthstation -- FORTHSTATION 16, a BerrrForth fantasy console (after
// forthstation-forth-powered-fantasy.berrry.app).
//
// The machine is lib/_forth.js (one per process). This widget runs its
// vblanks while it is on screen, draws the 256x224 frame, the pad, a REPL,
// the cart source and the cart shelf. The `forth` provider drives the same
// machine from the shell (vibe-data forth eval|flash|step|pad|shot|...), and
// the AI button splits the screen with an agent session in the terminal
// (embedded app.terminal) that is told how to use it. Each cart has its own
// session (state.agents[cart]): the button brings it back, and loading a
// cart while the split is open switches the pane to that cart's session (it
// never starts one by itself: an agent flashing carts would spawn agents).
//
// Keys (PLAY tab): arrows = d-pad, x = A, z = B, s = X, a = Y, q/w = L/R,
// Enter = Start, Space = Select. A tapped key reads as held for KEY_FRAMES.
'use strict';

var Forth = require('_forth');
var AGENTS = require('_agents');
var Tone = require('_tone');

var SW = Forth.W, SH = Forth.H, FRAME_MS = 1000 / 60, KEY_FRAMES = 8;
var TABS = [['play', 'Play'], ['repl', 'REPL'], ['code', 'Code'], ['carts', 'Carts']];
var KEYMAP = { ArrowUp: 0, ArrowDown: 1, ArrowLeft: 2, ArrowRight: 3, x: 4, z: 5, s: 6, a: 7,
  q: 8, w: 9, Enter: 10, ' ': 11 };

var _buf = new ArrayBuffer(SW * SH * 4);
var _px = new Uint32Array(_buf);
var _img = { width: SW, height: SH, format: 'rgba', data: new Uint8Array(_buf) };
var _clock = { t: 0, acc: 0, fps: 0, n: 0, t0: 0 };
var _pad = null;       // pad geometry from the last render (for onInput taps)
var _split = null;     // the split divider from the last render (for drags)
var _out = null;       // PCM stream
var _revived = {};     // carts whose session this process already resumed

function ink(env) { return !layersAnimate(env); }

// ---- sound -------------------------------------------------------------------
// sfx: segments [wave, f0, f1, ms, vol]
var SFX = [
  [['sq', 988, 988, 50, 0.5], ['sq', 1319, 1319, 120, 0.5]],
  [['sq', 300, 700, 140, 0.4]],
  [['noise', 900, 200, 160, 0.6]],
  [['sq', 880, 880, 40, 0.4]],
  [['saw', 1400, 200, 200, 0.35]],
  [['sq', 523, 523, 60, 0.4], ['sq', 659, 659, 60, 0.4], ['sq', 784, 784, 60, 0.4], ['sq', 1047, 1047, 90, 0.4]],
  [['noise', 400, 40, 420, 0.7]],
  [['tri', 660, 660, 80, 0.6]],
];
var SR = 22050;
function synth(mix, at, seg) {
  var wave = seg[0], n = Math.floor(seg[3] * SR / 1000), ph = 0, hold = 0, nz = 0;
  for (var i = 0; i < n && at + i < mix.length; i++) {
    var f = seg[1] + (seg[2] - seg[1]) * i / n, env = 1 - i / n, v;
    ph += f / SR; ph -= Math.floor(ph);
    if (wave === 'sq') v = ph < 0.5 ? 1 : -1;
    else if (wave === 'tri') v = ph < 0.5 ? ph * 4 - 1 : 3 - ph * 4;
    else if (wave === 'saw') v = ph * 2 - 1;
    else { hold += f / SR; if (hold >= 1) { hold -= 1; nz = Math.random() * 2 - 1; } v = nz; }
    mix[at + i] += v * seg[4] * env * 0.5;
  }
  return at + n;
}
function playSounds(env, sfx, tones) {
  if (env.state.mute || (!sfx.length && !tones.length)) return;
  if (!_out) _out = Tone.stream({ sampleRate: SR, tag: 'forth', mix: true });
  if (!_out.available(env)) return;
  var mix = new Float32Array(Math.floor(SR * 0.45)), end = 0, i;
  for (i = 0; i < sfx.length; i++) {
    var segs = SFX[sfx[i] & 7], at = 0;
    for (var k = 0; k < segs.length; k++) at = synth(mix, at, segs[k]);
    end = Math.max(end, at);
  }
  for (i = 0; i < tones.length; i++) {
    var t = tones[i];
    if (!t.vol || !t.freq) continue;
    var w = t.ch < 3 ? 'sq' : t.ch < 6 ? 'tri' : 'saw';
    end = Math.max(end, synth(mix, 0, [w, t.freq, t.freq, 180, t.vol / 15 * 0.6]));
  }
  if (!end) return;
  end = Math.min(end, mix.length);
  var u8 = new Uint8Array(end * 2);
  for (i = 0; i < end; i++) {
    var s = Math.max(-1, Math.min(1, mix[i])) * 32767 | 0;
    u8[i * 2] = s & 255; u8[i * 2 + 1] = (s >> 8) & 255;
  }
  try { _out.playOnce(env, u8); } catch (e) { env.log('forth: sound ' + e); }
}

// ---- the AI session ------------------------------------------------------------
function agentPrompt(m) {
  return 'You are paired with FORTHSTATION 16, a BerrrForth fantasy console running next to you ' +
    '(app.forthstation, cart: ' + (m.name || 'none') + '). Drive it from this shell with ' +
    'node scripts/vibe-data forth <method>: spec (the vocabulary), status, source, log, carts, ' +
    "eval --code '<forth>' (REPL), flash --code-file game.4th --name NAME --save 1 (write the cart to a file first; " +
    "any --<key>-file PATH sends that file as <key>), flash --cart snake, " +
    'step --n 60 --keys right,a (run frames), pad --key a, shot (a PNG; its path is relative to the data dir: ' +
    'vibe/data on Android, ../data next to the checkout on iOS; read it to see the screen). ' +
    'Carts define init and update (called every frame). Read spec and status first, then wait for my request.';
}

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    var r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 3 | 8)).toString(16);
  });
}

// The session that belongs to a cart (state.agent was the one-per-app form).
function agentOf(env, cart) {
  var s = env.state;
  if (!s.agents) s.agents = {};
  if (s.agent) { if (!s.agents[cart]) s.agents[cart] = s.agent; s.agent = null; }
  for (var k in s.agents) codexId(env, s.agents[k]);
  return s.agents[cart] || null;
}

// The session a cart without its own picks up: the newest one that can be
// resumed (an agent that made this cart in another cart's session).
function latestAgent(env) {
  var s = env.state, best = null;
  for (var k in s.agents || {}) {
    var a = s.agents[k];
    if (a && a.sessionId && (!best || (a.ts || 0) > (best.ts || 0))) best = a;
  }
  return best;
}

// Codex mints its own thread id. Take it from the rollout Codex writes when
// the session starts: $CODEX_HOME/sessions/Y/M/D/rollout-<local time>-<id>
// .jsonl, the one closest after the hand-off (within two minutes).
function codexId(env, a) {
  if (!a || a.provider !== 'codex' || a.sessionId || !a.ts) return;
  if (a.idScan && Date.now() - a.idScan < 5000) return;
  a.idScan = Date.now();
  var root = AGENTS.sessionsDir(env, 'codex');
  if (!root || !env.fs || !env.fs.readDir) return;
  var best = null, bestD = 120001, seen = {};
  [a.ts, a.ts + 120000].forEach(function (t) {
    var d = new Date(t), dir = root + '/' + d.getFullYear() + '/' + pad2(d.getMonth() + 1) + '/' + pad2(d.getDate());
    if (seen[dir]) return;
    seen[dir] = 1;
    (env.fs.readDir(dir) || []).forEach(function (name) {
      var m = /^rollout-(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)-([0-9a-f-]{36})\.jsonl$/.exec(name);
      if (!m) return;
      var diff = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() - a.ts;
      if (diff >= -5000 && diff < bestD) { bestD = diff; best = m[7]; }
    });
  });
  if (best) { a.sessionId = best; a.key = 'codex:' + best; }
}

// The tab a session runs in, from the terminal's sessionTabs.
function agentTab(env, a) {
  var st = env.cacheShared('sessionTabs') || {};
  if (!a) return null;
  if (st[a.key] != null) return st[a.key];
  // A codex session's key turns from codex:new:<ts> into codex:<id> once the
  // terminal sees its id: follow the tab, take the id.
  if (a.tab != null) for (var k in st) if (st[k] === a.tab && k.indexOf(a.provider + ':') === 0 && k.indexOf(':new:') < 0) {
    a.key = k; a.sessionId = k.slice(a.provider.length + 1);
    return st[k];
  }
  return null;
}

function resumeAgent(env, a) {
  // Running: the terminal switches to its tab. Gone: resumed in a new one.
  AGENTS.handoff(env, { provider: a.provider, action: 'resume', sessionId: a.sessionId,
    cwd: AGENTS.agentCwd(env, a.provider) || '' });
}

function openAgent(env, fresh) {
  var s = env.state, m = Forth.boot(env);
  var a = agentOf(env, m.name);
  if (!a && !fresh && (a = latestAgent(env))) s.agents[m.name] = a;
  s.splitCart = m.name;
  _revived[m.name] = true;
  if (fresh || !a) {
    var provider = AGENTS.defaultProvider(env);
    var id = provider === 'claude' ? uuid() : '';
    var ts = Date.now();
    a = s.agents[m.name] = { provider: provider, sessionId: id, key: provider + ':' + (id || 'new:' + ts), tab: null, ts: ts };
    AGENTS.handoff(env, { provider: provider, action: 'new', sessionId: id, prompt: agentPrompt(m),
      cwd: AGENTS.agentCwd(env, provider) || '', ts: ts });
  } else if (a.sessionId) resumeAgent(env, a);
  s.split = true;
}

// ---- layout ------------------------------------------------------------------------
function screenRect(r, maxH) {
  var s = Math.min(r.w / SW, maxH / SH);
  // Whole pixels when that costs little; a big screen keeps the fraction
  // (5.98x as 5x left a sixth of an iPad empty).
  if (s >= 1 && Math.floor(s) / s >= 0.9) s = Math.floor(s);
  var w = Math.floor(SW * s), h = Math.floor(SH * s);
  return { x: r.x + Math.floor((r.w - w) / 2), y: r.y, w: w, h: h, s: s };
}

// ---- the faceplate --------------------------------------------------------------------
// The console as hardware, in the radio's idiom (app.music Dial): a thick
// rounded black faceplate with screws, a mono brand strip and lamps, the
// screen in a black bezel, a raised d-pad in a well, round face caps, rubber
// SELECT/START pills, cassette keys for the tabs, cartridges on the shelf.
// Black on white only: e-ink first, the paper palette warms it on LCD.
function U(env, n) { return uiPx(env, n); }

function screw(ctx, env, cx, cy, r) {
  ctx.setAntialias(true);
  ctx.setLineWidth(uiLine(env, 2));
  ctx.drawCircle(cx, cy, r);
  ctx.drawLine(cx - r * 0.6, cy + r * 0.6, cx + r * 0.6, cy - r * 0.6);
  ctx.setLineWidth(1);
  ctx.setAntialias(false);
}

// A rounded plate (thick ink edge) with a screw in each corner; returns its
// rounded-in content rect.
function plate(ctx, env, r) {
  var t = uiLine(env, 3), rad = U(env, 18);
  ctx.setColor(THEME.ink);
  ctx.fillRoundRect(r.x, r.y, r.w, r.h, rad);
  ctx.setColor(THEME.bg);
  ctx.fillRoundRect(r.x + t, r.y + t, r.w - t * 2, r.h - t * 2, Math.max(0, rad - t));
  ctx.setColor(THEME.ink);
  var o = U(env, 13), sr = U(env, 4);
  screw(ctx, env, r.x + o, r.y + o, sr); screw(ctx, env, r.x + r.w - o, r.y + o, sr);
  screw(ctx, env, r.x + o, r.y + r.h - o, sr); screw(ctx, env, r.x + r.w - o, r.y + r.h - o, sr);
  var ip = U(env, 26);
  return { x: r.x + ip, y: r.y + U(env, 10), w: r.w - ip * 2, h: r.h - U(env, 20) };
}

// Indicator lamp, right-aligned at xr (as the radio's ON AIR lamp).
function lamp(ctx, env, xr, y, on, label) {
  var r = Math.floor(FONT.label / 2);
  ctx.setFont(FONT.label, 'mono');
  var tw = ctx.measureText(label).width, lx = xr - tw - r * 2 - GAP;
  ctx.setAntialias(true);
  if (on) ctx.fillCircle(lx + r, y + r, r);
  else { ctx.setLineWidth(uiLine(env, 2)); ctx.drawCircle(lx + r, y + r, r - 1); ctx.setLineWidth(1); }
  ctx.setAntialias(false);
  ctx.fillText(label, xr - tw, y);
  return lx - GAP;
}

// Cassette key: a bevelled block, latched (or held) = filled.
function capKey(ctx, env, label, x, y, w, h, id, latched) {
  var bevel = Math.max(3, U(env, 5));
  var down = pressing(env, x, y, w, h) || pressedId(env, id);
  var show = latched ? !down : down;
  ctx.setColor(THEME.ink);
  if (show) ctx.fillRect(x, y, w, h);
  else { ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); }
  ctx.setColor(show ? THEME.bg : THEME.ink);
  ctx.setLineWidth(uiLine(env, 1));
  ctx.strokeRect(x + bevel, y + bevel, w - bevel * 2, h - bevel * 2);
  ctx.setLineWidth(1);
  ctx.setFont(Math.min(FONT.label, Math.max(FONT.tiny, Math.floor(h * 0.4))), 'mono');
  var t = truncateText(ctx, label, w - bevel * 2 - 4);
  ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
  ctx.fillText(t, x + w / 2, y + h / 2);
  ctx.setTextAlign('left'); ctx.setTextBaseline('top');
  ctx.setColor(THEME.ink);
  env.hitZone(x, y, w, h, id);
}

// A bank of touching cassette keys across r: [{label, id, on}].
function keyBank(ctx, env, r, keys) {
  var gap = U(env, 4), w = Math.floor((r.w - gap * (keys.length - 1)) / keys.length);
  for (var i = 0; i < keys.length; i++)
    capKey(ctx, env, keys[i].label, r.x + i * (w + gap), r.y, i === keys.length - 1 ? r.x + r.w - (r.x + i * (w + gap)) : w, r.h,
      keys[i].id, keys[i].on);
}

function grille(ctx, env, x, y, w, h) {
  var slot = Math.max(3, U(env, 4)), step = slot * 2 + U(env, 2), n = Math.floor((h + step - slot) / step);
  ctx.setColor(THEME.ink);
  for (var i = 0; i < n && i < 12; i++) ctx.fillRoundRect(x, y + i * step, w, slot, Math.floor(slot / 2));
}

// Screen rect for the bezel: the bezel takes b around and a label strip below.
function bezelDims(env) { var b = U(env, 10); return { b: b, lab: FONT.label + U(env, 10) }; }
function screenIn(env, r, maxH) {
  var d = bezelDims(env);
  var sc = screenRect({ x: r.x + d.b, y: r.y + d.b, w: r.w - d.b * 2, h: 0 }, maxH - d.b - d.lab);
  sc.outer = { x: sc.x - d.b, y: r.y, w: sc.w + d.b * 2, h: sc.h + d.b + d.lab };
  return sc;
}

function drawScreen(ctx, env, m, sc) {
  var o = sc.outer, d = bezelDims(env);
  ctx.setColor(THEME.ink);
  ctx.fillRoundRect(o.x, o.y, o.w, o.h, U(env, 12));
  m.present(_px);
  if (ctx.setPaper) ctx.setPaper(false);
  if (ctx.setImageSmoothing) ctx.setImageSmoothing(false);
  ctx.drawImage(_img, sc.x, sc.y, sc.w, sc.h);
  if (ctx.setPaper) ctx.setPaper(true);
  // Printed on the bezel: the cart in the slot, score, speed.
  ctx.setColor(THEME.bg);
  ctx.setFont(FONT.label, 'mono');
  var ty = sc.y + sc.h + Math.floor((d.lab - FONT.label) / 2), hi = (env.state.hi || {})[m.name] || 0;
  var right = 'SCORE ' + m.score + (hi ? '  HI ' + hi : '') + (_clock.fps ? '  ' + _clock.fps + 'FPS' : '');
  var rw = ctx.measureText(right).width;
  ctx.fillText(right, sc.x + sc.w - rw, ty);
  ctx.fillText(('▶ ' + (m.name || '-')).toUpperCase(), sc.x, ty, Math.max(10, sc.w - rw - GAP * 2));
  ctx.setColor(THEME.ink);
  if (m.halted && m.error) {
    ctx.setFont(FONT.small);
    var lines = wrapText(ctx, 'HALT  ' + m.error, sc.w - GAP * 4, 3);
    var bh = lines.length * (FONT.small + 4) + GAP * 2, by = sc.y + sc.h - bh - GAP;
    ctx.setColor('#FFFFFF'); ctx.fillRect(sc.x + GAP, by, sc.w - GAP * 2, bh);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(sc.x + GAP, by, sc.w - GAP * 2, bh); ctx.setLineWidth(1);
    for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], sc.x + GAP * 2, by + GAP + i * (FONT.small + 4));
  }
}

// Pad geometry inside p: side = a column each side of the screen. B is the
// diameter of the round well each cluster sits in; the d-pad and the face
// caps fill 84% of it.
function padLayout(env, p, side) {
  var t = uiTouchSize(env, 52, { min: 44, max: 96 }), sh = Math.max(40, Math.round(t * 0.8));
  var pillH = t + FONT.label + GAP;     // a pill and its printed name
  var L = { btn: [] };
  function cluster(cx, cy, B) {
    var d = Math.round(B * 0.84);
    return { x: Math.round(cx - d / 2), y: Math.round(cy - d / 2), w: d, h: d, well: B / 2 };
  }
  if (side) {
    var colW = p.left.w;
    var B = Math.max(t * 2, Math.min(colW - GAP, p.left.h - sh - pillH - GAP * 4, t * 4));
    var bw = Math.min(colW - GAP, Math.round(B * 0.9));
    L.btn.push({ bit: 8, label: 'L', x: p.left.x + Math.floor((colW - bw) / 2), y: p.left.y, w: bw, h: sh });
    L.btn.push({ bit: 9, label: 'R', x: p.right.x + Math.floor((colW - bw) / 2), y: p.right.y, w: bw, h: sh });
    // wells below the middle, where thumbs rest holding a tablet sideways
    var top = p.left.y + sh + GAP, bot = p.left.y + p.left.h - pillH - GAP;
    var cy = Math.max(Math.round((top + bot) / 2), Math.min(bot - Math.round(B / 2) - GAP, Math.round(top + (bot - top) * 0.64)));
    L.dpad = cluster(p.left.x + colW / 2, cy, B);
    L.abxy = cluster(p.right.x + colW / 2, cy, B);
    var pw = Math.min(colW - GAP * 2, Math.round(t * 1.6));
    L.btn.push({ bit: 11, label: 'SELECT', pill: true, x: p.left.x + Math.floor((colW - pw) / 2), y: bot + GAP, w: pw, h: t });
    L.btn.push({ bit: 10, label: 'START', pill: true, x: p.right.x + Math.floor((colW - pw) / 2), y: bot + GAP, w: pw, h: t });
  } else {
    // Thumbs first: the wells sit at the bottom corners, as big as the
    // width allows. With height to spare (a phone in portrait) L/R get a
    // row over the wells and SELECT/START a row above that; short of it
    // (the split, a wide screen) L/R go in the middle column over them.
    var Bt = Math.min(Math.floor(p.w * 0.46), t * 4.2);
    var tall = p.h >= Bt + sh + pillH + GAP * 4;
    var B2 = Math.max(t * 2, Math.min(p.h - GAP * 2, Math.floor(p.w * (tall ? 0.46 : 0.36)), t * 4.2));
    var cy2 = p.y + p.h - GAP - Math.round(B2 / 2);
    L.dpad = cluster(p.x + B2 / 2, cy2, B2);
    L.abxy = cluster(p.x + p.w - B2 / 2, cy2, B2);
    if (tall) {
      var ry = cy2 - Math.round(B2 / 2) - GAP - sh, lw2 = Math.round(B2 * 0.8);
      L.btn.push({ bit: 8, label: 'L', x: p.x + Math.round((B2 - lw2) / 2), y: ry, w: lw2, h: sh });
      L.btn.push({ bit: 9, label: 'R', x: p.x + p.w - B2 + Math.round((B2 - lw2) / 2), y: ry, w: lw2, h: sh });
      var cxm = p.x + p.w / 2, pw3 = Math.round(t * 1.5), tp3 = t;
      var py3 = ry - GAP - FONT.label - tp3;
      L.btn.push({ bit: 11, label: 'SELECT', pill: true, x: Math.round(cxm - pw3 - GAP / 2), y: py3, w: pw3, h: tp3 });
      L.btn.push({ bit: 10, label: 'START', pill: true, x: Math.round(cxm + GAP / 2), y: py3, w: pw3, h: tp3 });
    } else {
      var midX = p.x + B2 + GAP, midW = p.x + p.w - B2 - GAP - midX, cx = midX + midW / 2;
      var bw2 = Math.min(Math.floor((midW - GAP) / 2), Math.round(t * 1.5));
      var sh2 = Math.min(sh, Math.round(B2 * 0.36));
      var tp = Math.max(U(env, 24), Math.min(t, B2 - sh2 - GAP * 2 - FONT.label));
      var gtop = cy2 - Math.round((sh2 + GAP + tp + FONT.label) / 2);
      L.btn.push({ bit: 8, label: 'L', x: Math.round(cx - bw2 - GAP / 2), y: gtop, w: bw2, h: sh2 });
      L.btn.push({ bit: 9, label: 'R', x: Math.round(cx + GAP / 2), y: gtop, w: bw2, h: sh2 });
      var py = gtop + sh2 + GAP;
      L.btn.push({ bit: 11, label: 'SELECT', pill: true, x: Math.round(cx - bw2 - GAP / 2), y: py, w: bw2, h: tp });
      L.btn.push({ bit: 10, label: 'START', pill: true, x: Math.round(cx + GAP / 2), y: py, w: bw2, h: tp });
    }
  }
  // A B X Y as on the SNES: X top, Y left, A right, B bottom.
  var q = L.abxy, c = q.w / 3;
  L.face = [
    { bit: 6, label: 'X', cx: q.x + q.w / 2, cy: q.y + c / 2, r: c * 0.46 },
    { bit: 7, label: 'Y', cx: q.x + c / 2, cy: q.y + q.h / 2, r: c * 0.46 },
    { bit: 4, label: 'A', cx: q.x + q.w - c / 2, cy: q.y + q.h / 2, r: c * 0.46 },
    { bit: 5, label: 'B', cx: q.x + q.w / 2, cy: q.y + q.h - c / 2, r: c * 0.46 },
  ];
  return L;
}

function inRect(r, x, y) { return x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h; }
function dpadBits(L, x, y) {
  var d = L.dpad, dx = x - (d.x + d.w / 2), dy = y - (d.y + d.h / 2), th = d.w / 6, b = 0;
  if (dx < -th) b |= 1 << 2; else if (dx > th) b |= 1 << 3;
  if (dy < -th) b |= 1 << 0; else if (dy > th) b |= 1 << 1;
  return b;
}
// The whole round well reacts: anywhere in the d-pad's well steers, and in
// the face well the nearest cap wins.
function inWell(c, x, y) {
  var dx = x - (c.x + c.w / 2), dy = y - (c.y + c.h / 2);
  return dx * dx + dy * dy <= c.well * c.well;
}
function wellRect(c) {
  return { x: c.x + c.w / 2 - c.well, y: c.y + c.h / 2 - c.well, w: c.well * 2, h: c.well * 2 };
}
function padBitsAt(L, x, y) {
  if (!L) return 0;
  if (inWell(L.dpad, x, y)) return dpadBits(L, x, y);
  if (inWell(L.abxy, x, y)) {
    var best = null, bd = 0;
    for (var i = 0; i < L.face.length; i++) {
      var f = L.face[i], dx = x - f.cx, dy = y - f.cy, dd = dx * dx + dy * dy;
      if (!best || dd < bd) { best = f; bd = dd; }
    }
    return 1 << best.bit;
  }
  for (var j = 0; j < L.btn.length; j++) {
    var b = L.btn[j];
    if (inRect({ x: b.x, y: b.y, w: b.w, h: b.h + (b.pill ? FONT.label + GAP : 0) }, x, y)) return 1 << b.bit;
  }
  return 0;
}
// Bits held by the fingers down right now (every finger where the host has
// env.touches, else the one the input kernel tracks).
function touchBits(env, L) {
  if (!L) return 0;
  var list = typeof env.touches === 'function' ? env.touches() || [] : [];
  if (!list.length) { var f = fingerDown(env); if (f) list = [f]; }
  var b = 0;
  for (var i = 0; i < list.length; i++) b |= padBitsAt(L, list[i].x, list[i].y);
  return b;
}

function arrow(ctx, cx, cy, s, dir) {
  var p = dir === 0 ? [cx, cy - s, cx - s, cy + s * 0.6, cx + s, cy + s * 0.6]
    : dir === 1 ? [cx, cy + s, cx - s, cy - s * 0.6, cx + s, cy - s * 0.6]
    : dir === 2 ? [cx - s, cy, cx + s * 0.6, cy - s, cx + s * 0.6, cy + s]
    : [cx + s, cy, cx - s * 0.6, cy - s, cx - s * 0.6, cy + s];
  ctx.fillPolygon(p);
}

function drawPad(ctx, env, L, bits) {
  var lw = uiLine(env, 2);
  ctx.setColor(THEME.ink);
  // d-pad: a raised black cross in a round well; a held arm goes white
  var d = L.dpad, c = d.w / 3, cx = d.x + d.w / 2, cy = d.y + d.h / 2, rr = Math.max(2, Math.round(c * 0.18));
  ctx.setAntialias(true);
  ctx.setLineWidth(lw);
  ctx.drawCircle(cx, cy, d.well - 1);
  ctx.setLineWidth(1);
  ctx.setAntialias(false);
  ctx.fillRoundRect(Math.round(d.x), Math.round(d.y + c), Math.round(d.w), Math.round(c), rr);
  ctx.fillRoundRect(Math.round(d.x + c), Math.round(d.y), Math.round(c), Math.round(d.h), rr);
  var arms = [[1, 0, 0], [1, 2, 1], [0, 1, 2], [2, 1, 3]], ins = Math.max(2, U(env, 3)), as = c * 0.22;
  for (var i = 0; i < arms.length; i++) {
    var ax = d.x + arms[i][0] * c, ay = d.y + arms[i][1] * c, held = bits & (1 << arms[i][2]);
    if (held) {
      ctx.setColor(THEME.bg);
      ctx.fillRect(Math.round(ax + ins), Math.round(ay + ins), Math.round(c - ins * 2), Math.round(c - ins * 2));
      ctx.setColor(THEME.ink);
    } else ctx.setColor(THEME.bg);
    ctx.setAntialias(true);
    arrow(ctx, ax + c / 2, ay + c / 2, as, arms[i][2]);
    ctx.setAntialias(false);
    ctx.setColor(THEME.ink);
  }
  ctx.setColor(THEME.bg);
  ctx.setAntialias(true);
  ctx.setLineWidth(uiLine(env, 1));
  ctx.drawCircle(cx, cy, c * 0.22);
  ctx.setLineWidth(1);
  ctx.setAntialias(false);
  ctx.setColor(THEME.ink);
  // keep: ids are focus-neutral, so the pad plays while the agent pane
  // keeps the keyboard.
  var dw = wellRect(d);
  env.hitZone(dw.x, dw.y, dw.w, dw.h, 'keep:pad:dpad');

  // face caps in their own well: black when up, white (pressed in) when held
  var q = L.abxy;
  ctx.setAntialias(true);
  ctx.setLineWidth(lw);
  ctx.drawCircle(q.x + q.w / 2, q.y + q.h / 2, q.well - 1);
  ctx.setLineWidth(1);
  ctx.setFont(Math.max(FONT.small, Math.min(FONT.title, Math.floor(c * 0.42))), 'bold');
  for (var j = 0; j < L.face.length; j++) {
    var f = L.face[j], on = bits & (1 << f.bit);
    ctx.setAntialias(true);
    if (on) {
      ctx.setLineWidth(Math.max(RULE, uiLine(env, 3)));
      ctx.drawCircle(f.cx, f.cy, f.r - 1);
      ctx.setLineWidth(1);
    } else ctx.fillCircle(f.cx, f.cy, f.r);
    ctx.setAntialias(false);
    ctx.setColor(on ? THEME.ink : THEME.bg);
    ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
    ctx.fillText(f.label, f.cx, f.cy);
    ctx.setTextAlign('left'); ctx.setTextBaseline('top');
    ctx.setColor(THEME.ink);
  }
  ctx.setAntialias(false);
  var qw = wellRect(q);
  env.hitZone(qw.x, qw.y, qw.w, qw.h, 'keep:pad:face');

  for (var k = 0; k < L.btn.length; k++) {
    var b = L.btn[k], hb = bits & (1 << b.bit);
    if (b.pill) {
      // rubber pill, its name printed under it
      var ph = Math.max(U(env, 12), Math.round(b.h * 0.32)), pyy = b.y + Math.floor((b.h - ph) / 2);
      if (hb) { ctx.setLineWidth(RULE); ctx.strokeRect(b.x, pyy, b.w, ph); ctx.setLineWidth(1); }
      else ctx.fillRoundRect(b.x, pyy, b.w, ph, Math.floor(ph / 2));
      fitFont(ctx, b.label, b.w + GAP - 2, FONT.label, FONT.tiny, 'mono', 1);  // side by side: SELECT must not run into START
      ctx.setTextAlign('center');
      ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h);
      ctx.setTextAlign('left');
      env.hitZone(b.x, b.y, b.w, b.h + FONT.label + GAP, 'keep:pad:' + b.bit);
    } else {
      // shoulder key: a bumper with a rounded top edge
      var r2 = Math.floor(b.h / 2);
      if (hb) ctx.fillRoundRect(b.x, b.y, b.w, b.h, r2);
      else {
        ctx.fillRoundRect(b.x, b.y, b.w, b.h, r2);
        ctx.setColor(THEME.bg);
        ctx.fillRoundRect(b.x + RULE, b.y + RULE, b.w - RULE * 2, b.h - RULE * 2, Math.max(0, r2 - RULE));
        ctx.setColor(THEME.ink);
      }
      ctx.setColor(hb ? THEME.bg : THEME.ink);
      ctx.setFont(FONT.body, 'bold');
      ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
      ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2);
      ctx.setTextAlign('left'); ctx.setTextBaseline('top');
      ctx.setColor(THEME.ink);
      env.hitZone(b.x, b.y, b.w, b.h, 'keep:pad:' + b.bit);
    }
  }
  if (L.grille) grille(ctx, env, L.grille.x, L.grille.y, L.grille.w, L.grille.h);
  ctx.setLineWidth(1);
}

// What the pad needs: below the screen (a well of 3 touch sizes, L/R in
// the middle), or beside it (a column a well wide on each side).
function padNeeds(env) {
  var t = uiTouchSize(env, 52, { min: 44, max: 96 });
  return { t: t, below: GAP * 3 + t * 3, col: t * 3 + GAP * 2 };
}

// Pad below or beside the screen: whichever gives the bigger screen.
function playLayout(env, r) {
  var n = padNeeds(env), d = bezelDims(env);
  var sBelow = Math.min((r.w - d.b * 2) / SW, (r.h - n.below - d.b - d.lab) / SH);
  var colW = Math.max(n.col, Math.floor(r.w * 0.16));
  var sSide = Math.min((r.w - colW * 2 - d.b * 2) / SW, (r.h - d.b - d.lab) / SH);
  return sSide > sBelow * 1.05 ? { side: true, colW: colW } : { side: false };
}

// Does a usable screen fit beside or above the pad in r? Not on a phone
// split with the keyboard up: then the screen plays alone (typing to the
// agent, watching the game), and the pad comes back with the room.
function padFits(env, r) {
  var n = padNeeds(env), d = bezelDims(env), colW = Math.max(n.col, Math.floor(r.w * 0.16));
  var sBelow = Math.min((r.w - d.b * 2) / SW, (r.h - n.below - d.b - d.lab) / SH);
  var sSide = Math.min((r.w - colW * 2 - d.b * 2) / SW, (r.h - d.b - d.lab) / SH);
  return Math.max(sBelow, sSide) * SH >= Math.max(U(env, 96), r.h * 0.35);
}

function drawPlay(ctx, env, m, r) {
  var L = playLayout(env, r);
  if (L.side) {
    var colW = L.colW;
    var mid = { x: r.x + colW, y: r.y, w: r.w - colW * 2, h: r.h };
    var sc = screenIn(env, mid, r.h);
    var dy = Math.floor((r.h - sc.outer.h) / 2);
    sc.y += dy; sc.outer.y += dy;
    drawScreen(ctx, env, m, sc);
    return { left: { x: r.x, y: r.y, w: colW, h: r.h }, right: { x: r.x + r.w - colW, y: r.y, w: colW, h: r.h }, side: true };
  }
  var sc2 = screenIn(env, r, r.h - padNeeds(env).below);
  drawScreen(ctx, env, m, sc2);
  var py = sc2.outer.y + sc2.outer.h + GAP * 2;
  return { x: r.x, y: py, w: r.w, h: r.y + r.h - py, side: false };
}

// Height the console wants at width w: a full-width screen, the pad below,
// the brand strip and the key bank (for sizing the split).
function consoleHeight(env, w) {
  var d = bezelDims(env), inner = w - GAP * 2 - U(env, 26) * 2;
  var tabH = uiTouchSize(env, 44, { min: 40, max: 72 });
  return Math.ceil((inner - d.b * 2) / SW * SH) + d.b + d.lab + padNeeds(env).below +
    uiTouchSize(env, 40, { min: 36, max: 56 }) + GAP + tabH + GAP * 2 + U(env, 20) + GAP;
}

function drawRepl(ctx, env, m, r) {
  var s = env.state;
  var sc = screenIn(env, r, Math.floor(r.h * 0.42));
  drawScreen(ctx, env, m, sc);
  var fh = uiTouchSize(env, 52, { min: 44, max: 80 });
  var kb = (env.system && env.system.keyboardInset) || 0;
  var fy = Math.min(r.y + r.h, env.h - kb) - fh;
  var runW = Math.max(72, Math.floor(r.w * 0.18));
  drawTextField(ctx, env, s.draft || '', r.x, fy, r.w - runW - GAP, fh, 'repl',
    { focused: s.focus === 'repl', placeholder: ': sq dup * ;  7 sq .' });
  env.cache('_fieldRect:repl', [r.x, fy, r.w - runW - GAP, fh]);
  capKey(ctx, env, 'RUN', r.x + r.w - runW, fy, runW, fh, 'repl:run', true);
  // the console's printout: a paper strip, newest line at the bottom
  var top = sc.outer.y + sc.outer.h + GAP, bot = fy - GAP;
  ctx.setLineWidth(RULE); ctx.strokeRect(r.x, top, r.w, bot - top); ctx.setLineWidth(1);
  ctx.setFont(FONT.small, 'mono');
  var lh = FONT.small + 4, inner = GAP, rows = Math.max(1, Math.floor((bot - top - inner * 2) / lh));
  var log = [], cw = ctx.measureText('M').width, cols = Math.max(10, Math.floor((r.w - inner * 2) / cw));
  for (var i = 0; i < m.log.length; i++) {
    var l = m.log[i];
    do { log.push(l.slice(0, cols)); l = l.slice(cols); } while (l.length);
  }
  var back = Math.max(0, Math.min(s.logBack || 0, log.length - rows));
  var start = Math.max(0, log.length - rows - back);
  ctx.setColor(THEME.ink);
  for (var k = 0; k < rows && start + k < log.length; k++) ctx.fillText(log[start + k], r.x + inner, top + inner + k * lh);
  env.hitZone(r.x, top, r.w, bot - top, 'repl:log');
}

function drawCode(ctx, env, m, r) {
  var s = env.state, bh = uiTouchSize(env, 48, { min: 44, max: 72 });
  ctx.setFont(FONT.small, 'mono');
  var inner = GAP, lh = FONT.small + 4, cw = ctx.measureText('M').width;
  var cols = Math.max(10, Math.floor((r.w - inner * 2 - cw * 4) / cw));
  var lines = [], src = String(m.src || '').split('\n');
  for (var i = 0; i < src.length; i++) {
    var l = src[i], first = true;
    do { lines.push({ n: first ? i + 1 : 0, t: l.slice(0, cols) }); l = l.slice(cols); first = false; } while (l.length);
  }
  var boxH = r.h - bh - GAP * 2;
  ctx.setLineWidth(RULE); ctx.strokeRect(r.x, r.y, r.w, boxH); ctx.setLineWidth(1);
  var rows = Math.max(1, Math.floor((boxH - inner * 2) / lh)), pages = Math.max(1, Math.ceil(lines.length / rows));
  var page = Math.max(0, Math.min(s.codePage || 0, pages - 1));
  s.codePage = page;
  ctx.setColor(THEME.ink);
  for (var k = 0; k < rows; k++) {
    var ln = lines[page * rows + k];
    if (!ln) break;
    if (ln.n) ctx.fillText(String(ln.n), r.x + inner + cw * 3 - ctx.measureText(String(ln.n)).width, r.y + inner + k * lh);
    ctx.fillText(ln.t, r.x + inner + cw * 4, r.y + inner + k * lh);
  }
  keyBank(ctx, env, { x: r.x, y: r.y + r.h - bh, w: r.w, h: bh }, [
    { label: '◀', id: 'code:prev' }, { label: (page + 1) + '/' + pages, id: 'code:page' },
    { label: '▶', id: 'code:next' }, { label: 'REFLASH', id: 'code:flash' }]);
}

function centerTextIn(ctx, t, x, y, w, h) {
  ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
  ctx.fillText(t, x + w / 2, y + h / 2);
  ctx.setTextAlign('left'); ctx.setTextBaseline('top');
}

// A cartridge: notched top corners, grip ridges, a label sticker. The one in
// the slot has its sticker inverted.
// "\ SNAKE -- d-pad steers, A restarts" -> "d-pad steers, A restarts"
var _blurbs = {};
function blurb(env, name) {
  if (_blurbs[name] != null) return _blurbs[name];
  var src = Forth.readCart(env, name) || '', m = /^\s*\\\s*(.*)$/m.exec(src), t = m ? m[1] : '';
  t = t.replace(/^[A-Z0-9 _-]+--\s*/, '');
  return (_blurbs[name] = t);
}

function cartridge(ctx, env, x, y, w, h, c, inSlot, hi) {
  var n = Math.round(Math.min(w, h) * 0.12), t = uiLine(env, 3);
  var outer = [x + n, y, x + w - n, y, x + w, y + n, x + w, y + h, x, y + h, x, y + n];
  var inner = [x + n + t * 0.4, y + t, x + w - n - t * 0.4, y + t, x + w - t, y + n + t * 0.4, x + w - t, y + h - t, x + t, y + h - t, x + t, y + n + t * 0.4];
  ctx.setColor(THEME.ink); ctx.fillPolygon(outer);
  ctx.setColor(THEME.bg); ctx.fillPolygon(inner);
  ctx.setColor(THEME.ink);
  var rg = Math.max(3, U(env, 4)), gy = y + U(env, 10);
  for (var i = 0; i < 3; i++) ctx.fillRect(x + w * 0.3, gy + i * rg * 2, w * 0.4, Math.max(2, Math.round(rg / 2)));
  var sx = x + w * 0.1, sy = gy + rg * 6, sw = w * 0.8, sh = y + h - sy - U(env, 10);
  if (inSlot) ctx.fillRect(sx, sy, sw, sh);
  else { ctx.setLineWidth(RULE); ctx.strokeRect(sx, sy, sw, sh); ctx.setLineWidth(1); }
  ctx.setColor(inSlot ? THEME.bg : THEME.ink);
  ctx.setFont(Math.min(FONT.title, Math.max(FONT.small, Math.floor(sh * 0.3))), 'bold');
  ctx.setTextAlign('center');
  ctx.fillText(String(c.title).toUpperCase(), sx + sw / 2, sy + U(env, 6), sw - GAP);
  var bl = blurb(env, c.name);
  if (bl) {
    ctx.setFont(FONT.small);
    var tl = Math.min(FONT.title, Math.max(FONT.small, Math.floor(sh * 0.3))) + U(env, 12);
    var maxL = Math.max(0, Math.floor((sh - tl - FONT.label - U(env, 12)) / (FONT.small + 4)));
    var bls = maxL ? wrapText(ctx, bl, sw - GAP * 2, maxL) : [];
    for (var bi = 0; bi < bls.length; bi++) ctx.fillText(bls[bi], sx + sw / 2, sy + tl + bi * (FONT.small + 4));
  }
  ctx.setFont(FONT.label, 'mono');
  ctx.fillText((c.builtin ? 'FS-16' : 'SAVED') + (hi ? '  HI ' + hi : '') + (inSlot ? '  ▶' : ''),
    sx + sw / 2, sy + sh - FONT.label - U(env, 6), sw - GAP);
  ctx.setTextAlign('left');
  ctx.setColor(THEME.ink);
  env.hitZone(x, y, w, h, 'cart:' + c.name);
}

function drawCarts(ctx, env, m, r) {
  var s = env.state, list = Forth.listCarts(env), bh = uiTouchSize(env, 52, { min: 44, max: 80 });
  var cols = r.w >= U(env, 560) ? 4 : r.w >= U(env, 380) ? 3 : 2;
  var cw = Math.floor((r.w - GAP * (cols - 1)) / cols), ch = Math.min(Math.round(cw * 1.1), r.h - bh - GAP * 2);
  var rowsN = Math.max(1, Math.floor((r.h - bh - GAP * 2 + GAP) / (ch + GAP))), per = rowsN * cols;
  var pages = Math.max(1, Math.ceil(list.length / per)), page = Math.max(0, Math.min(s.cartPage || 0, pages - 1));
  s.cartPage = page;
  for (var i = 0; i < per; i++) {
    var c = list[page * per + i];
    if (!c) break;
    cartridge(ctx, env, r.x + (i % cols) * (cw + GAP), r.y + Math.floor(i / cols) * (ch + GAP), cw, ch, c,
      c.name === m.name, (s.hi || {})[c.name]);
  }
  keyBank(ctx, env, { x: r.x, y: r.y + r.h - bh, w: r.w, h: bh }, [
    { label: s.mute ? 'SOUND OFF' : 'SOUND ON', id: 'mute', on: !s.mute },
    { label: m.paused ? 'PAUSED' : 'PAUSE', id: 'pause', on: m.paused },
    pages > 1 ? { label: 'MORE ' + (page + 1) + '/' + pages, id: 'carts:next' } : { label: 'SAVE', id: 'carts:save' }]);
}

// ---- the frame clock --------------------------------------------------------------------
function runFrames(env, m, active) {
  var now = Date.now();
  if (!_clock.t || now - _clock.t > 500) { _clock.t = now; _clock.acc = 0; }
  _clock.acc += now - _clock.t; _clock.t = now;
  m.liveAt = now;
  if (!active || m.paused || m.halted || m.lookup('update') < 0) { _clock.acc = 0; _clock.fps = 0; return false; }
  var max = ink(env) ? 15 : 4, n = 0, sfx = [], tones = [];
  while (_clock.acc >= FRAME_MS && n < max) {
    m.step(); n++;
    _clock.acc -= FRAME_MS;
    sfx = sfx.concat(m.sfx); tones = tones.concat(m.tones);
    if (m.halted) break;
  }
  if (_clock.acc > FRAME_MS * max) _clock.acc = 0;
  _clock.n += n;
  if (now - _clock.t0 >= 1000) { _clock.fps = Math.round(_clock.n * 1000 / (now - _clock.t0)); _clock.n = 0; _clock.t0 = now; }
  playSounds(env, sfx, tones);
  var hi = env.state.hi || (env.state.hi = {});
  if (m.score > (hi[m.name] || 0)) hi[m.name] = m.score;
  return true;
}

function flashCart(env, src, name) {
  var m = Forth.boot(env);
  var r = m.flash(src, name);
  Forth.remember(env, m);
  env.state.codePage = 0;
  return r;
}

module.exports = {
  name: 'app.forthstation',

  init: function (env) {
    initState(env, { tab: 'play', split: false, mute: false, hi: {}, draft: '', focus: null, agents: {}, logBack: 0 });
    Forth.boot(env);
  },

  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      var s = env.state, m = Forth.boot(env), inp = env.input || {}, hit = inp.hit, key = inp.key;
      if (hit && hit.indexOf('tab:') === 0) { s.tab = hit.slice(4); s.focus = s.tab === 'repl' ? 'repl' : null; return true; }
      if (hit === 'ai') { if (s.split) s.split = false; else openAgent(env, false); return true; }
      if (hit === 'ai:new') { openAgent(env, true); return true; }
      if (hit === 'ai:hide') { s.split = false; return true; }
      // The split's divider: a drag moves it, remembered as a fraction.
      var dg = inp.drag;
      if (_split && dg && (dg.active || dg.ended) && inRect(_split.zone, dg.startX, dg.startY)) {
        var f = ((_split.wide ? dg.x : dg.y) - _split.from) / _split.span;
        s.splitFrac = Math.round(Math.max(0.3, Math.min(0.85, f)) * 1000) / 1000;
        return true;
      }
      if (hit === 'keep:split') return false;
      if (hit === 'keep:hidepad') { s.hidePad = !s.hidePad; return true; }
      if (hit && hit.indexOf('keep:pad:') === 0) {
        var p = hit.slice(9), t = inp.touch || {};
        var b = p === 'dpad' || p === 'face' ? padBitsAt(_pad, t.x, t.y) : 1 << +p;
        for (var i = 0; i < 12; i++) if (b & (1 << i)) m.press(i, 5);
        return true;
      }
      if (hit && hit.indexOf('cart:') === 0) {
        var name = hit.slice(5), src = Forth.readCart(env, name);
        if (src != null) { flashCart(env, src, name); s.tab = 'play'; }
        return true;
      }
      if (hit === 'carts:next') { s.cartPage = (s.cartPage || 0) + 1; return true; }
      if (hit === 'carts:save') { Forth.saveCart(env, m.name, m.src); m.say('-- saved ' + m.name + '.4th'); return true; }
      if (hit === 'mute') { s.mute = !s.mute; return true; }
      if (hit === 'pause') { m.paused = !m.paused; return true; }
      if (hit === 'code:prev') { s.codePage = Math.max(0, (s.codePage || 0) - 1); return true; }
      if (hit === 'code:next') { s.codePage = (s.codePage || 0) + 1; return true; }
      if (hit === 'code:page') return false;
      if (hit === 'code:flash') { flashCart(env, m.src, m.name); s.tab = 'play'; return true; }

      if (s.tab === 'repl') {
        if (inp.swipe && inp.swipe.dir && !inp.swipe.active) {
          if (inp.swipe.dir === 'down') { s.logBack = (s.logBack || 0) + 8; return true; }
          if (inp.swipe.dir === 'up') { s.logBack = Math.max(0, (s.logBack || 0) - 8); return true; }
        }
        var go = hit === 'repl:run';
        if (!go) {
          var f = fieldInput(env, s, 'draft', { id: 'repl', focusKey: 'focus', focusValue: 'repl' });
          if (f.submitted) go = true;
          else if (f.changed) return true;
        }
        if (go) {
          var line = String(s.draft || '').trim();
          if (line) { m.eval(line); s.draft = ''; s.logBack = 0; }
          return true;
        }
        if (s.focus === 'repl' && (key === 'Escape' || key === 'Back')) { s.focus = null; return claimed(true); }
      }

      if (s.tab === 'play' && key && KEYMAP[key] != null && !inp.ctrl) {
        m.press(KEYMAP[key], KEY_FRAMES);
        return false;
      }
      if (key === 'p' && s.tab === 'play') { m.paused = !m.paused; return true; }
      if (handleBack(env)) return true;
      return false;
    });
  },

  render: function (ctx, env) {
    var s = env.state, m = Forth.boot(env), W = env.w, H = env.h;
    ctx.clear(THEME.bg);
    // No app header: the faceplate's brand strip is the title bar (Back is
    // a key on it), so the console starts under the status bar / notch.
    if (typeof setAppTask === 'function') setAppTask(env, 'ForthStation');
    var showBack = !isEmbedded(env) && !atStandaloneRoot(env);
    var top = uiHeaderTopInset(env) + Math.floor(GAP / 2);
    var game = { x: 0, y: top, w: W, h: H - top }, term = null;
    _split = null;
    if (s.split) {
      var wide = W >= H, kb = wide ? 0 : Math.max(0, (env.system && env.system.keyboardInset) || 0);
      var span = wide ? W : H - top, frac = s.splitFrac;
      if (!frac) frac = wide ? 0.56
        // the console as tall as a full-width screen wants, the agent the rest
        : Math.max(0.55, Math.min(0.72, consoleHeight(env, W) / span));
      var cut = Math.round(span * frac);
      // Soft keyboard up: the split moves above it, so the agent stays seen.
      if (kb) cut = Math.min(cut, Math.floor((H - top - kb) * 0.55));
      var gz = U(env, 8);
      if (wide) {
        game = { x: 0, y: top, w: cut, h: H - top };
        term = { x: cut, y: top, w: W - cut, h: H - top };
        _split = { wide: true, from: 0, span: span, zone: { x: cut - GAP - gz, y: top, w: GAP + gz * 2, h: H - top } };
      } else {
        game = { x: 0, y: top, w: W, h: cut };
        term = { x: 0, y: top + cut, w: W, h: H - top - cut };
        _split = { wide: false, from: top, span: span, zone: { x: 0, y: top + cut - GAP - gz, w: W, h: GAP + gz * 2 } };
      }
    }

    // The console: faceplate, brand strip + lamps, content, the key bank.
    var face = plate(ctx, env, { x: game.x + GAP, y: game.y, w: game.w - GAP * 2, h: game.h - GAP });
    var running = !m.paused && !m.halted && m.lookup('update') >= 0;
    ctx.setColor(THEME.ink);
    var padKey = s.tab === 'play';
    var keys = TABS.map(function (t) { return { label: t[1].toUpperCase(), id: 'tab:' + t[0], on: s.tab === t[0] }; });
    keys.push({ label: 'AI', id: 'ai', on: s.split });
    // A wide console (an iPad sideways) has the tab keys in the top strip, so
    // the screen gets the bottom row too; otherwise they are a bank below.
    var stripKeys = game.w > game.h && face.w >= U(env, 900);
    var rowH = showBack || padKey || stripKeys ? uiTouchSize(env, 40, { min: 36, max: 56 }) : FONT.label + GAP;
    var ty = face.y + Math.floor((rowH - FONT.label) / 2), bx = face.x;
    if (showBack) {
      var bkW = Math.round(rowH * 1.4);
      capKey(ctx, env, '◀', face.x, face.y, bkW, rowH, 'back_btn', false);
      bx += bkW + GAP;
    }
    if (padKey) {
      // PAD latched = the pad is out; off = the screen alone.
      var pkW = Math.round(rowH * 1.6);
      capKey(ctx, env, 'PAD', bx, face.y, pkW, rowH, 'keep:hidepad', !s.hidePad);
      bx += pkW + GAP;
    }
    var rx = face.x + face.w;
    if (stripKeys) {
      var bankW = Math.min(Math.floor(face.w * 0.5), keys.length * U(env, 96));
      rx -= bankW;
      keyBank(ctx, env, { x: rx, y: face.y, w: bankW, h: rowH }, keys);
      rx -= GAP * 2;
    }
    var lx = lamp(ctx, env, rx, ty, m.halted, 'HALT');
    lx = lamp(ctx, env, lx, ty, running, m.paused ? 'PAUSE' : 'RUN');
    ctx.setFont(FONT.label, 'bold');
    ctx.fillText('FORTHSTATION 16', bx, ty, Math.max(10, lx - bx - GAP));
    var bw0 = ctx.measureText('FORTHSTATION 16 ').width;
    ctx.setFont(FONT.label, 'mono');
    if (bx + bw0 + ctx.measureText('· BERRRFORTH').width < lx - GAP) ctx.fillText('· BERRRFORTH', bx + bw0, ty);
    var tabH = stripKeys ? 0 : uiTouchSize(env, 44, { min: 40, max: 72 });
    var inner = { x: face.x, y: face.y + rowH + GAP, w: face.w, h: 0 };
    inner.h = face.y + face.h - (stripKeys ? 0 : tabH + GAP) - GAP - inner.y;
    if (!stripKeys) keyBank(ctx, env, { x: face.x, y: face.y + face.h - tabH, w: face.w, h: tabH }, keys);
    var showsScreen = s.tab === 'play' || s.tab === 'repl';
    var bits = 0;
    if (s.tab === 'play') {
      // Fingers on the pad first (from the last layout), then the vblanks.
      bits = touchBits(env, _pad);
      m.held = bits;
    } else m.held = 0;
    runFrames(env, m, showsScreen);

    if (s.tab === 'play' && (s.hidePad || !padFits(env, inner))) {
      // PAD off: the screen alone, as big as the faceplate allows (keys play).
      _pad = null;
      var so = screenIn(env, inner, inner.h), sdy = Math.floor((inner.h - so.outer.h) / 2);
      so.y += sdy; so.outer.y += sdy;
      drawScreen(ctx, env, m, so);
    } else if (s.tab === 'play') {
      var padArea = drawPlay(ctx, env, m, inner);
      _pad = padLayout(env, padArea, padArea.side);
      drawPad(ctx, env, _pad, m.cur | bits);
    } else {
      _pad = null;
      if (s.tab === 'repl') drawRepl(ctx, env, m, inner);
      else if (s.tab === 'code') drawCode(ctx, env, m, inner);
      else drawCarts(ctx, env, m, inner);
    }

    if (term) {
      // The agent's monitor: a plate with a LINK lamp, NEW / HIDE keys and
      // the terminal behind the glass. It runs to the screen's bottom edge,
      // which the terminal's soft-keyboard math assumes.
      var a = agentOf(env, m.name);
      if (!a && (a = latestAgent(env))) s.agents[m.name] = a;
      if (s.splitCart !== m.name) {
        // Another cart is in the slot: show its session, if it has one.
        s.splitCart = m.name;
        if (a && a.sessionId) { _revived[m.name] = true; resumeAgent(env, a); }
      }
      var tab = a ? agentTab(env, a) : null;
      if (a && tab != null) a.tab = tab;
      // After a restart the session is saved (state.agents) but no tab runs
      // it (sessionTabs dies with the process): resume it, once per process.
      if (a && a.sessionId && tab == null && !_revived[m.name]) {
        _revived[m.name] = true;
        resumeAgent(env, a);
      }
      var mon = plate(ctx, env, { x: term.x + (W >= H ? 0 : GAP), y: term.y, w: term.w - (W >= H ? GAP : GAP * 2), h: term.h + U(env, 30) });
      var kh = uiTouchSize(env, 40, { min: 36, max: 60 }), kw = Math.max(64, Math.floor(mon.w * 0.16));
      capKey(ctx, env, a ? 'NEW' : 'START', mon.x + mon.w - kw * 2 - U(env, 4), mon.y, kw, kh, 'ai:new', !a);
      capKey(ctx, env, 'HIDE', mon.x + mon.w - kw, mon.y, kw, kh, 'ai:hide', false);
      var ly = mon.y + Math.floor((kh - FONT.label) / 2);
      var lr = lamp(ctx, env, mon.x + mon.w - kw * 2 - GAP * 2, ly, tab != null, 'LINK');
      ctx.setFont(FONT.label, 'mono');
      var label = a ? (AGENTS.label(a.provider) + ' · ' + m.name + (a.sessionId ? ' · ' + a.sessionId.slice(0, 8) : '')).toUpperCase()
        : ('NO AI SESSION FOR ' + m.name).toUpperCase();
      ctx.fillText(label, mon.x, ly, Math.max(10, lr - mon.x));
      var gy = mon.y + kh + GAP, glass = { x: mon.x - U(env, 6), y: gy, w: mon.w + U(env, 12), h: H - gy };
      ctx.setColor(THEME.ink);
      ctx.fillRoundRect(glass.x, glass.y, glass.w, glass.h, U(env, 10));
      var bz = U(env, 6);
      env.render('app.terminal@full()', { x: glass.x + bz, y: glass.y + bz, w: glass.w - bz * 2, h: H - glass.y - bz, embedded: true });
      // The divider's grip, over both plates' edges (registered last: it wins).
      var z = _split.zone, gl = U(env, 48), gt = Math.max(3, U(env, 4));
      ctx.setColor(THEME.ink);
      if (_split.wide) ctx.fillRoundRect(z.x + Math.floor((z.w - gt) / 2), z.y + Math.floor((z.h - gl) / 2), gt, gl, Math.floor(gt / 2));
      else ctx.fillRoundRect(Math.floor((z.w - gl) / 2), z.y + Math.floor((z.h - gt) / 2), gl, gt, Math.floor(gt / 2));
      env.hitZone(z.x, z.y, z.w, z.h, 'keep:split');
    }

    if (showsScreen && running) env.timer(ink(env) ? 250 : 16);
  },

  destroy: function (env) {
    if (env.cancelTimers) env.cancelTimers();
    if (_out) { try { _out.stop(env); } catch (e) {} }
    var m = Forth.machine();
    m.held = 0; m.liveAt = 0;
  },
};
