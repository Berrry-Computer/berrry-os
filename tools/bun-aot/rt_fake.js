// Fake runtime for lifted AOT functions (node and QuickJS).
//
//   node rt_fake.js LIFTED.js FUNC SCENARIO.json [--bench N]
//   qjs --std rt_fake.js LIFTED.js FUNC SCENARIO.json [--bench N]
//
// Plays the scenario written by difftest.mjs: same registers, the same memory
// pages, the same scripted answers to calls. Prints the event list as JSON
// (calls, stores, ret/fault/trap) for comparison with the arm64 oracle.
// The runtime is a stand-in: a real shim maps cells to host objects; here
// memory is pages of bytes so that both sides read identical values.
'use strict';
var isQjs = typeof std !== 'undefined';
var argv = isQjs ? scriptArgs.slice(1) : process.argv.slice(2);
function readText(p) { return isQjs ? std.loadFile(p) : require('fs').readFileSync(p, 'utf8'); }
function out(s) { if (isQjs) std.out.puts(s + '\n'); else console.log(s); }
function now() {   // ms; os.now (µs) is newer than some qjs builds
  if (!isQjs) return Number(process.hrtime.bigint()) / 1e6;
  return typeof os !== 'undefined' && typeof os.now === 'function' ? os.now() / 1000 : Date.now();
}

var src = readText(argv[0]);
var fname = argv[1];
var sc = JSON.parse(readText(argv[2]));
var bench = argv.indexOf('--bench') >= 0 ? +argv[argv.indexOf('--bench') + 1] : 0;
var fn = (0, eval)('(' + src + ')');

function hex2bytes(h) { var b = new Uint8Array(h.length / 2); for (var i = 0; i < b.length; i++) b[i] = parseInt(h.substr(2 * i, 2), 16); return b; }
var pages = new Map();
for (var k in sc.pages) pages.set((parseInt(k, 16) / 4096) | 0, hex2bytes(sc.pages[k]));
function big(h) { return BigInt('0x' + h); }
var STACK_LO = 0x300000000 - 0x100000, STACK_HI = 0x300000000 + 0x1000;
for (var sp_ = STACK_LO; sp_ < STACK_HI; sp_ += 4096) if (!pages.has((sp_ / 4096) | 0)) pages.set((sp_ / 4096) | 0, new Uint8Array(4096));

