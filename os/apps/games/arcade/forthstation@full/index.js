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
var _out = null;       // PCM stream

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
    "eval --code '<forth>' (REPL), flash --code '<cart source>' --name NAME --save 1, flash --cart snake, " +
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
  return s.agents[cart] || null;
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
  s.splitCart = m.name;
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
  if (s >= 2) s = Math.floor(s);
  var w = Math.floor(SW * s), h = Math.floor(SH * s);
  return { x: r.x + Math.floor((r.w - w) / 2), y: r.y, w: w, h: h, s: s };
}

// Pad geometry inside rect p: side = columns left/right of the screen.
function padLayout(env, p, side) {
  var t = uiTouchSize(env, 52, { min: 44, max: 96 });
  var L = {};
  if (side) {
    var colW = p.left.w, d = Math.min(colW - GAP * 2, p.left.h - t * 2 - GAP * 4, t * 3.2);
    L.dpad = { x: p.left.x + Math.floor((colW - d) / 2), y: p.left.y + Math.floor((p.left.h - d) / 2), w: d, h: d };
    L.abxy = { x: p.right.x + Math.floor((colW - d) / 2), y: L.dpad.y, w: d, h: d };
    var bw = Math.min(colW - GAP * 2, t * 2.2);
    L.btn = [
      { bit: 8, label: 'L', x: p.left.x + Math.floor((colW - bw) / 2), y: p.left.y + GAP, w: bw, h: t },
      { bit: 9, label: 'R', x: p.right.x + Math.floor((colW - bw) / 2), y: p.right.y + GAP, w: bw, h: t },
      { bit: 11, label: 'Select', x: p.left.x + Math.floor((colW - bw) / 2), y: p.left.y + p.left.h - t - GAP, w: bw, h: t },
      { bit: 10, label: 'Start', x: p.right.x + Math.floor((colW - bw) / 2), y: p.right.y + p.right.h - t - GAP, w: bw, h: t },
    ];
  } else {
    var d2 = Math.min(p.h - GAP * 2, Math.floor(p.w * 0.36), t * 3.6);
    var midW = p.w - d2 * 2 - PAD * 2;
    L.dpad = { x: p.x + PAD, y: p.y + Math.floor((p.h - d2) / 2), w: d2, h: d2 };
    L.abxy = { x: p.x + p.w - PAD - d2, y: L.dpad.y, w: d2, h: d2 };
    var bw2 = Math.max(40, Math.min(midW - GAP, t * 2.2)), cx = p.x + Math.floor((p.w - bw2) / 2);
    var bh = Math.min(t, Math.floor((p.h - GAP * 5) / 4));
    var y0 = p.y + Math.floor((p.h - (bh * 4 + GAP * 3)) / 2);
    L.btn = [
      { bit: 8, label: 'L', x: cx, y: y0, w: bw2, h: bh },
      { bit: 9, label: 'R', x: cx, y: y0 + bh + GAP, w: bw2, h: bh },
      { bit: 11, label: 'Select', x: cx, y: y0 + (bh + GAP) * 2, w: bw2, h: bh },
      { bit: 10, label: 'Start', x: cx, y: y0 + (bh + GAP) * 3, w: bw2, h: bh },
    ];
  }
  // ABXY diamond (SNES): X top, Y left, A right, B bottom.
  var q = L.abxy, c = q.w / 3;
  L.face = [
    { bit: 6, label: 'X', cx: q.x + q.w / 2, cy: q.y + c / 2, r: c * 0.48 },
    { bit: 7, label: 'Y', cx: q.x + c / 2, cy: q.y + q.h / 2, r: c * 0.48 },
    { bit: 4, label: 'A', cx: q.x + q.w - c / 2, cy: q.y + q.h / 2, r: c * 0.48 },
    { bit: 5, label: 'B', cx: q.x + q.w / 2, cy: q.y + q.h - c / 2, r: c * 0.48 },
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
function padBitsAt(L, x, y) {
  if (!L) return 0;
  if (inRect(L.dpad, x, y)) return dpadBits(L, x, y);
  for (var i = 0; i < L.face.length; i++) {
    var f = L.face[i], dx = x - f.cx, dy = y - f.cy;
    if (dx * dx + dy * dy <= f.r * f.r * 1.6) return 1 << f.bit;
  }
  for (var j = 0; j < L.btn.length; j++) if (inRect(L.btn[j], x, y)) return 1 << L.btn[j].bit;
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

// ---- drawing -------------------------------------------------------------------------
function drawScreen(ctx, env, m, r) {
  ctx.setColor('#000000');
  ctx.fillRect(r.x - 2, r.y - 2, r.w + 4, r.h + 4);
  m.present(_px);
  if (ctx.setPaper) ctx.setPaper(false);
  if (ctx.setImageSmoothing) ctx.setImageSmoothing(false);
  ctx.drawImage(_img, r.x, r.y, r.w, r.h);
  if (ctx.setPaper) ctx.setPaper(true);
  if (m.halted && m.error) {
    ctx.setFont(FONT.small);
    var lines = wrapText(ctx, 'HALTED: ' + m.error, r.w - GAP * 4, 3);
    var bh = lines.length * (FONT.small + 4) + GAP * 2;
    ctx.setColor('#FFFFFF'); ctx.fillRect(r.x + GAP, r.y + r.h - bh - GAP, r.w - GAP * 2, bh);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(r.x + GAP, r.y + r.h - bh - GAP, r.w - GAP * 2, bh); ctx.setLineWidth(1);
    for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], r.x + GAP * 2, r.y + r.h - bh + i * (FONT.small + 4));
  }
}

function drawPad(ctx, env, L, bits) {
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(RULE);
  // d-pad: a plus of 3x3 cells
  var d = L.dpad, c = d.w / 3;
  var arms = [[1, 0, 0], [1, 2, 1], [0, 1, 2], [2, 1, 3]];
  for (var i = 0; i < arms.length; i++) {
    var ax = Math.round(d.x + arms[i][0] * c), ay = Math.round(d.y + arms[i][1] * c), cw = Math.round(c);
    if (bits & (1 << arms[i][2])) ctx.fillRect(ax, ay, cw, cw);
    else ctx.strokeRect(ax, ay, cw, cw);
  }
  ctx.strokeRect(Math.round(d.x + c), Math.round(d.y + c), Math.round(c), Math.round(c));
  env.hitZone(d.x, d.y, d.w, d.h, 'pad:dpad');
  ctx.setFont(Math.max(FONT.small, Math.min(FONT.title, Math.floor(c * 0.45))), 'bold');
  for (var j = 0; j < L.face.length; j++) {
    var f = L.face[j], on = bits & (1 << f.bit);
    ctx.setAntialias(true);
    if (on) ctx.fillCircle(f.cx, f.cy, f.r); else ctx.drawCircle(f.cx, f.cy, f.r);
    ctx.setAntialias(false);
    ctx.setColor(on ? THEME.bg : THEME.ink);
    ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
    ctx.fillText(f.label, f.cx, f.cy);
    ctx.setTextAlign('left'); ctx.setTextBaseline('top');
    ctx.setColor(THEME.ink);
    env.hitZone(f.cx - f.r, f.cy - f.r, f.r * 2, f.r * 2, 'pad:' + f.bit);
  }
  ctx.setFont(FONT.small);
  for (var k = 0; k < L.btn.length; k++) {
    var b = L.btn[k], hb = bits & (1 << b.bit);
    if (hb) ctx.fillRoundRect(b.x, b.y, b.w, b.h, Math.floor(b.h / 2));
    else { ctx.setLineWidth(RULE); ctx.strokeRect(b.x, b.y, b.w, b.h); }
    ctx.setColor(hb ? THEME.bg : THEME.ink);
    ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
    ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2);
    ctx.setTextAlign('left'); ctx.setTextBaseline('top');
    ctx.setColor(THEME.ink);
    env.hitZone(b.x, b.y, b.w, b.h, 'pad:' + b.bit);
  }
  ctx.setLineWidth(1);
}

