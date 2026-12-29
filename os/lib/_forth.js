// _forth.js -- the FORTHSTATION 16 machine: a BerrrForth VM plus the
// FS-16 fantasy console it drives (after forthstation-forth-powered-fantasy
// .berrry.app). No ctx, no env: app.forthstation draws the frame, and the
// `forth` provider (vibe-data forth ...) drives the same machine, so an
// agent can type into the REPL the user is watching.
//
//   var Forth = require('_forth');
//   var m = Forth.machine();          one per process, shared by app + provider
//   m.flash(src, name)                reset, compile a cart, run `init`
//   m.eval(line)                      REPL: {ok, out, error, stack}
//   m.step()                          one vblank: `update`, then OAM latch
//   m.present(u32)                    composite into a 256x224 RGBA Uint32Array
//
// Hardware (FS-16 manual, Rev. B, as far as the web page says):
//   cells    16-bit signed; data + return stack 256 cells; RAM 65536 cells
//   cpu      OPS_PER_FRAME ops per vblank (`turbo` = 4x for one frame); past
//            that `update` is stopped and the cart halts with an error
//   video    256x224, 256-entry master palette of 15-bit BGR, sprites and
//            tiles use 16 banks of 16 (pixel 0 = transparent)
//            layers back to front: bitmap (cls/pset/rect/text/num), BG0, BG1
//            (64x64 maps of 8x8 tiles, hardware scroll), sprites (128 OAM)
//   pad      12 buttons, bit numbers = the k-* constants
//   audio    8 channels (0-2 square, 3-5 triangle, 6-7 saw): tone + sfx are
//            queued here, the app turns them into PCM
'use strict';

var W = 256, H = 224;
var OPS_PER_FRAME = 100000, OPS_PER_EVAL = 5000000;
var STACK = 256, RSTACK = 256, FRAMES = 256, OAM = 128;
var MEM = 65536, PAD_BUF = 0xFE00;   // interpret-time s" buffer (high RAM)
var KEYS = ['up', 'down', 'left', 'right', 'a', 'b', 'x', 'y', 'l', 'r', 'start', 'select'];

// ---- palette ---------------------------------------------------------------
// 0-15 PICO-8 (bank 0, the sprite default), 16-231 a 6x6x6 cube, 232-255 grays.
var PICO = [0x000000, 0x1D2B53, 0x7E2553, 0x008751, 0xAB5236, 0x5F574F, 0xC2C3C7, 0xFFF1E8,
  0xFF004D, 0xFFA300, 0xFFEC27, 0x00E436, 0x29ADFF, 0x83769C, 0xFF77A8, 0xFFCCAA];
function rgbTo15(rgb) { return (((rgb & 0xff) >> 3) << 10) | ((((rgb >> 8) & 0xff) >> 3) << 5) | ((rgb >> 16) >> 3); }
function defaultPalette() {
  var p = new Uint16Array(256), i = 0;
  for (; i < 16; i++) p[i] = rgbTo15(PICO[i]);
  for (var r = 0; r < 6; r++) for (var g = 0; g < 6; g++) for (var b = 0; b < 6; b++)
    p[i++] = rgbTo15((r * 51 << 16) | (g * 51 << 8) | b * 51);
  for (var k = 0; i < 256; i++, k++) { var v = Math.round(8 + k * 247 / 23); p[i] = rgbTo15(v << 16 | v << 8 | v); }
  return p;
}
// 15-bit BGR -> 0xAABBGGRR (little-endian RGBA bytes).
function to32(c) {
  var r = c & 31, g = (c >> 5) & 31, b = (c >> 10) & 31;
  r = r << 3 | r >> 2; g = g << 3 | g >> 2; b = b << 3 | b >> 2;
  return (0xff000000 | b << 16 | g << 8 | r) >>> 0;
}

// ---- 3x5 font: 5 rows of 3 bits per glyph (4 = left column) ---------------
var GLYPHS = {};
(function () {
  var a = ('00000 22202 55000 57575 36236 51245 25253 22000 12221 42224 05250 02720 00024 00700 00002 11244 ' +
    '75557 26227 61247 61216 55711 74616 34757 71222 75757 75716 02020 02024 12421 07070 42124 61202 ' +
    '25743 25755 65656 34443 65556 74647 74644 34553 55755 72227 11152 55655 44447 57755 65555 25552 ' +
    '65644 25563 65655 34216 72222 55553 55522 55775 55255 55222 71247 32223 44211 62226 25000 00007 42000').split(' ');
  for (var i = 0; i < a.length; i++) GLYPHS[32 + i] = a[i];
  GLYPHS[123] = '32623'; GLYPHS[124] = '22222'; GLYPHS[125] = '62326'; GLYPHS[126] = '03600';
})();

function ForthError(msg) { this.message = msg; }
ForthError.prototype.toString = function () { return this.message; };
function err(msg) { throw new ForthError(msg); }

// ---- opcodes of compiled code (plain arrays of numbers) --------------------
var OP_EXIT = 0, OP_LIT = 1, OP_CALL = 2, OP_BRANCH = 3, OP_ZBRANCH = 4, OP_DO = 5,
  OP_LOOP = 6, OP_PLOOP = 7, OP_STR = 8, OP_LEAVE = 9;

function Machine() {
  this.mem = new Int16Array(MEM);
  this.ds = new Int16Array(STACK); this.sp = 0;
  this.rs = new Int32Array(RSTACK); this.rp = 0;
  this.fb = new Uint8Array(W * H);
  this.vram = new Uint8Array(256 * 64);
  this.maps = [new Uint16Array(64 * 64), new Uint16Array(64 * 64)];
  this.scroll = [0, 0, 0, 0];
  this.pal = defaultPalette();
  this.pal32 = new Uint32Array(256);
  this.oam = []; this.shown = [];
  this.held = 0; this.prev = 0; this.cur = 0;
  this.agent = 0;                     // bits an agent holds down (vibe-data forth pad)
  this.timed = new Int16Array(16);    // frames left on a tapped button
  this.paused = false; this.liveAt = 0;
  this.tiles = {};        // tile number -> 8 source rows, for the cart / agent
  this.log = [];          // REPL scrollback lines (bounded)
  this.reset();
  this.src = ''; this.name = '';
}

var P = Machine.prototype;