var f64 = new Float64Array(1), i32 = new Int32Array(f64.buffer), f32 = new Float32Array(1), i32f = new Int32Array(f32.buffer);
var rt = {
  R: new Int32Array(64), RB: new Array(32).fill(0n), D: new Float64Array(32), H: 0, pc0: 0,
  fN: false, fZ: false, fC: false, fV: false, events: [], k: 0, logging: true,
};
function addr(l, h) {
  if ((h >>> 0) > 0x1fffff) throw { fault: hex64(l, h) };   // beyond 2^53: never mapped here
  return (h >>> 0) * 4294967296 + (l >>> 0);
}
function rd(a, n) {
  var v = 0, o = a % 4096;
  if (o + n <= 4096) {   // one page: one lookup
    var pg = pages.get((a / 4096) | 0);
    if (!pg) throw { fault: a.toString(16) };
    for (var j = n - 1; j >= 0; j--) v = v * 256 + pg[o + j];
    return v;
  }
  for (var i = n - 1; i >= 0; i--) { var p = pages.get((Math.floor((a + i) / 4096) | 0)); if (!p) throw { fault: a.toString(16) }; v = v * 256 + p[(a + i) % 4096]; }
  return v;
}
function wr(a, n, lo, hi) {
  var o = a % 4096;
  if (o + n <= 4096) {
    var pg = pages.get((a / 4096) | 0);
    if (!pg) throw { fault: a.toString(16) };
    for (var j = 0; j < n; j++) pg[o + j] = (j < 4 ? lo >>> (8 * j) : hi >>> (8 * (j - 4))) & 255;
    return;
  }
  for (var i = 0; i < n; i++) { var p = pages.get((Math.floor((a + i) / 4096) | 0)); if (!p) throw { fault: a.toString(16) }; p[(a + i) % 4096] = ((i < 4 ? lo >>> (8 * i) : hi >>> (8 * (i - 4))) & 255); }
}
function hex64(l, h) { return ((h >>> 0) ? (h >>> 0).toString(16) + ('00000000' + (l >>> 0).toString(16)).slice(-8) : (l >>> 0).toString(16)); }
rt.ld8 = function (l, h) { return rd(addr(l, h), 1); };
rt.ld16 = function (l, h) { return rd(addr(l, h), 2); };
rt.ld32 = function (l, h) { return rd(addr(l, h), 4) | 0; };
rt.ld8s = function (l, h) { return (rd(addr(l, h), 1) << 24) >> 24; };
rt.ld16s = function (l, h) { return (rd(addr(l, h), 2) << 16) >> 16; };
rt.ld32s = rt.ld32;
rt.ld64 = function (l, h) { var a = addr(l, h); if (!pages.get((Math.floor((a + 7) / 4096) | 0))) throw { fault: a.toString(16) }; var lo = rd(a, 4) | 0; rt.H = rd(a + 4, 4) | 0; return lo; };
function st(a, n, lo, hi) {
  wr(a, n, lo, hi);   // first: a store that faults is not logged (the oracle logs completed stores)
  if (rt.logging && !(a >= STACK_LO && a < STACK_HI)) {
    var m = n == 8 ? hex64(lo, hi) : ((n == 4 ? lo >>> 0 : lo & ((1 << (8 * n)) - 1)) >>> 0).toString(16);
    rt.events.push(['st', a.toString(16), n, m]);
  }
}
rt.st8 = function (l, h, v) { st(addr(l, h), 1, v, 0); };
rt.st16 = function (l, h, v) { st(addr(l, h), 2, v, 0); };
rt.st32 = function (l, h, v) { st(addr(l, h), 4, v, 0); };
rt.st64 = function (l, h, vl, vh) { st(addr(l, h), 8, vl, vh); };
// BigInt-mode memory
function bsplit(a) { return [Number(a & 0xffffffffn) | 0, Number(a >> 32n) | 0]; }
rt.B_ld8 = function (a) { var s = bsplit(a); return BigInt(rt.ld8(s[0], s[1])); };
rt.B_ld16 = function (a) { var s = bsplit(a); return BigInt(rt.ld16(s[0], s[1])); };
rt.B_ld32 = function (a) { var s = bsplit(a); return BigInt(rt.ld32(s[0], s[1]) >>> 0); };
rt.B_ld64 = function (a) { var s = bsplit(a); var l = rt.ld64(s[0], s[1]); return (BigInt(rt.H >>> 0) << 32n) | BigInt(l >>> 0); };
rt.B_st8 = function (a, v) { var s = bsplit(a); rt.st8(s[0], s[1], Number(v & 0xffn)); };
rt.B_st16 = function (a, v) { var s = bsplit(a); rt.st16(s[0], s[1], Number(v & 0xffffn)); };
rt.B_st32 = function (a, v) { var s = bsplit(a); rt.st32(s[0], s[1], Number(v & 0xffffffffn) | 0); };
rt.B_st64 = function (a, v) { var s = bsplit(a), t = bsplit(v); rt.st64(s[0], s[1], t[0], t[1]); };