function statusLine(ctx, env, m, x, y, w) {
  ctx.setFont(FONT.small);
  ctx.setColor(THEME.ink);
  var hi = (env.state.hi || {})[m.name] || 0;
  var t = (m.name || '-') + (m.paused ? '  paused' : m.halted ? '  halted' : '') + '   score ' + m.score +
    (hi ? '  hi ' + hi : '') + '   ' + (_clock.fps ? _clock.fps + ' fps' : '') + '   ' + m.lastOps + ' ops';
  ctx.fillText(t, x, y, w);
}

function smallBtn(ctx, env, label, x, y, w, h, id, on) {
  drawButton(ctx, env, label, x, y, w, h, id, { filled: !!on });
}

function drawTabs(ctx, env, r) {
  var s = env.state, h = r.h, n = TABS.length + 1;
  var aiW = Math.max(64, Math.floor(r.w / (n + 1)));
  var tw = Math.floor((r.w - aiW - GAP * n) / TABS.length);
  for (var i = 0; i < TABS.length; i++)
    smallBtn(ctx, env, TABS[i][1], r.x + i * (tw + GAP), r.y, tw, h, 'tab:' + TABS[i][0], s.tab === TABS[i][0]);
  smallBtn(ctx, env, 'AI', r.x + r.w - aiW, r.y, aiW, h, 'ai', s.split);
}