P.reset = function () {
  this.mem.fill(0); this.sp = 0; this.rp = 0;
  this.fb.fill(0); this.vram.fill(0);
  this.maps[0].fill(0); this.maps[1].fill(0); this.scroll = [0, 0, 0, 0];
  this.pal = defaultPalette();
  for (var i = 0; i < 256; i++) this.pal32[i] = to32(this.pal[i]);
  this.oam = []; this.shown = [];
  this.here = 0x0100;
  this.dict = BASE.slice(); this.find = {};
  for (var k in BASE_FIND) this.find[k] = BASE_FIND[k];
  this.strings = [];
  this.compiling = null; this.cf = [];
  this.frame = 0; this.score = 0; this.error = null; this.halted = false;
  this.budget = 0; this.turbo = false;
  this.tones = []; this.sfx = []; this.tiles = {};
  this.out = ''; this.ops = 0; this.lastOps = 0;
  this.seed = 0x2545;
};

// ---- stacks ----------------------------------------------------------------
P.push = function (v) { if (this.sp >= STACK) err('stack overflow'); this.ds[this.sp++] = v; };
P.pop = function () { if (this.sp <= 0) err('stack underflow'); return this.ds[--this.sp]; };
P.rpush = function (v) { if (this.rp >= RSTACK) err('return stack overflow'); this.rs[this.rp++] = v; };
P.rpop = function () { if (this.rp <= 0) err('return stack underflow'); return this.rs[--this.rp]; };
P.stack = function () { return Array.prototype.slice.call(this.ds, 0, this.sp); };
P.emit = function (s) {
  this.out += s;
};
P.addr = function (a) { return a & 0xffff; };

// ---- inner interpreter -------------------------------------------------------
P.run = function (wi) {
  var w = this.dict[wi];
  if (w.prim) { if (--this.budget < 0) this.overrun(); w.prim(this); return; }
  var code = w.code, ip = 0, frames = [], dict = this.dict, ds = this.ds, rs = this.rs, t, a, b;
  for (;;) {
    if (--this.budget < 0) this.overrun();
    switch (code[ip++]) {
      case OP_EXIT:
        if (!frames.length) return;
        ip = frames.pop(); code = frames.pop(); break;
      case OP_LIT:
        if (this.sp >= STACK) err('stack overflow');
        ds[this.sp++] = code[ip++]; break;
      case OP_CALL:
        t = dict[code[ip++]];
        if (t.prim) t.prim(this);
        else {
          if (frames.length >= FRAMES * 2) err('return stack overflow (recursion too deep)');
          frames.push(code, ip); code = t.code; ip = 0;
        }
        break;
      case OP_BRANCH: ip = code[ip]; break;
      case OP_ZBRANCH: if (this.pop() === 0) ip = code[ip]; else ip++; break;
      case OP_DO: a = this.pop(); b = this.pop(); this.rpush(b); this.rpush(a); break;
      case OP_LOOP:
        if (this.rp < 2) err('loop without do');
        a = rs[this.rp - 1] + 1;
        if (a < rs[this.rp - 2]) { rs[this.rp - 1] = a; ip = code[ip]; } else { this.rp -= 2; ip++; }
        break;
      case OP_PLOOP:
        if (this.rp < 2) err('+loop without do');
        b = this.pop(); a = rs[this.rp - 1] + b;
        if (b >= 0 ? a < rs[this.rp - 2] : a >= rs[this.rp - 2]) { rs[this.rp - 1] = a; ip = code[ip]; }
        else { this.rp -= 2; ip++; }
        break;
      case OP_STR: this.emit(this.strings[code[ip++]]); break;
      case OP_LEAVE: this.rp -= 2; ip = code[ip]; break;
      default: err('bad opcode');
    }
  }
};

P.overrun = function () {
  err(this.inFrame ? 'update ran past ' + (this.turbo ? OPS_PER_FRAME * 4 : OPS_PER_FRAME) + ' ops (try turbo, or less work per frame)'
    : 'ran past ' + OPS_PER_EVAL + ' ops (infinite loop?)');
};

// ---- outer interpreter -------------------------------------------------------
P.lookup = function (name) {
  var i = this.find[name.toLowerCase()];
  return i == null ? -1 : i;
};

P.define = function (name, prim, opts) {
  var w = { name: name.toLowerCase(), prim: prim || null, code: null, imm: !!(opts && opts.imm) };
  this.dict.push(w);
  this.find[w.name] = this.dict.length - 1;
  return this.dict.length - 1;
};

P.word = function () {
  var s = this.tib, n = s.length, i = this.pos;
  while (i < n && s.charCodeAt(i) <= 32) i++;
  var st = i;
  while (i < n && s.charCodeAt(i) > 32) i++;
  this.pos = i;
  return st < i ? s.slice(st, i) : null;
};
// Text up to `ch` (one space after the word is skipped, as Forth does).
P.parse = function (ch) {
  var s = this.tib, i = this.pos;
  if (i < s.length && s.charCodeAt(i) <= 32) i++;
  var e = s.indexOf(ch, i);
  if (e < 0) e = s.length;
  this.pos = Math.min(s.length, e + 1);
  return s.slice(i, e);
};

function parseNumber(t) {
  var m, neg = false, s = t;
  if (/^'.'$/.test(s)) return s.charCodeAt(1);
  if (s.charAt(0) === '-' && s.length > 1) { neg = true; s = s.slice(1); }
  var v = null;
  if (/^\d+$/.test(s)) v = parseInt(s, 10);
  else if ((m = /^(?:\$|0x)([0-9a-f]+)$/i.exec(s))) v = parseInt(m[1], 16);
  else if ((m = /^%([01]+)$/.exec(s))) v = parseInt(m[1], 2);
  if (v == null) return null;
  v = neg ? -v : v;
  return (v << 16) >> 16;
}

P.compile = function () {
  for (var i = 0; i < arguments.length; i++) this.compiling.code.push(arguments[i]);
};
P.mark = function () { return this.compiling.code.length; };