rt.mode = 'pair';
rt.call = function (target) {
  var regs = [];
  for (var r = 0; r < 11; r++) regs.push(rt.mode == 'pair' ? hex64(rt.R[2 * r], rt.R[2 * r + 1]) : rt.RB[r].toString(16));
  if (rt.logging) rt.events.push(['call', target].concat(regs));
  if (rt.k > 20000) throw { timeout: 1 };
  var s = sc.script[rt.k++ % sc.script.length];
  var v = big(s[0]);
  rt.R[0] = Number(v & 0xffffffffn) | 0; rt.R[1] = Number(v >> 32n) | 0; rt.RB[0] = v;
  rt.fN = !!(s[1] & 8); rt.fZ = !!(s[1] & 4); rt.fC = !!(s[1] & 2); rt.fV = !!(s[1] & 1);
};
rt.callr = function (l, h) { var a = addr(l, h); rt.call(a >= sc.code && a < sc.code + 0x10000000 ? a - sc.code : a); };
rt.B_callr = function (a) { var s = bsplit(a); rt.callr(s[0], s[1]); };
rt.poll = function () {};
rt.trap = function (pc) { return { trap: pc } };
rt.unimpl = function (pc) { throw { unimpl: pc }; };
rt.fellOff = function () { return { noreturn: 1 }; };   // only after a final call
rt.badPc = function (pc) { return { badpc: pc }; };
rt.bits2d = function (l, h) { i32[0] = l; i32[1] = h; return f64[0]; };
rt.d2bits = function (d) { f64[0] = d; rt.H = i32[1]; return i32[0]; };
rt.bits2f = function (l) { i32f[0] = l; return f32[0]; };
rt.f2bits = function (d) { f32[0] = d; return i32f[0]; };
rt.B_bits2d = function (b) { var s = bsplit(b); return rt.bits2d(s[0], s[1]); };
rt.B_d2bits = function (d) { var l = rt.d2bits(d); return (BigInt(rt.H >>> 0) << 32n) | BigInt(l >>> 0); };
rt.B_bits2f = function (b) { return rt.bits2f(Number(b & 0xffffffffn) | 0); };
rt.B_f2bits = function (d) { return BigInt(rt.f2bits(d) >>> 0); };
rt.roundEven = function (x) { var r = Math.round(x); return (Math.abs(x % 1) == 0.5 && r % 2) ? r - 1 : r; };
rt.roundAway = function (x) { return x < 0 ? -Math.round(-x) : Math.round(x); };