function drawPlay(ctx, env, m, r, bits) {
  var lh = FONT.small + GAP;
  var wide = r.w >= r.h * 1.25;
  if (wide) {
    var colW = Math.max(uiTouchSize(env, 52) * 2, Math.floor(r.w * 0.2));
    var mid = { x: r.x + colW, y: r.y, w: r.w - colW * 2, h: r.h };
    var sc = screenRect(mid, r.h - lh - GAP);
    sc.y = r.y + Math.floor((r.h - lh - sc.h) / 2);
    drawScreen(ctx, env, m, sc);
    statusLine(ctx, env, m, sc.x, sc.y + sc.h + GAP, sc.w);
    return { left: { x: r.x, y: r.y, w: colW, h: r.h }, right: { x: r.x + r.w - colW, y: r.y, w: colW, h: r.h }, side: true };
  }
  var t = uiTouchSize(env, 52, { min: 44, max: 96 });
  var padH = Math.max(Math.min(t * 3.4, Math.floor(r.h * 0.4)), Math.floor(r.h * 0.3));
  var sc2 = screenRect(r, r.h - padH - lh - GAP);
  drawScreen(ctx, env, m, sc2);
  statusLine(ctx, env, m, r.x + PAD, sc2.y + sc2.h + GAP, r.w - PAD * 2);
  var py = sc2.y + sc2.h + lh + GAP;
  return { x: r.x, y: py, w: r.w, h: r.y + r.h - py, side: false };
}

function drawRepl(ctx, env, m, r) {
  var s = env.state;
  var sc = screenRect({ x: r.x, y: r.y, w: r.w, h: r.h }, Math.floor(r.h * 0.38));
  drawScreen(ctx, env, m, sc);
  var fh = uiTouchSize(env, 52, { min: 44, max: 80 });
  var kb = (env.system && env.system.keyboardInset) || 0;
  var fy = Math.min(r.y + r.h, env.h - kb) - fh;
  var runW = Math.max(72, Math.floor(r.w * 0.18));
  drawTextField(ctx, env, s.draft || '', r.x, fy, r.w - runW - GAP, fh, 'repl',
    { focused: s.focus === 'repl', placeholder: ': sq dup * ;  7 sq .' });
  env.cache('_fieldRect:repl', [r.x, fy, r.w - runW - GAP, fh]);
  drawButton(ctx, env, 'Run', r.x + r.w - runW, fy, runW, fh, 'repl:run', { filled: true });
  // log, newest at the bottom; s.logBack lines scrolled up
  ctx.setFont(FONT.small, 'mono');
  var lh = FONT.small + 4, top = sc.y + sc.h + GAP, rows = Math.max(1, Math.floor((fy - GAP - top) / lh));
  var log = [], cw = ctx.measureText('M').width, cols = Math.max(10, Math.floor(r.w / cw));
  for (var i = 0; i < m.log.length; i++) {
    var l = m.log[i];
    do { log.push(l.slice(0, cols)); l = l.slice(cols); } while (l.length);
  }
  var back = Math.max(0, Math.min(s.logBack || 0, log.length - rows));
  var start = Math.max(0, log.length - rows - back);
  ctx.setColor(THEME.ink);
  for (var k = 0; k < rows && start + k < log.length; k++) ctx.fillText(log[start + k], r.x, top + k * lh);
  env.hitZone(r.x, top, r.w, fy - top, 'repl:log');
  ctx.setFont(FONT.body);
}