// Interpret / compile a chunk of source. Throws ForthError.
P.interpret = function (src) {
  var saveText = this.tib, savePos = this.pos;
  this.tib = String(src); this.pos = 0;
  try {
    var t;
    while ((t = this.word()) != null) {
      var wi = this.lookup(t);
      if (wi >= 0) {
        var w = this.dict[wi];
        if (this.compiling && !w.imm) this.compile(OP_CALL, wi);
        else this.run(wi);
        continue;
      }
      var n = parseNumber(t);
      if (n == null) err(t + ' ?');
      if (this.compiling) this.compile(OP_LIT, n); else this.push(n);
    }
  } finally { this.tib = saveText; this.pos = savePos; }
};

// ---- public API --------------------------------------------------------------
P.abortCompile = function () {
  if (this.compiling) { this.dict.pop(); }
  this.compiling = null; this.cf = [];
};

P.say = function (line) {
  var parts = String(line).split('\n');
  for (var i = 0; i < parts.length; i++) this.log.push(parts[i]);
  if (this.log.length > 400) this.log.splice(0, this.log.length - 400);
};

// REPL line (or several). Output and errors also land in m.log.
P.eval = function (src, opts) {
  this.out = ''; this.budget = OPS_PER_EVAL; this.inFrame = false;
  var res = { ok: true, out: '', error: null, stack: null };
  if (!(opts && opts.quiet)) this.say('> ' + String(src).replace(/\n/g, ' '));
  try { this.interpret(src); }
  catch (e) {
    res.ok = false; res.error = e instanceof ForthError ? e.message : String(e && e.message || e);
    this.abortCompile(); this.rp = 0;
  }
  res.out = this.out; this.out = '';
  if (this.halted || this.lookup('update') < 0) this.shown = this.oam.slice();
  res.stack = this.stack();
  res.compiling = !!this.compiling;
  if (!(opts && opts.quiet)) {
    if (res.out) this.say(res.out.replace(/\n$/, ''));
    this.say(res.ok ? (res.compiling ? '  compiled' : '  ok') + (this.sp ? ' <' + this.sp + '> ' + res.stack.join(' ') : '')
      : '  error: ' + res.error);
  }
  return res;
};

// Reset, compile a cart, call init. A cart with an error is left halted.
P.flash = function (src, name) {
  this.reset();
  this.src = String(src || ''); this.name = name || 'untitled';
  this.say('-- flash ' + this.name + ' (' + this.src.split('\n').length + ' lines)');
  var r = this.eval(this.src, { quiet: true });
  if (r.ok && r.compiling) { r.ok = false; r.error = 'unfinished definition (missing ;)'; this.abortCompile(); }
  if (r.ok && this.lookup('init') >= 0) r = this.callWord('init');
  if (!r.ok) { this.error = r.error; this.halted = true; this.say('  error: ' + r.error); }
  else if (r.out) this.say(r.out.replace(/\n$/, ''));
  if (r.ok && this.lookup('update') < 0) this.say('  (no update word: nothing runs per frame)');
  return { ok: r.ok, error: r.error || null, out: r.out || '', words: this.userWords().length };
};

P.callWord = function (name) {
  this.out = ''; this.budget = OPS_PER_EVAL; this.inFrame = false;
  try { this.run(this.lookup(name)); return { ok: true, out: this.out }; }
  catch (e) { this.rp = 0; return { ok: false, error: e instanceof ForthError ? e.message : String(e), out: this.out }; }
};

// One vblank. Returns false when halted / nothing to run.
// A tap: button `bit` reads as down for the next `frames` vblanks.
P.press = function (bit, frames) {
  if (bit >= 0 && bit < 16) this.timed[bit] = Math.max(this.timed[bit], frames || 6);
};
P.step = function () {
  var tb = 0;
  for (var b = 0; b < 16; b++) if (this.timed[b] > 0) { tb |= 1 << b; this.timed[b]--; }
  this.cur = this.held | this.agent | tb;
  this.tones = []; this.sfx = [];
  var wi = this.lookup('update'), ok = true;
  if (!this.halted && wi >= 0) {
    this.out = ''; this.inFrame = true;
    this.budget = this.turbo ? OPS_PER_FRAME * 4 : OPS_PER_FRAME; this.turbo = false;
    var start = this.budget;
    this.oam = [];
    try { this.run(wi); }
    catch (e) {
      this.error = e instanceof ForthError ? e.message : String(e);
      this.halted = true; this.rp = 0; ok = false;
      this.say('  update: ' + this.error + ' (frame ' + this.frame + ')');
    }
    this.lastOps = start - Math.max(0, this.budget);
    this.inFrame = false;
    if (this.out) { this.say(this.out.replace(/\n$/, '')); this.out = ''; }
    this.shown = this.oam;
  }
  this.prev = this.cur;
  this.frame = (this.frame + 1) & 0x7fff;
  return ok && !this.halted && wi >= 0;
};

P.userWords = function () {
  var out = [], seen = {};
  for (var i = this.dict.length - 1; i >= BASE.length; i--) {
    var n = this.dict[i].name;
    if (!seen[n]) { seen[n] = 1; out.unshift(n); }
  }
  return out;
};
P.allWords = function () {
  var out = [], seen = {};
  for (var i = this.dict.length - 1; i >= 0; i--) {
    var n = this.dict[i].name;
    if (!seen[n] && n.charAt(0) !== '(') { seen[n] = 1; out.push(n); }
  }
  return out;
};

// ---- video -----------------------------------------------------------------
P.pset = function (x, y, c) {
  if (x >= 0 && y >= 0 && x < W && y < H) this.fb[y * W + x] = c;
};
P.rect = function (x, y, w, h, c) {
  var x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(W, x + w), y1 = Math.min(H, y + h);
  for (var yy = y0; yy < y1; yy++) this.fb.fill(c, yy * W + x0, yy * W + Math.max(x0, x1));
};
P.text = function (s, x, y, c) {
  var x0 = x;
  for (var i = 0; i < s.length; i++) {
    var ch = s.charCodeAt(i);
    if (ch === 10) { x = x0; y += 6; continue; }
    if (ch >= 97 && ch <= 122) ch -= 32;
    var g = GLYPHS[ch] || GLYPHS[63];
    for (var r = 0; r < 5; r++) {
      var bits = g.charCodeAt(r) - 48;
      if (bits & 4) this.pset(x, y + r, c);
      if (bits & 2) this.pset(x + 1, y + r, c);
      if (bits & 1) this.pset(x + 2, y + r, c);
    }
    x += 4;
  }
};

