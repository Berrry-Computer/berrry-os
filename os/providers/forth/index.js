// forth provider -- drive FORTHSTATION 16 (app.forthstation@full) from the
// shell. Same machine the screen runs (lib/_forth.js, one per process), so
// what an agent types shows up in the app's REPL and on its screen.
//
//   vibe-data forth eval --code ': sq dup * ; 7 sq .'     REPL line(s)
//   vibe-data forth flash --cart snake                      built-in or saved cart
//   vibe-data forth flash --code-file game.4th --name game [--save 1]
//        (--<key>-file PATH: vibe-data reads the file on the caller's side)
//   vibe-data forth status                                 cart, frame, stack, error, pad
//   vibe-data forth source                                  the flashed cart's source
//   vibe-data forth save --name game                        to vibe/data/forth/carts/game.4th
//   vibe-data forth carts
//   vibe-data forth pad --key a [--action tap|down|up] [--frames 6]
//   vibe-data forth step --n 60 [--keys right,a]            run frames headless
//   vibe-data forth shot [--scale 2] [--path forth/shots/x.png] [--inline 1]
//   vibe-data forth log [--n 40]   words   spec   pause   resume
//   vibe-data forth tile --n 5 --rows "11111111 1......1 ..."   set one tile
//
// The app steps frames while it is on screen (status.live). Without it, a
// cart only advances through `step`.
'use strict';

var Forth = require('_forth');

function M(env) { return Forth.boot(env); }

function bits(keys) {
  var b = 0, list = String(keys || '').split(/[\s,]+/);
  for (var i = 0; i < list.length; i++) {
    if (!list[i]) continue;
    var k = Forth.keyBit(list[i]);
    if (k < 0) throw 'unknown key: ' + list[i] + ' (one of ' + Forth.KEYS.join(' ') + ')';
    b |= 1 << k;
  }
  return b;
}

function status(env) {
  var m = M(env), s = m.stateInfo();
  s.log = m.log.slice(-8);
  return s;
}

function evalCode(env, a) {
  var code = a.code != null ? a.code : a.line != null ? a.line : a._ && a._.join(' ');
  if (code == null || code === '') return Promise.reject('eval needs --code');
  var m = M(env), r = m.eval(String(code));
  if (r.ok && m.error && m.halted && m.lookup('update') >= 0 && a.resume) { m.halted = false; m.error = null; }
  return { ok: r.ok, out: r.out, error: r.error, stack: r.stack, compiling: r.compiling };
}

function flash(env, a) {
  var m = M(env), src = a.code != null ? a.code : a.src, name = a.name;
  if (src == null && a.file) src = env.fs.read(String(a.file));
  if (src == null && a.cart) { src = Forth.readCart(env, a.cart); name = name || Forth.cartName(a.cart); }
  if (src == null) return Promise.reject('flash needs --cart NAME, --code SRC or --file PATH (under vibe/data)');
  var r = m.flash(String(src), Forth.cartName(name) || 'agent');
  Forth.remember(env, m);
  if (a.save && r.ok) r.saved = Forth.saveCart(env, m.name, m.src);
  r.cart = m.name;
  r.log = m.log.slice(-6);
  return r;
}

function pad(env, a) {
  var m = M(env), b = bits(a.key || a.keys), action = a.action || 'tap';
  if (action === 'down') m.agent |= b;
  else if (action === 'up') m.agent &= ~b;
  else if (action === 'release') m.agent = 0;
  else if (action === 'tap') {
    for (var i = 0; i < 16; i++) if (b & (1 << i)) m.press(i, +a.frames || 6);
  } else return Promise.reject('action: tap|down|up|release');
  return { action: action, agentHeld: m.agent, keys: a.key || a.keys };
}

function step(env, a) {
  var m = M(env), n = Math.max(1, Math.min(3600, +a.n || 1)), hold = a.keys ? bits(a.keys) : 0;
  var keep = m.agent, sounds = 0;
  m.agent |= hold;
  for (var i = 0; i < n; i++) {
    if (!m.step()) break;
    sounds += m.sfx.length + m.tones.length;
  }
  m.agent = keep;
  var s = m.stateInfo();
  s.stepped = i; s.sounds = sounds; s.log = m.log.slice(-6);
  return s;
}

var _px = null;
function shot(env, a) {
  var m = M(env);
  if (!_px) _px = new Uint32Array(Forth.W * Forth.H);
  m.present(_px);
  var png = Forth.encodePng(_px, Forth.W, Forth.H, a.scale == null ? 2 : +a.scale);
  if (a.inline) return png;
  var path = a.path || 'forth/shots/' + (m.name || 'shot') + '-' + m.frame + '.png';
  if (!env.fs.writeBytes || !env.fs.writeBytes(path, png)) return Promise.reject('could not write ' + path);
  // Relative to the data dir (vibe/data on Android, Documents/data on iOS);
  // vibe-data --pull DIR copies it over.
  return { path: path, width: Forth.W, height: Forth.H,
    scale: a.scale == null ? 2 : +a.scale, frame: m.frame, cart: m.name };
}

function tile(env, a) {
  var m = M(env), n = +a.n;
  if (!(n >= 0 && n <= 255)) return Promise.reject('tile needs --n 0..255');
  var rows = Array.isArray(a.rows) ? a.rows : String(a.rows || '').split(/[\s,]+/).filter(Boolean);
  try { m.setTile(n, rows); } catch (e) { return Promise.reject(String(e)); }
  return { tile: n, rows: m.tiles[n] };
}

module.exports = {
  status: status,
  eval: evalCode,
  repl: evalCode,
  flash: flash,
  load: flash,
  pad: pad,
  step: step,
  shot: shot,
  tile: tile,
  source: function (env) { var m = M(env); return { cart: m.name, src: m.src }; },
  save: function (env, a) {
    var m = M(env), name = Forth.cartName(a.name || m.name);
    if (!Forth.saveCart(env, name, a.code != null ? a.code : m.src)) return Promise.reject('save failed');
    return { saved: name, path: 'forth/carts/' + name + '.4th' };
  },
  carts: function (env) { return { carts: Forth.listCarts(env), current: M(env).name }; },
  log: function (env, a) { return { log: M(env).log.slice(-(+a.n || 40)) }; },
  words: function (env) { var m = M(env); return { user: m.userWords(), all: m.allWords() }; },
  spec: function () { return { spec: Forth.SPEC }; },
  pause: function (env) { M(env).paused = true; return { paused: true }; },
  resume: function (env) { var m = M(env); m.paused = false; if (m.halted) { m.halted = false; m.error = null; } return { paused: false }; },
  reset: function (env) { var m = M(env); return flash(env, { code: m.src, name: m.name }); },
};