function drawCode(ctx, env, m, r) {
  var s = env.state, bh = uiTouchSize(env, 48, { min: 44, max: 72 });
  ctx.setFont(FONT.small, 'mono');
  var lh = FONT.small + 4, cw = ctx.measureText('M').width, cols = Math.max(10, Math.floor((r.w - cw * 4) / cw));
  var lines = [], src = String(m.src || '').split('\n');
  for (var i = 0; i < src.length; i++) {
    var l = src[i], first = true;
    do { lines.push({ n: first ? i + 1 : 0, t: l.slice(0, cols) }); l = l.slice(cols); first = false; } while (l.length);
  }
  var rows = Math.max(1, Math.floor((r.h - bh - GAP * 2) / lh)), pages = Math.max(1, Math.ceil(lines.length / rows));
  var page = Math.max(0, Math.min(s.codePage || 0, pages - 1));
  s.codePage = page;
  ctx.setColor(THEME.ink);
  for (var k = 0; k < rows; k++) {
    var ln = lines[page * rows + k];
    if (!ln) break;
    if (ln.n) rightText(ctx, String(ln.n), r.y + k * lh, r.x + cw * 3);
    ctx.fillText(ln.t, r.x + cw * 4, r.y + k * lh);
  }
  var by = r.y + r.h - bh, w4 = Math.floor((r.w - GAP * 3) / 4);
  smallBtn(ctx, env, '<', r.x, by, w4, bh, 'code:prev');
  ctx.setFont(FONT.small);
  centerTextIn(ctx, (page + 1) + '/' + pages, r.x + w4 + GAP, by, w4, bh);
  smallBtn(ctx, env, '>', r.x + (w4 + GAP) * 2, by, w4, bh, 'code:next');
  smallBtn(ctx, env, 'Reflash', r.x + (w4 + GAP) * 3, by, w4, bh, 'code:flash');
}

function centerTextIn(ctx, t, x, y, w, h) {
  ctx.setTextAlign('center'); ctx.setTextBaseline('middle');
  ctx.fillText(t, x + w / 2, y + h / 2);
  ctx.setTextAlign('left'); ctx.setTextBaseline('top');
}