// Composite the frame into a 256x224 Uint32Array (RGBA bytes).
P.present = function (out) {
  var pal = this.pal32, fb = this.fb, vram = this.vram, i;
  for (i = 0; i < W * H; i++) out[i] = pal[fb[i]];
  for (var L = 0; L < 2; L++) {
    var map = this.maps[L], sx = this.scroll[L * 2], sy = this.scroll[L * 2 + 1], any = false;
    for (i = 0; i < 4096; i++) if (map[i]) { any = true; break; }
    if (!any) continue;
    for (var y = 0; y < H; y++) {
      var my = (y + sy) & 511, row = (my >> 3) * 64, py = my & 7, o = y * W;
      var x = 0;
      while (x < W) {
        var mx = (x + sx) & 511, e = map[row + (mx >> 3)], run = 8 - (mx & 7);
        if (run > W - x) run = W - x;
        if (e & 255) {
          var base = (e & 255) * 64, bank = ((e >> 8) & 15) << 4;
          var ty = e & 0x2000 ? 7 - py : py, fx = e & 0x1000;
          for (var k = 0; k < run; k++) {
            var tx = (mx + k) & 7, p = vram[base + ty * 8 + (fx ? 7 - tx : tx)];
            if (p) out[o + x + k] = pal[bank | p];
          }
        }
        x += run;
      }
    }
  }
  var oam = this.shown;
  for (var s = 0; s < oam.length; s++) {
    var sp = oam[s], b = sp.t * 64, bk = ((sp.f >> 4) & 15) << 4, flx = sp.f & 1, fly = sp.f & 2, z = sp.z || 1;
    for (var yy = 0; yy < 8 * z; yy++) {
      var Y = sp.y + yy;
      if (Y < 0 || Y >= H) continue;
      var r8 = (yy / z) | 0, ry = fly ? 7 - r8 : r8;
      for (var xx = 0; xx < 8 * z; xx++) {
        var X = sp.x + xx;
        if (X < 0 || X >= W) continue;
        var c8 = (xx / z) | 0, px = vram[b + ry * 8 + (flx ? 7 - c8 : c8)];
        if (px) out[Y * W + X] = pal[bk | px];
      }
    }
  }
};

P.sprite = function (t, x, y, f, z) {
  if (this.oam.length >= OAM) return;
  this.oam.push({ t: t & 255, x: x, y: y, f: f, z: z || 1 });
};

// Tile pixels from 8 rows of 8 hex digits ('.' = 0).
P.setTile = function (n, rows) {
  if (rows.length !== 8) err('tile: ' + n + ' needs 8 rows of 8 pixels');
  for (var r = 0; r < 8; r++) {
    var row = String(rows[r]);
    if (!/^[0-9a-fA-F.]{8}$/.test(row)) err('tile: ' + n + ' row ' + (r + 1) + ' "' + row + '" is not 8 hex pixels');
    for (var c = 0; c < 8; c++) {
      var ch = row.charAt(c);
      this.vram[(n & 255) * 64 + r * 8 + c] = ch === '.' ? 0 : parseInt(ch, 16);
    }
  }
  this.tiles[n & 255] = rows.map(String);
};

P.rnd = function (n) {
  var x = this.seed || 1;
  x ^= x << 7; x &= 0xffff; x ^= x >> 9; x ^= x << 8; x &= 0xffff;
  this.seed = x;
  return n > 0 ? x % n : 0;
};

P.stateInfo = function () {
  return { cart: this.name, paused: this.paused, live: Date.now() - this.liveAt < 1000, frame: this.frame, halted: this.halted, error: this.error,
    stack: this.stack(), score: this.score, opsLastFrame: this.lastOps, sprites: this.shown.length,
    pad: this.cur, padKeys: KEYS.filter(function (k, i) { return this.cur & (1 << i); }, this), words: this.userWords(), hasUpdate: this.lookup('update') >= 0 };
};

// ---- the base dictionary ------------------------------------------------------
var BASE = [], BASE_FIND = {};
function def(name, fn, imm) {
  BASE.push({ name: name, prim: fn, code: null, imm: imm || false });
  BASE_FIND[name] = BASE.length - 1;
}
function s16(v) { return (v << 16) >> 16; }
function flag(b) { return b ? -1 : 0; }
function bin(name, f) { def(name, function (m) { var b = m.pop(), a = m.pop(); m.push(s16(f(a, b))); }); }
function un(name, f) { def(name, function (m) { m.push(s16(f(m.pop()))); }); }
function con(name, v) { def(name, function (m) { m.push(v); }); }
function needDef(m, w) { if (!m.compiling) err(w + ' is compile-only'); }

// stack
def('dup', function (m) { var a = m.pop(); m.push(a); m.push(a); });
def('drop', function (m) { m.pop(); });
def('swap', function (m) { var b = m.pop(), a = m.pop(); m.push(b); m.push(a); });
def('over', function (m) { var b = m.pop(), a = m.pop(); m.push(a); m.push(b); m.push(a); });
def('rot', function (m) { var c = m.pop(), b = m.pop(), a = m.pop(); m.push(b); m.push(c); m.push(a); });
def('-rot', function (m) { var c = m.pop(), b = m.pop(), a = m.pop(); m.push(c); m.push(a); m.push(b); });
def('nip', function (m) { var b = m.pop(); m.pop(); m.push(b); });
def('tuck', function (m) { var b = m.pop(), a = m.pop(); m.push(b); m.push(a); m.push(b); });
def('pick', function (m) { var n = m.pop(); if (n < 0 || n >= m.sp) err('pick out of range'); m.push(m.ds[m.sp - 1 - n]); });
def('2dup', function (m) { var b = m.pop(), a = m.pop(); m.push(a); m.push(b); m.push(a); m.push(b); });
def('2drop', function (m) { m.pop(); m.pop(); });
def('3drop', function (m) { m.pop(); m.pop(); m.pop(); });
def('?dup', function (m) { var a = m.pop(); m.push(a); if (a) m.push(a); });
def('2swap', function (m) { var d = m.pop(), c = m.pop(), b = m.pop(), a = m.pop(); m.push(c); m.push(d); m.push(a); m.push(b); });
def('2over', function (m) { var d = m.pop(), c = m.pop(), b = m.pop(), a = m.pop(); m.push(a); m.push(b); m.push(c); m.push(d); m.push(a); m.push(b); });
def('depth', function (m) { m.push(m.sp); });