// rare 64-bit ops, written once over BigInt; pair-mode wrappers below
var U = function (v, w) { return BigInt.asUintN(w, v); }, S = function (v, w) { return BigInt.asIntN(w, v); };
function fcvt(d, w, signed, rnd) {
  if (d != d) return 0n;
  var t = rnd(d), lo = signed ? -(2 ** (w - 1)) : 0, hi = signed ? 2 ** (w - 1) - 1 : 2 ** w - 1;
  t = t < lo ? lo : t > hi ? hi : t;
  return U(BigInt(t), w);
}
var OPS = {
  mul: function (w, a, b) { return U(a * b, w); },
  madd: function (w, a, b, c) { return U(c + a * b, w); },
  msub: function (w, a, b, c) { return U(c - a * b, w); },
  mneg: function (w, a, b) { return U(-a * b, w); },
  smull: function (w, a, b) { return U(S(a, 32) * S(b, 32), 64); },
  umull: function (w, a, b) { return U(U(a, 32) * U(b, 32), 64); },
  smaddl: function (w, a, b, c) { return U(c + S(a, 32) * S(b, 32), 64); },
  umaddl: function (w, a, b, c) { return U(c + U(a, 32) * U(b, 32), 64); },
  smulh: function (w, a, b) { return U((S(a, 64) * S(b, 64)) >> 64n, 64); },
  umulh: function (w, a, b) { return U((a * b) >> 64n, 64); },
  sdiv: function (w, a, b) { return b == 0n ? 0n : U(S(a, w) / S(b, w), w); },
  udiv: function (w, a, b) { return b == 0n ? 0n : a / b; },
  ubfx: function (w, a, lsb, wd) { return U(a >> BigInt(lsb), wd); },
  sbfx: function (w, a, lsb, wd) { return U(S(a >> BigInt(lsb), wd), w); },
  ubfiz: function (w, a, lsb, wd) { return U(U(a, wd) << BigInt(lsb), w); },
  sbfiz: function (w, a, lsb, wd) { return U(S(a, wd) << BigInt(lsb), w); },
  bfi: function (w, d, a, lsb, wd) { var m = ((1n << BigInt(wd)) - 1n) << BigInt(lsb); return U((d & ~m) | ((a << BigInt(lsb)) & m), w); },
  bfxil: function (w, d, a, lsb, wd) { var m = (1n << BigInt(wd)) - 1n; return U((d & ~m) | ((a >> BigInt(lsb)) & m), w); },
  extr: function (w, a, b, lsb) { return U(((a << BigInt(w)) | U(b, w)) >> BigInt(lsb), w); },
  clz: function (w, a) { var n = 0; for (var i = w - 1; i >= 0 && !((a >> BigInt(i)) & 1n); i--) n++; return BigInt(n); },
  cls: function (w, a) { var s = (a >> BigInt(w - 1)) & 1n, n = 0; for (var i = w - 2; i >= 0 && ((a >> BigInt(i)) & 1n) == s; i--) n++; return BigInt(n); },
  rbit: function (w, a) { var r = 0n; for (var i = 0; i < w; i++) if ((a >> BigInt(i)) & 1n) r |= 1n << BigInt(w - 1 - i); return r; },
  rev: function (w, a) { var r = 0n; for (var i = 0; i < w / 8; i++) r = (r << 8n) | ((a >> BigInt(8 * i)) & 255n); return r; },
  rev16: function (w, a) { var r = 0n; for (var i = 0; i < w / 16; i++) { var h = (a >> BigInt(16 * i)) & 0xffffn; r |= (((h & 255n) << 8n) | (h >> 8n)) << BigInt(16 * i); } return r; },
  rev32: function (w, a) { return (OPS.rev(32, a & 0xffffffffn)) | (OPS.rev(32, a >> 32n) << 32n); },
  sxtw: function (w, a) { return U(S(a, 32), w); }, sxtb: function (w, a) { return U(S(a, 8), w); }, sxth: function (w, a) { return U(S(a, 16), w); },
  uxtb: function (w, a) { return U(a, 8); }, uxth: function (w, a) { return U(a, 16); },
  lslv: function (w, a, b) { return U(a << (b % BigInt(w)), w); }, lsrv: function (w, a, b) { return U(a, w) >> (b % BigInt(w)); },
  asrv: function (w, a, b) { return U(S(a, w) >> (b % BigInt(w)), w); },
  rorv: function (w, a, b) { var s = b % BigInt(w); return U((a >> s) | (a << (BigInt(w) - s)), w); },
};
var FC = { fcvtzs: [1, Math.trunc], fcvtzu: [0, Math.trunc], fcvtns: [1, rt.roundEven], fcvtms: [1, Math.floor], fcvtps: [1, Math.ceil], fcvtas: [1, rt.roundAway] };
function install(name, w) {
  var op = OPS[name], fc = FC[name];
  rt['B_' + name + w] = function () {
    if (fc) return fcvt(arguments[0], w, fc[0], fc[1]);
    var a = [w]; for (var i = 0; i < arguments.length; i++) a.push(typeof arguments[i] == 'bigint' ? arguments[i] : arguments[i]);
    return op.apply(null, a);
  };
  // pair mode: (l,h) pairs for registers, plain numbers for immediates; fcvt takes a double
  rt[name + w] = function () {
    var a = [], i = 0, args = arguments;
    if (fc) { var r = fcvt(args[0], w, fc[0], fc[1]); rt.H = Number(r >> 32n) | 0; return Number(r & 0xffffffffn) | 0; }
    var regs = REGARGS[name];
    for (var n = 0; n < regs; n++) { a.push((BigInt(args[i + 1] >>> 0) << 32n) | BigInt(args[i] >>> 0)); i += 2; }
    for (; i < args.length; i++) a.push(args[i]);
    var r = op.apply(null, [w].concat(a));
    rt.H = Number(r >> 32n) | 0; return Number(r & 0xffffffffn) | 0;
  };
}
var REGARGS = { mul: 2, madd: 3, msub: 3, mneg: 2, smull: 2, umull: 2, smaddl: 3, umaddl: 3, smulh: 2, umulh: 2, sdiv: 2, udiv: 2,
  ubfx: 1, sbfx: 1, ubfiz: 1, sbfiz: 1, bfi: 2, bfxil: 2, extr: 2, clz: 1, cls: 1, rbit: 1, rev: 1, rev16: 1, rev32: 1, sxtw: 1, sxtb: 1, sxth: 1,
  uxtb: 1, uxth: 1, lslv: 2, lsrv: 2, asrv: 2, rorv: 2 };