function drawCarts(ctx, env, m, r) {
  var s = env.state, list = Forth.listCarts(env), bh = uiTouchSize(env, 56, { min: 48, max: 88 });
  var per = Math.max(1, Math.floor((r.h - bh - GAP) / (bh + GAP)));
  var pages = Math.max(1, Math.ceil(list.length / per)), page = Math.max(0, Math.min(s.cartPage || 0, pages - 1));
  s.cartPage = page;
  for (var i = 0; i < per; i++) {
    var c = list[page * per + i];
    if (!c) break;
    var hi = (s.hi || {})[c.name];
    smallBtn(ctx, env, c.title + (c.builtin ? '' : '  (saved)') + (hi ? '   hi ' + hi : ''), r.x, r.y + i * (bh + GAP), r.w, bh,
      'cart:' + c.name, c.name === m.name);
  }
  var by = r.y + r.h - bh, w3 = Math.floor((r.w - GAP * 2) / 3);
  smallBtn(ctx, env, s.mute ? 'Sound off' : 'Sound on', r.x, by, w3, bh, 'mute');
  smallBtn(ctx, env, m.paused ? 'Resume' : 'Pause', r.x + w3 + GAP, by, w3, bh, 'pause');
  if (pages > 1) smallBtn(ctx, env, 'More ' + (page + 1) + '/' + pages, r.x + (w3 + GAP) * 2, by, w3, bh, 'carts:next');
  else smallBtn(ctx, env, 'Save cart', r.x + (w3 + GAP) * 2, by, w3, bh, 'carts:save');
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
      if (hit && hit.indexOf('pad:') === 0) {
        var p = hit.slice(4);
        if (p === 'dpad') { var t = inp.touch || {}, b = _pad ? dpadBits(_pad, t.x, t.y) : 0; for (var i = 0; i < 4; i++) if (b & (1 << i)) m.press(i, 5); }
        else m.press(+p, 5);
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
    var top = drawHeader(ctx, env, 'ForthStation');
    var full = { x: 0, y: top, w: W, h: H - top };
    var game = full, term = null;
    if (s.split) {
      if (W >= H) {
        var gw = Math.floor(W * 0.52);
        game = { x: 0, y: top, w: gw - GAP, h: H - top };
        term = { x: gw + RULE, y: top, w: W - gw - RULE, h: H - top };
      } else {
        var gh = Math.floor((H - top) * 0.56);
        game = { x: 0, y: top, w: W, h: gh - GAP };
        term = { x: 0, y: top + gh + RULE, w: W, h: H - top - gh - RULE };
      }
    }
    var tabH = uiTouchSize(env, 44, { min: 40, max: 72 });
    var inner = { x: game.x + GAP, y: game.y, w: game.w - GAP * 2, h: game.h - tabH - GAP * 2 };
    drawTabs(ctx, env, { x: inner.x, y: game.y + game.h - tabH - GAP, w: inner.w, h: tabH });

    var showsScreen = s.tab === 'play' || s.tab === 'repl';
    var bits = 0, padArea = null;
    if (s.tab === 'play') {
      // Fingers on the pad first (from the last layout), then the vblanks.
      bits = touchBits(env, _pad);
      m.held = bits;
    } else m.held = 0;
    runFrames(env, m, showsScreen);

    if (s.tab === 'play') {
      padArea = drawPlay(ctx, env, m, inner, bits);
      _pad = padLayout(env, padArea, padArea.side);
      drawPad(ctx, env, _pad, m.cur | bits);
    } else {
      _pad = null;
      if (s.tab === 'repl') drawRepl(ctx, env, m, inner);
      else if (s.tab === 'code') drawCode(ctx, env, m, inner);
      else drawCarts(ctx, env, m, inner);
    }

    if (term) {
      ctx.setColor(THEME.ink);
      if (W >= H) ctx.fillRect(term.x - RULE, top, RULE, H - top);
      else ctx.fillRect(0, term.y - RULE, W, RULE);
      // drawButton never draws shorter than 48 / FONT.body + PAD.
      var bh = Math.max(48, FONT.body + PAD, uiTouchSize(env, 44, { min: 40, max: 64 })) + GAP;
      // Another cart is in the slot: show its session, if it has one.
      var a = agentOf(env, m.name);
      if (s.splitCart !== m.name) {
        s.splitCart = m.name;
        if (a && a.sessionId) resumeAgent(env, a);
      }
      var tab = a ? agentTab(env, a) : null;
      if (a && tab != null) a.tab = tab;
      ctx.setFont(FONT.small);
      var label = a ? AGENTS.label(a.provider) + ' for ' + m.name + (a.sessionId ? '  ' + a.sessionId.slice(0, 8) : '') +
        (tab != null ? '  tab ' + (tab + 1) : '') : 'No AI session for ' + m.name;
      var bw = Math.max(64, Math.floor(term.w * 0.18));
      ctx.fillText(label, term.x + GAP, term.y + Math.floor((bh - FONT.small) / 2), term.w - bw * 2 - GAP * 4);
      drawButton(ctx, env, a ? 'New' : 'Start', term.x + term.w - bw * 2 - GAP * 2, term.y + GAP / 2, bw, bh - GAP, 'ai:new', { filled: !a });
      drawButton(ctx, env, 'Hide', term.x + term.w - bw - GAP, term.y + GAP / 2, bw, bh - GAP, 'ai:hide');
      env.render('app.terminal@full()', { x: term.x, y: term.y + bh, w: term.w, h: term.h - bh, embedded: true });
    }

    var running = showsScreen && !m.paused && !m.halted && m.lookup('update') >= 0;
    if (running) env.timer(ink(env) ? 250 : 16);
  },

  destroy: function (env) {
    if (env.cancelTimers) env.cancelTimers();
    if (_out) { try { _out.stop(env); } catch (e) {} }
    var m = Forth.machine();
    m.held = 0; m.liveAt = 0;
  },
};