// arithmetic
bin('+', function (a, b) { return a + b; });
bin('-', function (a, b) { return a - b; });
bin('*', function (a, b) { return Math.imul(a, b); });
bin('/', function (a, b) { if (!b) err('division by zero'); return Math.trunc(a / b); });
bin('mod', function (a, b) { if (!b) err('division by zero'); return a % b; });
def('/mod', function (m) { var b = m.pop(), a = m.pop(); if (!b) err('division by zero'); m.push(a % b); m.push(s16(Math.trunc(a / b))); });
def('*/', function (m) { var c = m.pop(), b = m.pop(), a = m.pop(); if (!c) err('division by zero'); m.push(s16(Math.trunc(a * b / c))); });
un('negate', function (a) { return -a; });
un('abs', function (a) { return Math.abs(a); });
bin('min', Math.min); bin('max', Math.max);
def('clamp', function (m) { var hi = m.pop(), lo = m.pop(), n = m.pop(); m.push(Math.max(lo, Math.min(hi, n))); });
un('1+', function (a) { return a + 1; }); un('1-', function (a) { return a - 1; });
un('2*', function (a) { return a * 2; }); un('2/', function (a) { return a >> 1; });

// comparison / logic
bin('=', function (a, b) { return flag(a === b); });
bin('<>', function (a, b) { return flag(a !== b); });
bin('<', function (a, b) { return flag(a < b); });
bin('>', function (a, b) { return flag(a > b); });
bin('<=', function (a, b) { return flag(a <= b); });
bin('>=', function (a, b) { return flag(a >= b); });
un('0=', function (a) { return flag(a === 0); });
un('not', function (a) { return flag(a === 0); });
un('0<>', function (a) { return flag(a !== 0); });
un('0<', function (a) { return flag(a < 0); });
un('0>', function (a) { return flag(a > 0); });
un('0<=', function (a) { return flag(a <= 0); });
un('0>=', function (a) { return flag(a >= 0); });
bin('u<', function (a, b) { return flag((a & 0xffff) < (b & 0xffff)); });
def('within', function (m) { var hi = m.pop(), lo = m.pop(), n = m.pop(); m.push(flag(n >= lo && n < hi)); });
bin('and', function (a, b) { return a & b; });
bin('or', function (a, b) { return a | b; });
bin('xor', function (a, b) { return a ^ b; });
un('invert', function (a) { return ~a; });
bin('lshift', function (a, b) { return b >= 16 ? 0 : a << b; });
bin('rshift', function (a, b) { return b >= 16 ? 0 : (a & 0xffff) >>> b; });
con('true', -1); con('false', 0); con('bl', 32);

// memory
def('@', function (m) { m.push(m.mem[m.pop() & 0xffff]); });
def('!', function (m) { var a = m.pop(), v = m.pop(); m.mem[a & 0xffff] = v; });
def('+!', function (m) { var a = m.pop() & 0xffff, v = m.pop(); m.mem[a] = m.mem[a] + v; });
def('c@', function (m) { m.push(m.mem[m.pop() & 0xffff]); });
def('c!', function (m) { var a = m.pop(), v = m.pop(); m.mem[a & 0xffff] = v; });
def(',', function (m) { m.mem[m.here & 0xffff] = m.pop(); m.here++; });
def('c,', function (m) { m.mem[m.here & 0xffff] = m.pop(); m.here++; });
def('here', function (m) { m.push(s16(m.here)); });
def('allot', function (m) { m.here += m.pop(); if (m.here >= PAD_BUF) err('out of memory'); });
def('cells', function () {}); def('chars', function () {});
un('cell+', function (a) { return a + 1; });
def('fill', function (m) { var v = m.pop(), n = m.pop(), a = m.pop(); for (var i = 0; i < n; i++) m.mem[(a + i) & 0xffff] = v; });
def('erase', function (m) { var n = m.pop(), a = m.pop(); for (var i = 0; i < n; i++) m.mem[(a + i) & 0xffff] = 0; });

// return stack
def('>r', function (m) { m.rpush(m.pop()); });
def('r>', function (m) { m.push(s16(m.rpop())); });
def('r@', function (m) { if (!m.rp) err('return stack underflow'); m.push(s16(m.rs[m.rp - 1])); });
def('i', function (m) { if (m.rp < 2) err('i outside do loop'); m.push(s16(m.rs[m.rp - 1])); });
def('j', function (m) { if (m.rp < 4) err('j outside nested loop'); m.push(s16(m.rs[m.rp - 3])); });
def('unloop', function (m) { if (m.rp < 2) err('unloop outside do loop'); m.rp -= 2; });

// definitions
def(':', function (m) {
  if (m.compiling) err(': inside a definition');
  var name = m.word();
  if (!name) err(': needs a name');
  m.compiling = { name: name.toLowerCase(), prim: null, code: [], imm: false };
  m.dict.push(m.compiling); m.cf = [];
}, 'interp');
def(';', function (m) {
  needDef(m, ';');
  if (m.cf.length) err('unclosed ' + m.cf[m.cf.length - 1].k + ' in ' + m.compiling.name);
  m.compile(OP_EXIT);
  m.find[m.compiling.name] = m.dict.length - 1;
  m.compiling = null;
}, true);
def('variable', function (m) {
  var name = m.word(); if (!name) err('variable needs a name');
  var a = s16(m.here); m.mem[m.here & 0xffff] = 0; m.here++;
  m.define(name, function (mm) { mm.push(a); });
}, 'interp');
def('constant', function (m) {
  var name = m.word(); if (!name) err('constant needs a name');
  var v = m.pop();
  m.define(name, function (mm) { mm.push(v); });
}, 'interp');
def('create', function (m) {
  var name = m.word(); if (!name) err('create needs a name');
  var a = s16(m.here);
  m.define(name, function (mm) { mm.push(a); });
}, 'interp');
def('immediate', function (m) { m.dict[m.dict.length - 1].imm = true; }, 'interp');