for (var nm in OPS) { install(nm, 32); install(nm, 64); }
for (var nm2 in FC) { install(nm2, 32); install(nm2, 64); }
rt.scvtf64 = function (l, h) { return Number(BigInt.asIntN(64, (BigInt(h >>> 0) << 32n) | BigInt(l >>> 0))); };
rt.ucvtf64 = function (l, h) { return (h >>> 0) * 4294967296 + (l >>> 0); };
rt.ror64 = function (l, h, n) { var r = OPS.rorv(64, (BigInt(h >>> 0) << 32n) | BigInt(l >>> 0), BigInt(n)); rt.H = Number(r >> 32n) | 0; return Number(r & 0xffffffffn) | 0; };

var REG0 = [];
for (var r0 = 0; r0 < 32; r0++) REG0.push(sc.regs[r0] !== undefined ? big(sc.regs[r0]) : 0n);
function setup(mode) {
  var sp0 = big(sc.sp0.replace('0x', '')); rt.SPL = Number(sp0 & 0xffffffffn) | 0; rt.SPH = Number(sp0 >> 32n) | 0; rt.SPB = sp0;
  rt.mode = mode; rt.k = 0; rt.events = []; rt.pc0 = sc.pc0 || 0;
  for (var r = 0; r < 32; r++) { var v = REG0[r]; rt.R[2 * r] = Number(v & 0xffffffffn) | 0; rt.R[2 * r + 1] = Number(v >> 32n) | 0; rt.RB[r] = v; }
  rt.D.fill(0);
}
var mode = src.indexOf('rt.RB[') >= 0 ? 'big' : 'pair';
function once() {
  setup(mode);
  var end;
  try { fn(rt); end = mode == 'pair' ? ['ret', hex64(rt.R[0], rt.R[1]), hex64(rt.R[2], rt.R[3])] : ['ret', rt.RB[0].toString(16), rt.RB[1].toString(16)]; }
  catch (e) {
    if (e && e.fault) end = ['fault', e.fault];
    else if (e && e.trap !== undefined) end = ['trap', e.trap];
    else if (e && e.unimpl !== undefined) end = ['unimpl', e.unimpl];
    else if (e && e.timeout) end = ['timeout'];
    else if (e && e.noreturn) end = ['noreturn'];
    else end = ['error', String(e && e.message || JSON.stringify(e))];
  }
  return rt.events.concat([end]);
}
var ev = once();
if (bench) {
  rt.logging = false;
  var saved = new Map(); pages.forEach(function (v, k) { saved.set(k, v.slice()); });
  var t0 = now();
  for (var i = 0; i < bench; i++) { once(); }
  var dt = now() - t0;
  // harness cost alone (register setup + result formatting / exception), subtracted for us_net
  var t1 = now();
  for (var j = 0; j < bench; j++) { setup(mode); try { throw { fault: '0' }; } catch (e) { rt.events.concat([['fault', e.fault]]); } }
  var dh = now() - t1;
  out(JSON.stringify({ bench: bench, ms: dt, us_per_call: 1000 * dt / bench, us_harness: 1000 * dh / bench, us_net: 1000 * (dt - dh) / bench }));
} else out(JSON.stringify(ev));