// control flow (compile-only, true = immediate)
function cfPush(m, k, at) { m.cf.push({ k: k, at: at, leaves: [] }); }
function cfPop(m, kinds, w) {
  var top = m.cf.pop();
  if (!top || kinds.indexOf(top.k) < 0) err(w + ' without ' + kinds.join('/'));
  return top;
}
def('if', function (m) { needDef(m, 'if'); m.compile(OP_ZBRANCH, 0); cfPush(m, 'if', m.mark() - 1); }, true);
def('else', function (m) {
  needDef(m, 'else');
  var t = cfPop(m, ['if'], 'else');
  m.compile(OP_BRANCH, 0); cfPush(m, 'else', m.mark() - 1);
  m.compiling.code[t.at] = m.mark();
}, true);
def('then', function (m) { needDef(m, 'then'); var t = cfPop(m, ['if', 'else'], 'then'); m.compiling.code[t.at] = m.mark(); }, true);
def('begin', function (m) { needDef(m, 'begin'); cfPush(m, 'begin', m.mark()); }, true);
def('until', function (m) { needDef(m, 'until'); var t = cfPop(m, ['begin'], 'until'); m.compile(OP_ZBRANCH, t.at); }, true);
def('again', function (m) { needDef(m, 'again'); var t = cfPop(m, ['begin'], 'again'); m.compile(OP_BRANCH, t.at); }, true);
def('while', function (m) {
  needDef(m, 'while');
  var t = m.cf[m.cf.length - 1];
  if (!t || t.k !== 'begin') err('while without begin');
  m.compile(OP_ZBRANCH, 0); t.k = 'while'; t.wh = m.mark() - 1;
}, true);
def('repeat', function (m) {
  needDef(m, 'repeat');
  var t = cfPop(m, ['while'], 'repeat');
  m.compile(OP_BRANCH, t.at); m.compiling.code[t.wh] = m.mark();
}, true);
def('do', function (m) { needDef(m, 'do'); m.compile(OP_DO); cfPush(m, 'do', m.mark()); }, true);
function closeLoop(m, op, w) {
  needDef(m, w);
  var t = cfPop(m, ['do'], w);
  m.compile(op, t.at);
  for (var i = 0; i < t.leaves.length; i++) m.compiling.code[t.leaves[i]] = m.mark();
}
def('loop', function (m) { closeLoop(m, OP_LOOP, 'loop'); }, true);
def('+loop', function (m) { closeLoop(m, OP_PLOOP, '+loop'); }, true);
def('leave', function (m) {
  needDef(m, 'leave');
  for (var i = m.cf.length - 1; i >= 0; i--) if (m.cf[i].k === 'do') {
    m.compile(OP_LEAVE, 0); m.cf[i].leaves.push(m.mark() - 1); return;
  }
  err('leave outside do loop');
}, true);
def('exit', function (m) { needDef(m, 'exit'); m.compile(OP_EXIT); }, true);
def('recurse', function (m) { needDef(m, 'recurse'); m.compile(OP_CALL, m.dict.length - 1); }, true);

// text and comments
def('(', function (m) { m.parse(')'); }, 'both');
def('\\', function (m) {
  var e = m.tib.indexOf('\n', m.pos);
  m.pos = e < 0 ? m.tib.length : e + 1;
}, 'both');
def('."', function (m) {
  var s = m.parse('"');
  if (m.compiling) { m.strings.push(s); m.compile(OP_STR, m.strings.length - 1); }
  else m.emit(s);
}, 'both');
def('.(', function (m) { m.emit(m.parse(')')); }, 'both');
function storeString(m, s, at) {
  for (var i = 0; i < s.length; i++) m.mem[(at + i) & 0xffff] = s.charCodeAt(i);
}
def('s"', function (m) {
  var s = m.parse('"');
  if (m.compiling) {
    var a = m.here; storeString(m, s, a); m.here += s.length;
    m.compile(OP_LIT, s16(a), OP_LIT, s.length);
  } else { storeString(m, s, PAD_BUF); m.push(s16(PAD_BUF)); m.push(s.length); }
}, 'both');
def('char', function (m) { var w = m.word(); if (!w) err('char needs a character'); m.push(w.charCodeAt(0)); }, 'interp');
def('[char]', function (m) { needDef(m, '[char]'); var w = m.word(); if (!w) err('[char] needs a character'); m.compile(OP_LIT, w.charCodeAt(0)); }, true);
function memString(m, a, n) {
  var s = '';
  for (var i = 0; i < n && i < 1024; i++) s += String.fromCharCode(m.mem[(a + i) & 0xffff] & 0xffff);
  return s;
}
def('type', function (m) { var n = m.pop(), a = m.pop(); m.emit(memString(m, a, n)); });
def('.', function (m) { m.emit(m.pop() + ' '); });
def('u.', function (m) { m.emit((m.pop() & 0xffff) + ' '); });
def('.s', function (m) { m.emit('<' + m.sp + '> ' + m.stack().join(' ') + ' '); });
def('cr', function (m) { m.emit('\n'); });
def('emit', function (m) { m.emit(String.fromCharCode(m.pop() & 0xffff)); });
def('space', function (m) { m.emit(' '); });
def('spaces', function (m) { var n = m.pop(); m.emit(n > 0 ? new Array(Math.min(n, 200) + 1).join(' ') : ''); });
def('words', function (m) { m.emit(m.allWords().join(' ') + '\n'); });

// tiles: `tile: N` + 8 rows of 8 hex pixels ('.' = 0)
def('tile:', function (m) {
  var n = parseNumber(m.word() || '');
  if (n == null || n < 0 || n > 255) err('tile: needs a number 0-255');
  var rows = [];
  for (var r = 0; r < 8; r++) { var w = m.word(); if (w == null) break; rows.push(w); }
  m.setTile(n, rows);
}, 'interp');

// graphics
def('cls', function (m) { m.fb.fill(m.pop() & 255); });
def('pset', function (m) { var c = m.pop(), y = m.pop(), x = m.pop(); m.pset(x, y, c & 255); });
def('pget', function (m) { var y = m.pop(), x = m.pop(); m.push(x >= 0 && y >= 0 && x < W && y < H ? m.fb[y * W + x] : 0); });
def('rect', function (m) { var c = m.pop(), h = m.pop(), w = m.pop(), y = m.pop(), x = m.pop(); m.rect(x, y, w, h, c & 255); });
def('frame-rect', function (m) {
  var c = m.pop() & 255, h = m.pop(), w = m.pop(), y = m.pop(), x = m.pop();
  m.rect(x, y, w, 1, c); m.rect(x, y + h - 1, w, 1, c); m.rect(x, y, 1, h, c); m.rect(x + w - 1, y, 1, h, c);
});
def('text', function (m) { var c = m.pop(), y = m.pop(), x = m.pop(), n = m.pop(), a = m.pop(); m.text(memString(m, a, n), x, y, c & 255); });
def('num', function (m) { var c = m.pop(), y = m.pop(), x = m.pop(), n = m.pop(); m.text(String(n), x, y, c & 255); });
def('spr', function (m) { var f = m.pop(), y = m.pop(), x = m.pop(), t = m.pop(); m.sprite(t, x, y, f, 1); });
def('spr2x', function (m) { var f = m.pop(), y = m.pop(), x = m.pop(), t = m.pop(); m.sprite(t, x, y, f, 2); });
def('spr16', function (m) {
  // 2x2 metasprite: t t+1 on top, t+2 t+3 below; flips swap the quarters.
  var f = m.pop(), y = m.pop(), x = m.pop(), t = m.pop(), fx = f & 1, fy = f & 2;
  m.sprite(t + (fx ? 1 : 0) + (fy ? 2 : 0), x, y, f, 1);
  m.sprite(t + (fx ? 0 : 1) + (fy ? 2 : 0), x + 8, y, f, 1);
  m.sprite(t + (fx ? 1 : 0) + (fy ? 0 : 2), x, y + 8, f, 1);
  m.sprite(t + (fx ? 0 : 1) + (fy ? 0 : 2), x + 8, y + 8, f, 1);
});
def('tile!', function (m) { var ty = m.pop(), tx = m.pop(), L = m.pop() & 1, t = m.pop(); m.maps[L][(ty & 63) * 64 + (tx & 63)] = t & 0xffff; });
def('tile@', function (m) { var ty = m.pop(), tx = m.pop(), L = m.pop() & 1; m.push(s16(m.maps[L][(ty & 63) * 64 + (tx & 63)])); });
def('bg-clear', function (m) { m.maps[m.pop() & 1].fill(0); });
def('bg-scroll', function (m) { var y = m.pop(), x = m.pop(), L = m.pop() & 1; m.scroll[L * 2] = x & 511; m.scroll[L * 2 + 1] = y & 511; });
def('pal!', function (m) { var c = m.pop(), i = m.pop() & 255; m.pal[i] = c & 0x7fff; m.pal32[i] = to32(c & 0x7fff); });
def('pal@', function (m) { m.push(m.pal[m.pop() & 255]); });

// math / misc
var SIN = new Int16Array(256);
for (var si = 0; si < 256; si++) SIN[si] = Math.round(Math.sin(si * Math.PI / 128) * 127);
un('sin', function (a) { return SIN[a & 255]; });
un('cos', function (a) { return SIN[(a + 64) & 255]; });
def('rnd', function (m) { m.push(m.rnd(m.pop())); });
def('frame', function (m) { m.push(m.frame); });
def('score!', function (m) { m.score = m.pop(); });
def('turbo', function (m) { m.turbo = true; });
def('sfx', function (m) { var id = m.pop(); if (m.sfx.length < 8) m.sfx.push(id & 15); });
def('tone', function (m) {
  var vol = m.pop(), freq = m.pop(), ch = m.pop() & 7;
  m.tones.push({ ch: ch, freq: Math.max(0, freq & 0xffff), vol: Math.max(0, Math.min(15, vol)) });
});

// input
for (var ki = 0; ki < KEYS.length; ki++) con('k-' + KEYS[ki], ki);
def('pad', function (m) { m.push(m.cur); });
def('btn', function (m) { m.push(flag(m.cur & (1 << (m.pop() & 15)))); });
def('btnp', function (m) { var b = 1 << (m.pop() & 15); m.push(flag((m.cur & b) && !(m.prev & b))); });
con('screen-w', W); con('screen-h', H);

// `imm` flavours: true = runs at compile time only (compile-only words),
// 'interp' = always runs, an error inside a definition, 'both' = always runs.
for (var bi = 0; bi < BASE.length; bi++) {
  var bw = BASE[bi];
  if (bw.imm === 'interp') {
    if (bw.name !== ':') bw.prim = (function (f, n) {
      return function (m) { if (m.compiling) err(n + ' cannot be used inside a definition'); f(m); };
    })(bw.prim, bw.name);
    bw.imm = 'both';
  }
}

// ---- screenshots -------------------------------------------------------------
// The composited frame as a PNG (RGB, stored deflate: no zlib in QuickJS),
// scaled up `scale` times (nearest).
var CRC = null;
function crc32(buf, start, end) {
  if (!CRC) {
    CRC = new Int32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC[n] = c;
    }
  }
  var crc = -1;
  for (var i = start; i < end; i++) crc = CRC[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}
function encodePng(px, w, h, scale) {
  scale = Math.max(1, Math.min(8, scale | 0 || 1));
  var W2 = w * scale, H2 = h * scale, stride = W2 * 3 + 1;
  var raw = new Uint8Array(stride * H2);
  for (var y = 0; y < H2; y++) {
    var o = y * stride + 1, row = ((y / scale) | 0) * w;
    for (var x = 0; x < W2; x++) {
      var c = px[row + ((x / scale) | 0)];
      raw[o++] = c & 255; raw[o++] = (c >>> 8) & 255; raw[o++] = (c >>> 16) & 255;
    }
  }
  var blocks = Math.ceil(raw.length / 65535) || 1, zlen = 2 + raw.length + blocks * 5 + 4;
  var out = new Uint8Array(8 + 25 + 12 + zlen + 12), q = 0;
  function u32(v) { out[q++] = v >>> 24; out[q++] = v >>> 16 & 255; out[q++] = v >>> 8 & 255; out[q++] = v & 255; }
  function chunk(type, len, fill) {
    u32(len);
    var s = q;
    for (var i = 0; i < 4; i++) out[q++] = type.charCodeAt(i);
    fill();
    u32(crc32(out, s, q));
  }
  [137, 80, 78, 71, 13, 10, 26, 10].forEach(function (b) { out[q++] = b; });
  chunk('IHDR', 13, function () { u32(W2); u32(H2); out[q++] = 8; out[q++] = 2; out[q++] = 0; out[q++] = 0; out[q++] = 0; });
  chunk('IDAT', zlen, function () {
    out[q++] = 0x78; out[q++] = 0x01;
    var a1 = 1, a2 = 0;
    for (var p = 0; p < raw.length; p += 65535) {
      var n = Math.min(65535, raw.length - p), last = p + n >= raw.length;
      out[q++] = last ? 1 : 0; out[q++] = n & 255; out[q++] = n >>> 8; out[q++] = ~n & 255; out[q++] = (~n >>> 8) & 255;
      out.set(raw.subarray(p, p + n), q); q += n;
      for (var i = p; i < p + n; i++) { a1 = (a1 + raw[i]) % 65521; a2 = (a2 + a1) % 65521; }
    }
    u32(((a2 << 16) | a1) >>> 0);
  });
  chunk('IEND', 0, function () {});
  return out;
}

// ---- carts on disk (env.fs, relative to the data dir) ----------------------------
var CART_DIR = 'forth/carts', CURRENT = 'forth/current.json';
function cartName(n) { return String(n || '').toLowerCase().replace(/\.4th$/, '').replace(/[^a-z0-9_-]+/g, '-').slice(0, 40); }
function builtins() { return require('_forth_carts'); }
// [{name, title, builtin}] -- saved carts first, then built-ins not shadowed.
function listCarts(env) {
  var out = [], seen = {};
  var names = env.fs && env.fs.readDir ? env.fs.readDir(CART_DIR) || [] : [];
  names.sort();
  for (var i = 0; i < names.length; i++) {
    if (!/\.4th$/.test(names[i])) continue;
    var n = names[i].replace(/\.4th$/, '');
    seen[n] = 1; out.push({ name: n, title: n, builtin: false });
  }
  builtins().forEach(function (c) { if (!seen[c.name]) out.push({ name: c.name, title: c.title, builtin: true }); });
  return out;
}
function readCart(env, name) {
  name = cartName(name);
  var src = env.fs && env.fs.read ? env.fs.read(CART_DIR + '/' + name + '.4th') : null;
  if (src != null) return src;
  var b = builtins().filter(function (c) { return c.name === name; })[0];
  return b ? b.src : null;
}
function saveCart(env, name, src) {
  name = cartName(name);
  if (!name) return false;
  return !!env.fs.write(CART_DIR + '/' + name + '.4th', String(src));
}
// What is in the slot survives a reload / restart: forth/current.json.
function remember(env, m) {
  try { env.fs.write(CURRENT, JSON.stringify({ name: m.name, src: m.src })); } catch (e) {}
}
// The shared machine, booted with the last flashed cart (or hello).
function boot(env) {
  var m = module.exports.machine();
  if (m.booted) return m;
  m.booted = true;
  var cur = null;
  try { cur = JSON.parse(env.fs.read(CURRENT) || 'null'); } catch (e) {}
  if (cur && cur.src != null) m.flash(cur.src, cur.name);
  else m.flash(builtins()[0].src, builtins()[0].name);
  return m;
}

var SPEC = [
  'FORTHSTATION 16 -- BerrrForth fantasy console',
  'cells 16-bit signed; stacks 256; RAM 65536 cells; ' + OPS_PER_FRAME + ' ops/frame (turbo: 4x one frame)',
  'screen 256x224, palette 256 x 15-bit BGR (0-15 PICO-8, 16-231 6x6x6 cube, 232-255 grays)',
  'layers back to front: bitmap (cls pset rect text num) BG0 BG1 sprites',
  'cart lifecycle: source is interpreted, then init once, then update every vblank (60/s)',
  'stack: dup drop swap over rot -rot nip tuck pick 2dup 2drop 3drop ?dup 2swap 2over depth',
  'math: + - * / mod /mod */ negate abs min max clamp 1+ 1- 2* 2/  sin cos ( a256 -- -127..127 ) rnd ( n -- 0..n-1 )',
  'logic: = <> < > <= >= 0= 0<> 0< 0> u< within not and or xor invert lshift rshift true false',
  'memory: @ ! +! c@ c! , c, here allot cells cell+ chars fill erase  variable constant create',
  'control: : ; if else then begin until again while repeat do loop +loop i j leave unloop exit recurse',
  'text: ." s" type . u. .s cr emit space spaces char [char] bl words ( ) \\',
  'cls ( c -- )  pset ( x y c -- )  pget ( x y -- c )  rect ( x y w h c -- )  frame-rect ( x y w h c -- )',
  'text ( addr len x y c -- ) 3x5 font, 4px advance  num ( n x y c -- )',
  'tile: N then 8 rows of 8 hex pixels (. = 0 transparent)',
  'spr ( tile x y flags -- ) 8x8; spr2x doubled; spr16 2x2 of tile..tile+3. flags: 1 flip-x 2 flip-y, bank<<4 (palette bank*16)',
  'tile! ( t layer tx ty -- ) 64x64 map; t = tile | bank<<8 | $1000 flip-x | $2000 flip-y; tile@ ( layer tx ty -- t ) bg-clear ( layer -- )',
  'bg-scroll ( layer x y -- )  pal! ( i bgr15 -- )  pal@ ( i -- bgr15 )',
  'pad ( -- bits )  btn ( k -- f ) held  btnp ( k -- f ) pressed this frame',
  'k-up k-down k-left k-right k-a k-b k-x k-y k-l k-r k-start k-select = 0..11',
  'tone ( ch freq vol0-15 -- ) a short note; ch 0-2 square 3-5 triangle 6-7 saw',
  'sfx ( id -- ) 0 coin 1 jump 2 hit 3 blip 4 laser 5 power-up 6 explosion 7 select',
  'frame ( -- n )  score! ( n -- )  turbo  screen-w screen-h',
].join('\n');

var _machine = null;
module.exports = {
  W: W, H: H, KEYS: KEYS, OPS_PER_FRAME: OPS_PER_FRAME,
  Machine: Machine, encodePng: encodePng, SPEC: SPEC,
  boot: boot, remember: remember, listCarts: listCarts, readCart: readCart, saveCart: saveCart, cartName: cartName,
  machine: function () { return _machine || (_machine = new Machine()); },
  keyBit: function (name) { var i = KEYS.indexOf(String(name).toLowerCase().replace(/^k-/, '')); return i < 0 ? -1 : i; },
};
