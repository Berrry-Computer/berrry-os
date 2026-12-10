// Rule-based lifter: Bun AOT arm64 function -> plain JavaScript.
//
// Generic: no per-function code. Input is the decoder's structured form
// (arm64-decode.mjs) grouped by bunops.mjs into Bun pseudo-ops; the rules
// below are keyed by pseudo-op where Bun's ABI decides the translation and by
// instruction for plain integer / FP arithmetic. Registers become JS locals,
// typed with asm.js-style coercions. Two encodings of 64-bit registers:
//
//   pair  every x register is two int32 locals (xNl, xNh); w ops touch only l
//   big   every x register is one BigInt local, normalized with asUintN(64)
//
// Pseudo-op rules:
//   Frame/Return   prologue/epilogue, callee saves -> dropped (locals are per call)
//   stack slots    [sp|x29 + const] -> slot locals sNNN (when no stack address
//                  escapes; else the frame lives in rt memory: stack_mem)
//   CallStub/Call  bl -> rt.call(target, sp): x0..x10 out through rt.R, x0 and
//                  NZCV back (Bun stubs return flags). Throw = noreturn call.
//   ShapeGuard     always-slow-path: the guard never succeeds, the fast path
//                  behind it (FastPath) is not emitted
//   TagCheck/Box*  bit-exact integer ops on the JSValue encoding
//   LoopPoll       load into zr -> rt.poll()
//   Load/StoreField, statics -> rt.ldN/stN (the runtime decides what it is)
//   control        CFG blocks -> `for(;;) switch(pc)`; resume points and
//                  catch handlers are just more cases (entered via rt.pc0)
//
// Output: `function f_<off>(rt)` that reads x0..x10 from rt.R / rt.RB and
// writes x0, x1 back on return. Any instruction without a rule becomes
// rt.unimpl(pc) and is counted.
import { Fn, classify, branchTarget, pseudoOps } from './bunops.mjs';

const M32 = 0xffffffffn, M64 = (1n << 64n) - 1n;
const s32 = (v) => Number(BigInt.asIntN(32, BigInt(v)));

class Unsupported extends Error {}
const U = (m) => { throw new Unsupported(m); };

/** (kind, index): x|w|sp|zrx|zrw|b|h|s|d|q|v */
function rinfo(o) {
  if (o.k === 'sp' || o.k === 'wsp') return ['sp', 31];
  if (o.k === 'xzr') return ['zrx', 31];
  if (o.k === 'wzr') return ['zrw', 31];
  return [o.k, o.i];
}
const isReg = (o) => o && o.t === 'reg';
const isImm = (o) => o && o.t === 'imm';
const immOf = (o) => (o.shift ? o.v << BigInt(o.shift) : o.v);

const COND_JS = {
  eq: 'fZ', ne: '!fZ', hs: 'fC', cs: 'fC', lo: '!fC', cc: '!fC', mi: 'fN', pl: '!fN', vs: 'fV', vc: '!fV',
  hi: '(fC&&!fZ)', ls: '(!fC||fZ)', ge: '(fN==fV)', lt: '(fN!=fV)', gt: '(!fZ&&fN==fV)', le: '(fZ||fN!=fV)', al: 'true', nv: 'true',
};

const LOADS = { ldr: 8, ldur: 8, ldrb: 1, ldurb: 1, ldrh: 2, ldurh: 2, ldrsw: 4, ldursw: 4, ldrsb: 1, ldursb: 1, ldrsh: 2, ldursh: 2, ldar: 8, ldarb: 1, ldarh: 2, ldapr: 8, ldaxr: 8, ldxr: 8 };
const STORES = { str: 8, stur: 8, strb: 1, sturb: 1, strh: 2, sturh: 2, stlr: 8, stlrb: 1, stlrh: 2 };
const PAIRS = new Set(['ldp', 'stp', 'ldpsw', 'ldnp', 'stnp']);
const FLAG_WRITERS = new Set(['cmp', 'cmn', 'tst', 'adds', 'subs', 'ands', 'bics', 'negs', 'ccmp', 'ccmn', 'fcmp', 'fcmpe', 'bl', 'blr']);
const FLAG_READERS = new Set(['csel', 'csinc', 'csinv', 'csneg', 'cset', 'csetm', 'cinc', 'cinv', 'cneg', 'fcsel', 'ccmp', 'ccmn', 'adc', 'adcs', 'sbc', 'sbcs']);
const CBRS = new Set(['cbz', 'cbnz', 'tbz', 'tbnz']);

class Lifter {
  constructor(img, fn, startsSet, isStub, mode = 'pair') {
    Object.assign(this, { img, fn, mode, startsSet, isStub });
    this.out = []; this.tmp = 0;
    this.regs = new Set(); this.fregs = new Set(); this.slots = new Set();
    this.unimpl = []; this.stats = { stack_mode: 'locals' };
    this.opt = false; this.flLive = true; this.synced = null; this.stackMem = false;
  }

  t() { return 't' + ++this.tmp; }
  e(s) { this.out.push(s); }
  P() { return this.mode === 'pair'; }

  const(v, w) {
    v = BigInt.asUintN(w === 64 ? 64 : 32, BigInt(v));
    if (this.P()) return [String(s32(v)), w === 64 ? String(s32(v >> 32n)) : '0'];
    return [v + 'n'];
  }

  reg(o, w) {
    const [k, i] = rinfo(o);
    if (k === 'zrx' || k === 'zrw') return this.const(0, 64);
    if (k === 'sp') {
      // the stack is virtual: sp as a number is rt's base + the delta
      if (this.sp === null || this.sp === undefined) U('sp unknown');
      return this.P() ? [`((rt.SPL+${this.sp})|0)`, 'rt.SPH'] : [`(rt.SPB+${this.sp}n)`];
    }
    if (k !== 'x' && k !== 'w') U('reg kind ' + k);
    this.regs.add(i);
    if (this.P()) return [`x${i}l`, k === 'x' && w !== 32 ? `x${i}h` : '0'];
    return k === 'x' && w !== 32 ? [`x${i}`] : [`(x${i}&0xffffffffn)`];
  }

  setreg(o, v, w) {
    const [k, i] = rinfo(o);
    if (k === 'zrx' || k === 'zrw') return;
    if (k !== 'x' && k !== 'w') U('write reg kind ' + k);
    this.regs.add(i);
    if (this.synced) this.synced.delete(i);
    if (this.P()) {
      if (w === 32 || k === 'w') this.e(`x${i}l=${v[0]};x${i}h=0;`);
      else {
        if (v[0] === `x${i}h`) U('alias');
        this.e(`x${i}l=${v[0]};x${i}h=${v[1]};`);
      }
    } else if (w === 32 || k === 'w') this.e(`x${i}=BigInt.asUintN(32,${v[0]});`);
    else this.e(`x${i}=${v[0]};`);
  }

  width(o) {
    const k = isReg(o) ? rinfo(o)[0] : 'x';
    return k === 'w' || k === 'zrw' ? 32 : 64;
  }

  tmpv(v, w) {
    if (this.P()) {
      const a = this.t(), b = this.t();
      this.e(`var ${a}=${v[0]}|0,${b}=${w === 64 ? v[1] : '0'}|0;`);
      return [a, b];
    }
    const a = this.t();
    this.e(`var ${a}=${v[0]};`);
    return [a];
  }

  shiftImm(v, kind, n, w) {
    n = Number(n);
    if (n === 0) return v;
    if (this.P()) {
      const [l, h] = v, a = this.t(), b = this.t();
      if (w === 32) {
        if (kind === 'ror') this.e(`var ${a}=((${l}>>>${n})|(${l}<<${32 - n}))|0,${b}=0;`);
        else this.e(`var ${a}=(${l}${{ lsl: '<<', lsr: '>>>', asr: '>>' }[kind]}${n})|0,${b}=0;`);
        return [a, b];
      }
      if (kind === 'lsl') {
        if (n >= 32) this.e(`var ${a}=0,${b}=(${l}<<${n - 32})|0;`);
        else this.e(`var ${a}=(${l}<<${n})|0,${b}=((${h}<<${n})|(${l}>>>${32 - n}))|0;`);
      } else if (kind === 'lsr') {
        if (n >= 32) this.e(`var ${a}=(${h}>>>${n - 32})|0,${b}=0;`);
        else this.e(`var ${a}=((${l}>>>${n})|(${h}<<${32 - n}))|0,${b}=(${h}>>>${n})|0;`);
      } else if (kind === 'asr') {
        if (n >= 32) this.e(`var ${a}=(${h}>>${n < 64 ? n - 32 : 31})|0,${b}=${h}>>31;`);
        else this.e(`var ${a}=((${l}>>>${n})|(${h}<<${32 - n}))|0,${b}=${h}>>${n};`);
      } else this.e(`var ${a}=rt.ror64(${l},${h},${n}),${b}=rt.H;`);
      return [a, b];
    }
    const x = v[0], a = this.t();
    const W = w;
    if (kind === 'lsl') this.e(`var ${a}=BigInt.asUintN(${W},${x}<<${n}n);`);
    else if (kind === 'lsr') this.e(`var ${a}=${x}>>${n}n;`);
    else if (kind === 'asr') this.e(`var ${a}=BigInt.asUintN(${W},BigInt.asIntN(${W},${x})>>${n}n);`);
    else this.e(`var ${a}=BigInt.asUintN(${W},(${x}>>${n}n)|(${x}<<${W - n}n));`);
    return [a];
  }

  extend(v, name, w) {
    if (name === 'uxtx' || name === 'sxtx' || name === 'lsl') return v;
    const bits = { b: 8, h: 16, w: 32 }[name[3]];
    const signed = name[0] === 's';
    if (this.P()) {
      const l = v[0], a = this.t(), b = this.t();
      const lo = bits === 32 ? `${l}|0` : signed ? `((${l}<<${32 - bits})>>${32 - bits})` : `(${l}&${(1 << bits) - 1})`;
      const hi = signed ? `(${a}>>31)` : '0';
      this.e(`var ${a}=${lo},${b}=${w === 64 ? hi : '0'};`);
      return [a, b];
    }
    const a = this.t();
    if (signed) this.e(`var ${a}=BigInt.asUintN(${w},BigInt.asIntN(${bits},${v[0]}));`);
    else this.e(`var ${a}=BigInt.asUintN(${bits},${v[0]});`);
    return [a];
  }

  operand(o, w) {
    if (isImm(o)) return this.const(immOf(o), w);
    if (!isReg(o)) U('operand type');
    const k = rinfo(o)[0];
    let v = this.reg(o, k === 'w' || k === 'zrw' ? 32 : w);
    if (o.ext) {
      v = this.extend(v, o.ext, w);
      if (o.amt) v = this.shiftImm(v, 'lsl', o.amt, w);
    } else if (o.shift && o.amt) v = this.shiftImm(v, o.shift, o.amt, w);
    return v;
  }

  addsub(a, b, w, sub, flags, carryIn = null) {
    if (this.P()) {
      const [al, ah] = a, [bl, bh] = b, rl = this.t(), rh = this.t();
      if (w === 32) {
        this.e(`var ${rl}=(${al}${sub ? '-' : '+'}${bl}${carryIn === null ? '' : sub ? '-(1-fC)' : '+fC'})|0,${rh}=0;`);
        if (flags && this.flLive) {
          if (sub) this.e(`fN=${rl}<0;fZ=${rl}==0;fC=(${al}>>>0)>=(${bl}>>>0);fV=((${al}^${bl})&(${al}^${rl}))<0;`);
          else this.e(`fN=${rl}<0;fZ=${rl}==0;fC=((${al}>>>0)+(${bl}>>>0))>4294967295;fV=(~(${al}^${bl})&(${al}^${rl}))<0;`);
        }
        return [rl, rh];
      }
      if (sub) {
        this.e(`var ${rl}=(${al}-${bl})|0,${rh}=(${ah}-${bh}-(((${al}>>>0)<(${bl}>>>0))|0))|0;`);
        if (flags && this.flLive) this.e(`fN=${rh}<0;fZ=(${rl}|${rh})==0;fC=((${ah}>>>0)>(${bh}>>>0))||((${ah}|0)==${bh}&&(${al}>>>0)>=(${bl}>>>0));fV=((${ah}^${bh})&(${ah}^${rh}))<0;`);
      } else {
        this.e(`var ${rl}=(${al}+${bl})|0,${rh}=(${ah}+${bh}+(((${rl}>>>0)<(${al}>>>0))|0))|0;`);
        if (flags && this.flLive) this.e(`fN=${rh}<0;fZ=(${rl}|${rh})==0;fC=((${ah}>>>0)+(${bh}>>>0)+(((${rl}>>>0)<(${al}>>>0))|0))>4294967295;fV=(~(${ah}^${bh})&(${ah}^${rh}))<0;`);
      }
      return [rl, rh];
    }
    const [x] = a, [y] = b, r = this.t();
    this.e(`var ${r}=BigInt.asUintN(${w},${x}${sub ? '-' : '+'}${y});`);
    if (flags && this.flLive) {
      const top = (1n << BigInt(w - 1)) + 'n';
      if (sub) this.e(`fN=(${r}&${top})!=0n;fZ=${r}==0n;fC=${x}>=${y};fV=(((${x}^${y})&(${x}^${r}))&${top})!=0n;`);
      else this.e(`fN=(${r}&${top})!=0n;fZ=${r}==0n;fC=(${x}+${y})>${(1n << BigInt(w)) - 1n}n;fV=((~(${x}^${y})&(${x}^${r}))&${top})!=0n;`);
    }
    return [r];
  }

  logic(a, b, w, op, flags, invertB = false) {
    if (this.P()) {
      const rl = this.t(), rh = this.t();
      const [bl, bh] = invertB ? [`~${b[0]}`, `~${b[1]}`] : b;
      this.e(`var ${rl}=(${a[0]}${op}${bl})|0,${rh}=${w === 32 ? '0' : `(${a[1]}${op}${bh})|0`};`);
      if (flags && this.flLive) {
        if (w === 32) this.e(`fN=${rl}<0;fZ=${rl}==0;fC=false;fV=false;`);
        else this.e(`fN=${rh}<0;fZ=(${rl}|${rh})==0;fC=false;fV=false;`);
      }
      return [rl, rh];
    }
    const r = this.t(), y = invertB ? `(~${b[0]})` : b[0];
    this.e(`var ${r}=BigInt.asUintN(${w},${a[0]}${op}${y});`);
    if (flags && this.flLive) this.e(`fN=(${r}&${1n << BigInt(w - 1)}n)!=0n;fZ=${r}==0n;fC=false;fV=false;`);
    return [r];
  }

  helper(name, args, w) {
    if (this.P()) {
      const a = this.t(), b = this.t();
      this.e(`var ${a}=rt.${name}(${args.flatMap((v) => (Array.isArray(v) ? v : [v])).join(',')})|0,${b}=rt.H|0;`);
      return [a, b];
    }
    const a = this.t();
    this.e(`var ${a}=rt.B_${name}(${args.map((v) => (Array.isArray(v) ? v[0] : v)).join(',')});`);
    return [a];
  }

  // ------------------------------------------------------------ memory
  indexValue(mem) {
    const ki = rinfo(mem.index)[0];
    let idx = this.reg(mem.index, ki === 'w' ? 32 : 64);
    if (mem.ext && mem.ext !== 'lsl') idx = this.extend(idx, mem.ext, 64);
    if (mem.amt) idx = this.shiftImm(idx, 'lsl', mem.amt, 64);
    return idx;
  }

  memAddr(mem, disp) {
    const [kb, ib] = rinfo(mem.base);
    if (kb === 'sp' || (kb === 'x' && ib === 29 && this.fp !== null)) {
      const delta = kb === 'sp' ? this.sp : this.fp;
      if (!mem.index) return ['slot', delta + disp];
      if (!this.stackMem) U('indexed stack');
      let v = this.spaddr(delta);
      v = this.addsub(v, this.indexValue(mem), 64, false, false);
      if (disp) v = this.addsub(v, this.const(disp, 64), 64, false, false);
      return ['mem', v];
    }
    let v = this.reg(mem.base);
    if (mem.index) v = this.addsub(v, this.indexValue(mem), 64, false, false);
    if (disp) v = this.addsub(v, this.const(disp, 64), 64, false, false);
    return ['mem', v];
  }

  spaddr(off) { return this.P() ? [`((rt.SPL+${off})|0)`, 'rt.SPH'] : [`(rt.SPB+${off}n)`]; }

  load(dst, size, signed, where, fp = false) {
    let [kind, a] = where;
    if (kind === 'slot' && this.stackMem) [kind, a] = ['mem', this.spaddr(a)];
    const w = !fp && ['w', 'zrw'].includes(rinfo(dst)[0]) ? 32 : 64;
    let val;
    if (kind === 'slot') { this.slotAccess(a, size); val = this.slotRead(a, size, signed, w); } else val = this.memRead(a, size, signed, w);
    if (fp) this.fpwrite(dst, val, size); else this.setreg(dst, val, w);
  }

  slotAccess(off, size) {
    if (off % 8 && !(size === 4 && off % 4 === 0)) U('unaligned slot');
    if (size < 4) U('sub-word slot');
    const m8 = ((off % 8) + 8) % 8;
    if (size === 16) { this.slots.add(off); this.slots.add(off + 8); } else this.slots.add(off - m8);
  }

  sname(off) { return 's' + (off < 0 ? 'm' : '') + Math.abs(off); }

  slotRead(off, size, signed, w) {
    const m8 = ((off % 8) + 8) % 8, n = this.sname(off - m8);
    if (this.P()) {
      if (size === 8) return [n + 'l', n + 'h'];
      const part = m8 === 0 ? n + 'l' : n + 'h';
      return [part, signed && w === 64 ? `(${part}>>31)` : '0'];
    }
    if (size === 8) return [n];
    const x = m8 === 0 ? `(${n}&0xffffffffn)` : `(${n}>>32n)`;
    return signed && w === 64 ? [`BigInt.asUintN(64,BigInt.asIntN(32,${x}))`] : [x];
  }

  slotWrite(off, size, v) {
    const m8 = ((off % 8) + 8) % 8, n = this.sname(off - m8);
    if (this.P()) {
      if (size === 8) this.e(`${n}l=${v[0]};${n}h=${v[1]};`);
      else this.e(`${n}${m8 === 0 ? 'l' : 'h'}=${v[0]};`);
      return;
    }
    if (size === 8) this.e(`${n}=${v[0]};`);
    else if (m8 === 0) this.e(`${n}=(${n}&0xffffffff00000000n)|BigInt.asUintN(32,${v[0]});`);
    else this.e(`${n}=(${n}&0xffffffffn)|(BigInt.asUintN(32,${v[0]})<<32n);`);
  }

  memRead(a, size, signed, w) {
    if (this.P()) {
      const r = this.t(), h = this.t();
      if (size === 8) this.e(`var ${r}=rt.ld64(${a[0]},${a[1]})|0,${h}=rt.H|0;`);
      else this.e(`var ${r}=rt.${{ 1: 'ld8', 2: 'ld16', 4: 'ld32' }[size]}${signed ? 's' : ''}(${a[0]},${a[1]})|0,${h}=${signed && w === 64 ? r + '>>31' : '0'};`);
      return [r, h];
    }
    const r = this.t(), f = { 1: 'ld8', 2: 'ld16', 4: 'ld32', 8: 'ld64' }[size];
    if (signed && size < 8) this.e(`var ${r}=BigInt.asUintN(${w},BigInt.asIntN(${size * 8},rt.B_${f}(${a[0]})));`);
    else this.e(`var ${r}=rt.B_${f}(${a[0]});`);
    return [r];
  }

  memWrite(a, size, v) {
    if (this.P()) {
      if (size === 8) this.e(`rt.st64(${a[0]},${a[1]},${v[0]},${v[1]});`);
      else this.e(`rt.st${size * 8}(${a[0]},${a[1]},${v[0]});`);
      return;
    }
    this.e(`rt.B_st${size * 8}(${a[0]},${v[0]});`);
  }

  store(src, size, where, fp = false) {
    let [kind, a] = where, v;
    if (fp) v = this.fpreadBits(src, size);
    else {
      const w = ['w', 'zrw'].includes(rinfo(src)[0]) ? 32 : 64;
      v = this.reg(src, w);
      if (this.P() && w === 32) v = [v[0], '0'];
    }
    if (kind === 'slot' && this.stackMem) [kind, a] = ['mem', this.spaddr(a)];
    if (kind === 'slot') { this.slotAccess(a, size); this.slotWrite(a, size, v); } else this.memWrite(a, size, v);
  }

  // ------------------------------------------------------------ fp regs
  fpname(o) {
    const [k, i] = rinfo(o);
    if (!['d', 's', 'q'].includes(k)) U('fp reg ' + k);
    this.fregs.add(i);
    return ['d' + i, k];
  }

  fpwrite(o, bits, size) {
    const [n] = this.fpname(o);
    if (size === 16) U('q load');
    if (this.P()) this.e(size === 8 ? `${n}=rt.bits2d(${bits[0]},${bits[1]});` : `${n}=rt.bits2f(${bits[0]});`);
    else this.e(size === 8 ? `${n}=rt.B_bits2d(${bits[0]});` : `${n}=rt.B_bits2f(${bits[0]});`);
  }

  fpreadBits(o, size) {
    const [n] = this.fpname(o);
    if (size === 16) U('q store');
    if (this.P()) {
      const a = this.t(), b = this.t();
      this.e(size === 8 ? `var ${a}=rt.d2bits(${n})|0,${b}=rt.H|0;` : `var ${a}=rt.f2bits(${n})|0,${b}=0;`);
      return [a, b];
    }
    const a = this.t();
    this.e(size === 8 ? `var ${a}=rt.B_d2bits(${n});` : `var ${a}=rt.B_f2bits(${n});`);
    return [a];
  }

  // ------------------------------------------------------ sp bookkeeping
  spEffect(i, sp, fp) {
    const m = i.mnemonic, ops = i.ops;
    if ((m === 'sub' || m === 'add') && ops.length === 3 && isImm(ops[2])) {
      const d = rinfo(ops[0]), s = rinfo(ops[1]);
      let imm = Number(immOf(ops[2]));
      if (m === 'sub') imm = -imm;
      if (d[0] === 'sp' && s[0] === 'sp') return [sp + imm, fp];
      if (d[0] === 'sp' && s[0] === 'x' && s[1] === 29) return [fp + imm, fp];
      if (d[0] === 'x' && d[1] === 29 && s[0] === 'sp') return [sp, sp + imm];
    }
    if (m === 'mov' && ops.length === 2 && isReg(ops[0]) && isReg(ops[1])) {
      const d = rinfo(ops[0]), s = rinfo(ops[1]);
      if (d[0] === 'x' && d[1] === 29 && s[0] === 'sp') return [sp, sp];
      if (d[0] === 'sp' && s[0] === 'x' && s[1] === 29) return [fp, fp];
    }
    return null;
  }
}

/** flag liveness (backward) and x0..x10 "rt.R copy is current" (forward, must) */
function optimizeInfo(L, cfg, dead, cut) {
  const ins = L.fn.ins, { lead, bend, succ } = cfg, nb = lead.length;
  const live = [];
  for (let b = 0; b < nb; b++) if (!dead.has(b)) live.push(b);
  const edges = new Map(live.map((b) => [b, succ[b].filter((s) => !cut.has(b + ',' + s) && !dead.has(s))]));
  const outOfFn = (i) => !L.fn.idx.has(branchTarget(i));
  const reads = (i) => i.mnemonic.startsWith('b.') || FLAG_READERS.has(i.mnemonic);
  const writes = (i) => FLAG_WRITERS.has(i.mnemonic) || (i.mnemonic === 'b' && outOfFn(i));
  const flIn = new Map(live.map((b) => [b, false]));
  const flAfter = new Array(ins.length).fill(true);
  let changed = true;
  while (changed) {
    changed = false;
    for (let x = live.length - 1; x >= 0; x--) {
      const b = live[x];
      let f = edges.get(b).some((s) => flIn.get(s));
      if (['ret', 'br', 'udf', 'brk'].includes(ins[bend[b]].mnemonic)) f = false;
      for (let k = bend[b]; k >= lead[b]; k--) {
        const i = ins[k];
        flAfter[k] = f;
        if (writes(i) && !reads(i)) f = false;
        if (reads(i)) f = true;
      }
      if (f !== flIn.get(b)) { flIn.set(b, f); changed = true; }
    }
  }
  const ALL = () => new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  const preds = new Map(live.map((b) => [b, []]));
  for (const b of live) for (const s of edges.get(b)) preds.get(s).push(b);
  const wr = ins.map((i) => new Set(i.sem.writes.filter((r) => r[0] === 'x').map((r) => +r.slice(1)).filter((r) => r <= 10)));
  const outs = new Map(live.map((b) => [b, ALL()])), sin = new Map(live.map((b) => [b, ALL()]));
  const eq = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
  changed = true;
  while (changed) {
    changed = false;
    for (const b of live) {
      const ps = preds.get(b);
      let cur;
      if (!ps.length || b === 0) cur = ALL();
      else { cur = new Set(outs.get(ps[0])); for (const p of ps.slice(1)) { const o = outs.get(p); for (const r of [...cur]) if (!o.has(r)) cur.delete(r); } }
      sin.set(b, new Set(cur));
      for (let k = lead[b]; k <= bend[b]; k++) {
        const i = ins[k];
        if (i.mnemonic === 'bl' || i.mnemonic === 'blr' || (i.mnemonic === 'b' && outOfFn(i))) cur = ALL();
        else for (const r of wr[k]) cur.delete(r);
      }
      if (!eq(cur, outs.get(b))) { outs.set(b, cur); changed = true; }
    }
  }
  return [flAfter, sin];
}

function emitCall(L, kind, tgt, regOp) {
  const P = L.P();
  const out = [];
  for (let r = 0; r <= 10; r++) if (!L.synced || !L.synced.has(r)) out.push(r);
  out.forEach((r) => L.regs.add(r));
  L.regs.add(0);
  L.e(out.map((r) => (P ? `rt.R[${2 * r}]=x${r}l;rt.R[${2 * r + 1}]=x${r}h;` : `rt.RB[${r}]=x${r};`)).join(''));
  if (tgt !== null) L.e(`rt.call(${tgt},${L.sp});`);
  else {
    const v = L.reg(regOp);
    L.e(P ? `rt.callr(${v[0]},${v[1]},${L.sp});` : `rt.B_callr(${v[0]},${L.sp});`);
  }
  const fl = L.flLive && kind !== 'b' ? 'fN=rt.fN;fZ=rt.fZ;fC=rt.fC;fV=rt.fV;' : '';
  L.e((P ? 'x0l=rt.R[0]|0;x0h=rt.R[1]|0;' : 'x0=rt.RB[0];') + fl);
  if (L.synced) L.synced = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  if (kind === 'b') L.e('RET()');
}

function liftInsn(L, i, k, b, cfg, cut) {
  let m = i.mnemonic;
  const ops = i.ops, P = L.P();
  const brTo = (addr) => {
    if (!L.fn.idx.has(addr)) U('branch out of function');
    return cfg.blockOf[L.fn.idx.get(addr)];
  };
  const r = L.spEffect(i, L.sp, L.fp);
  if (r) { [L.sp, L.fp] = r; return 0; }
  if (['nop', 'bti', 'hint', 'prfm', 'prfum', 'dmb', 'dsb', 'isb', 'paciasp', 'autiasp', 'yield'].includes(m)) return 0;
  if (m === '.unknown') U('undecoded');
  if (m === 'ret') { L.regs.add(0); L.regs.add(1); L.e('RET()'); return 0; }
  if (m === 'udf' || m === 'brk' || m === 'hlt') { L.e(`throw rt.trap(${i.addr});`); return 0; }
  if (m === 'b') {
    if (L.fn.idx.has(ops[0].v)) { L.e(`pc=${brTo(ops[0].v)};continue;`); return 0; }
    m = 'br';   // tail jump out of the function: a call, then return
  }
  if (m === 'bl' || m === 'blr' || m === 'br') {
    const direct = m === 'bl' || i.mnemonic === 'b';
    emitCall(L, m === 'bl' ? 'bl' : 'b', direct ? ops[0].v : null, direct ? null : ops[0]);
    return m === 'bl' && L.isStub(ops[0].v) ? 1 : 0;
  }
  if (m.startsWith('b.') || CBRS.has(m)) {
    const tgt = branchTarget(i), ft = b + 1;
    const tail = !L.fn.idx.has(tgt);
    const tb = tail ? null : brTo(tgt);
    let c;
    if (m.startsWith('b.')) c = COND_JS[m.slice(2)];
    else if (m === 'cbz' || m === 'cbnz') {
      const w = L.width(ops[0]), v = L.reg(ops[0], w);
      const z = P ? `(${v[0]}|${v[1]})==0` : `${v[0]}==0n`;
      c = m === 'cbz' ? z : `!(${z})`;
    } else {
      const bit = Number(ops[1].v), v = L.reg(ops[0]);
      const t = P ? `((${bit < 32 ? v[0] : v[1]}>>>${bit % 32})&1)` : `((${v[0]}>>${bit}n)&1n)`;
      c = m === 'tbz' ? (P ? `${t}==0` : `${t}==0n`) : (P ? `${t}!=0` : `${t}!=0n`);
    }
    if (tail) { L.e(`if(${c}){`); emitCall(L, 'b', tgt, null); L.e('}'); return L.isStub(tgt) ? 1 : 0; }
    if (cut.has(b + ',' + tb) && !cut.has(b + ',' + ft)) L.e(`pc=${ft};continue;`);
    else if (cut.has(b + ',' + ft) && !cut.has(b + ',' + tb)) L.e(`pc=${tb};continue;`);
    else L.e(`if(${c}){pc=${tb};continue;}`);
    return 0;
  }
  if (m === 'cmp' || m === 'cmn' || m === 'tst') {
    const w = L.width(ops[0]), a = L.reg(ops[0], w), bv = L.operand(ops[1], w);
    if (m === 'tst') L.logic(a, bv, w, '&', true); else L.addsub(a, bv, w, m === 'cmp', true);
    return 0;
  }
  if (['ccmp', 'ccmn', 'fcmp', 'fcmpe'].includes(m) && !L.flLive) return 0;
  if (m === 'ccmp' || m === 'ccmn') {
    const w = L.width(ops[0]), a = L.reg(ops[0], w), bv = L.operand(ops[1], w), nzcv = Number(ops[2].v);
    L.e(`if(${COND_JS[i.cc]}){`);
    L.addsub(a, bv, w, m === 'ccmp', true);
    L.e(`}else{fN=${!!(nzcv & 8)};fZ=${!!(nzcv & 4)};fC=${!!(nzcv & 2)};fV=${!!(nzcv & 1)};}`);
    return 0;
  }
  if ((m === 'mov' || m === 'movz' || m === 'movn') && isImm(ops[1]) && isReg(ops[0]) && ['x', 'w', 'sp', 'zrx', 'zrw'].includes(rinfo(ops[0])[0])) {
    const w = L.width(ops[0]);
    let v = immOf(ops[1]);
    if (m === 'movn') v = ~v;
    L.setreg(ops[0], L.const(v, w), w);
    return 0;
  }
  if (m === 'movk') {
    const w = L.width(ops[0]), sh = BigInt(ops[1].shift || 0);
    let cur = L.tmpv(L.reg(ops[0], w), w);
    const mask = ~(0xffffn << sh) & (w === 64 ? M64 : M32);
    let rv = L.logic(cur, L.const(mask, w), w, '&', false);
    rv = L.logic(rv, L.const(ops[1].v << sh, w), w, '|', false);
    L.setreg(ops[0], rv, w);
    return 0;
  }
  if (m === 'mov' && isReg(ops[1])) {
    const w = L.width(ops[0]);
    if (!['x', 'w', 'sp', 'zrx', 'zrw'].includes(rinfo(ops[0])[0]) || !['x', 'w', 'sp', 'zrx', 'zrw'].includes(rinfo(ops[1])[0])) U('fp mov');
    L.setreg(ops[0], L.tmpv(L.reg(ops[1], w), w), w);
    return 0;
  }
  const ALU3 = { add: ['add', false], adds: ['add', true], sub: ['sub', false], subs: ['sub', true], and: ['&', false], ands: ['&', true], orr: ['|', false], eor: ['^', false], bic: ['&~', false], bics: ['&~', true], orn: ['|~', false], eon: ['^~', false] };
  if (ALU3[m] && ops.length === 3 && isReg(ops[1]) && !ops[0].arr) {
    const w = L.width(ops[0]);
    const [rk1, ri1] = rinfo(ops[1]);
    let a;
    if (rk1 === 'sp' || (rk1 === 'x' && ri1 === 29 && L.fp !== null)) {
      if (!L.stackMem) U('sp-relative address escapes');
      a = L.spaddr(rk1 === 'sp' ? L.sp : L.fp);
    } else a = L.reg(ops[1], w);
    const bv = L.operand(ops[2], w);
    const [op, fl] = ALU3[m];
    const v = op === 'add' || op === 'sub' ? L.addsub(a, bv, w, op === 'sub', fl) : L.logic(a, bv, w, op[0], fl, op.length === 2);
    L.setreg(ops[0], v, w);
    return 0;
  }
  if (m === 'neg' || m === 'negs' || m === 'mvn') {
    const w = L.width(ops[0]), bv = L.operand(ops[1], w);
    const v = m === 'mvn' ? L.logic(L.const(0, w), bv, w, '|', false, true) : L.addsub(L.const(0, w), bv, w, true, m === 'negs');
    L.setreg(ops[0], v, w);
    return 0;
  }
  if (['lsl', 'lsr', 'asr', 'ror'].includes(m)) {
    const w = L.width(ops[0]), a = L.reg(ops[1], w);
    const v = isImm(ops[2]) ? L.shiftImm(L.tmpv(a, w), m, ops[2].v, w) : L.helper(`${m}v${w}`, [a, L.reg(ops[2], w)], w);
    L.setreg(ops[0], v, w);
    return 0;
  }
  if (['csel', 'csinc', 'csinv', 'csneg', 'cset', 'csetm', 'cinc', 'cinv', 'cneg'].includes(m)) {
    const w = L.width(ops[0]), c = COND_JS[i.cc];
    const asg = (d, s) => (P ? `${d[0]}=${s[0]};${d[1]}=${s[1]};` : `${d[0]}=${s[0]};`);
    if (m === 'cset' || m === 'csetm') {
      const one = L.const(m === 'cset' ? 1 : -1, w), tl = L.tmpv(L.const(0, w), w);
      L.e(`if(${c}){${asg(tl, one)}}`);
      L.setreg(ops[0], tl, w);
      return 0;
    }
    if (m === 'cinc' || m === 'cinv' || m === 'cneg') {
      const a = L.tmpv(L.reg(ops[1], w), w), res = L.tmpv(a, w);
      L.e(`if(${c}){`);
      const alt = m === 'cinc' ? L.addsub(a, L.const(1, w), w, false, false) : m === 'cinv' ? L.logic(L.const(0, w), a, w, '|', false, true) : L.addsub(L.const(0, w), a, w, true, false);
      L.e(asg(res, alt) + '}');
      L.setreg(ops[0], res, w);
      return 0;
    }
    const a = L.tmpv(L.reg(ops[1], w), w), bb = L.tmpv(L.reg(ops[2], w), w), res = L.tmpv(a, w);
    L.e(`if(!${c}){`);
    const alt = m === 'csel' ? bb : m === 'csinc' ? L.addsub(bb, L.const(1, w), w, false, false) : m === 'csinv' ? L.logic(L.const(0, w), bb, w, '|', false, true) : L.addsub(L.const(0, w), bb, w, true, false);
    L.e(asg(res, alt) + '}');
    L.setreg(ops[0], res, w);
    return 0;
  }
  if (['mul', 'madd', 'msub', 'mneg', 'smull', 'umull', 'smulh', 'umulh', 'sdiv', 'udiv', 'smaddl', 'umaddl', 'ubfx', 'sbfx', 'ubfiz', 'sbfiz', 'bfi', 'bfxil', 'extr', 'clz', 'rbit', 'rev', 'sxtw', 'sxtb', 'sxth', 'uxtb', 'uxth', 'cls', 'rev16', 'rev32'].includes(m) && isReg(ops[0]) && !ops[0].arr) {
    const w = L.width(ops[0]);
    if (m === 'mul' && w === 32) {
      const a = L.reg(ops[1], 32), bb = L.reg(ops[2], 32);
      L.setreg(ops[0], P ? [`Math.imul(${a[0]},${bb[0]})`, '0'] : [`(${a[0]}*${bb[0]})`], 32);
      return 0;
    }
    const args = [];
    for (const o of ops.slice(1)) {
      if (isReg(o)) args.push(L.reg(o, ['w', 'zrw'].includes(rinfo(o)[0]) ? 32 : 64));
      else if (isImm(o)) args.push(String(o.v));
    }
    if (m === 'bfi' || m === 'bfxil') args.unshift(L.reg(ops[0], w));
    L.setreg(ops[0], L.helper(`${m}${w}`, args, w), w);
    return 0;
  }
  if (m === 'adrp' || m === 'adr') { L.setreg(ops[0], L.const(BigInt(ops[1].v) + BigInt(L.img.code), 64), 64); return 0; }

  // memory
  if (LOADS[m] !== undefined || STORES[m] !== undefined || PAIRS.has(m)) {
    const memi = ops.findIndex((o) => o.t === 'mem');
    const kind0 = isReg(ops[0]) ? rinfo(ops[0])[0] : '';
    const fp0 = ['b', 'h', 's', 'd', 'q'].includes(kind0);
    if (memi < 0) {
      // pc-relative literal load: constant data in the image
      if (ops.length !== 2 || ops[1].t !== 'label') U('load form');
      let esz = ['w', 's'].includes(kind0) ? 4 : 8;
      if (fp0) esz = { d: 8, s: 4, q: 16 }[kind0];
      const where = ['mem', L.tmpv(L.const(BigInt(ops[1].v) + BigInt(L.img.code), 64), 64)];
      L.load(ops[0], esz, m === 'ldrsw', where, fp0);
      return 0;
    }
    const mem = ops[memi];
    const post = !!i.post;
    const [kb, ib] = rinfo(mem.base);
    const disp0 = post ? 0 : mem.disp;
    let where;
    if (kb === 'sp' || (kb === 'x' && ib === 29 && L.fp !== null)) {
      where = ['slot', (kb === 'sp' ? L.sp : L.fp) + disp0];
      if (mem.index) where = L.memAddr(mem, disp0);
    } else {
      where = post ? ['mem', L.reg(mem.base)] : L.memAddr(mem, disp0);
      if (where[0] === 'mem') where = ['mem', L.tmpv(where[1], 64)];
    }
    const pair = PAIRS.has(m);
    const regs = ops.slice(0, memi).filter(isReg);
    const fpk = rinfo(regs[0])[0];
    const fp = ['d', 's', 'q', 'b', 'h'].includes(fpk);
    if (['b', 'h'].includes(fpk)) U('fp byte/half access');
    let esz;
    if (fp) esz = { d: 8, s: 4, q: 16 }[fpk];
    else if (pair) esz = (['w', 'zrw'].includes(fpk) && m !== 'ldpsw') || m === 'ldpsw' ? 4 : 8;
    else {
      esz = LOADS[m] || STORES[m];
      if (esz === 8 && ['w', 'zrw'].includes(fpk) && ['ldr', 'ldur', 'str', 'stur', 'ldar', 'stlr', 'ldxr', 'ldaxr', 'ldapr'].includes(m)) esz = 4;
    }
    const signed = ['ldrsw', 'ldursw', 'ldrsb', 'ldursb', 'ldrsh', 'ldursh', 'ldpsw'].includes(m);
    if (['zrx', 'zrw'].includes(fpk) && (LOADS[m] !== undefined)) { L.e('rt.poll();'); return 0; }   // LoopPoll / fault probe
    regs.forEach((rop, n) => {
      let w2 = where;
      if (n) w2 = where[0] === 'slot' ? ['slot', where[1] + esz] : ['mem', L.addsub(where[1], L.const(esz, 64), 64, false, false)];
      if (m.startsWith('ld')) L.load(rop, esz, signed, w2, fp); else L.store(rop, esz, w2, fp);
    });
    if (i.writeback) {
      const inc = post ? Number(ops[memi + 1].v) : mem.disp;
      if (kb !== 'sp') L.setreg(mem.base, L.addsub(L.reg(mem.base), L.const(inc, 64), 64, false, false), 64);
      else L.sp += inc;
    }
    return 0;
  }

  // scalar floating point
  if (m === 'fmov' && ops.length === 2) {
    const dk = rinfo(ops[0])[0], sk = isReg(ops[1]) ? rinfo(ops[1])[0] : 'imm';
    if (['d', 's'].includes(dk) && ['x', 'w', 'zrx', 'zrw'].includes(sk)) L.fpwrite(ops[0], L.reg(ops[1], sk[0] === 'x' || sk === 'zrx' ? 64 : 32), dk === 'd' ? 8 : 4);
    else if (['x', 'w'].includes(dk) && ['d', 's'].includes(sk)) L.setreg(ops[0], L.fpreadBits(ops[1], sk === 'd' ? 8 : 4), dk === 'x' ? 64 : 32);
    else if (['d', 's'].includes(dk) && ['d', 's'].includes(sk)) L.e(`${L.fpname(ops[0])[0]}=${L.fpname(ops[1])[0]};`);
    else if (['d', 's'].includes(dk) && sk === 'imm') L.e(`${L.fpname(ops[0])[0]}=${ops[1].t === 'fp' ? ops[1].v : Number(ops[1].v)};`);
    else U('fmov form');
    return 0;
  }
  const FP2 = { fadd: '+', fsub: '-', fmul: '*', fdiv: '/' };
  if (FP2[m] && ops.length === 3 && !ops[0].arr) {
    const [a, k1] = L.fpname(ops[0]), [x] = L.fpname(ops[1]), [y] = L.fpname(ops[2]);
    L.e(`${a}=${k1 === 's' ? 'Math.fround' : '+'}(${x}${FP2[m]}${y});`);
    return 0;
  }
  const F1 = { fneg: '-', fabs: 'Math.abs', fsqrt: 'Math.sqrt', frintm: 'Math.floor', frintp: 'Math.ceil', frintz: 'Math.trunc', frinta: 'rt.roundAway', frintn: 'rt.roundEven', frintx: 'rt.roundEven', frinti: 'rt.roundEven', fcvt: '+' };
  if (F1[m]) { L.e(`${L.fpname(ops[0])[0]}=${F1[m]}(${L.fpname(ops[1])[0]});`); return 0; }
  if (m === 'fcmp' || m === 'fcmpe') {
    const [x] = L.fpname(ops[0]);
    const y = isReg(ops[1]) ? L.fpname(ops[1])[0] : '0';
    L.e(`if(${x}!=${x}||${y}!=${y}){fN=false;fZ=false;fC=true;fV=true;}else{fN=${x}<${y};fZ=${x}==${y};fC=${x}>=${y};fV=false;}`);
    return 0;
  }
  if (m === 'scvtf' || m === 'ucvtf') {
    const [a] = L.fpname(ops[0]), sk = rinfo(ops[1])[0], v = L.reg(ops[1], sk === 'w' ? 32 : 64);
    if (P) L.e(sk === 'w' ? `${a}=+(${v[0]}${m === 'scvtf' ? '|0' : '>>>0'});` : `${a}=rt.${m}64(${v[0]},${v[1]});`);
    else L.e(`${a}=Number(${m === 'scvtf' ? `BigInt.asIntN(${sk === 'x' ? 64 : 32},${v[0]})` : v[0]});`);
    return 0;
  }
  if (['fcvtzs', 'fcvtzu', 'fcvtns', 'fcvtms', 'fcvtps', 'fcvtas', 'fjcvtzs'].includes(m)) {
    const w = L.width(ops[0]), [x] = L.fpname(ops[1]);
    L.setreg(ops[0], L.helper(`${m}${w}`, [x], w), w);
    return 0;
  }
  if (m === 'fcsel') { L.e(`${L.fpname(ops[0])[0]}=${COND_JS[i.cc]}?${L.fpname(ops[1])[0]}:${L.fpname(ops[2])[0]};`); return 0; }
  if (['fmadd', 'fmsub', 'fnmadd', 'fnmsub'].includes(m)) {
    const [a] = L.fpname(ops[0]), [x, y, z] = ops.slice(1, 4).map((o) => L.fpname(o)[0]);
    const e = { fmadd: `${z}+${x}*${y}`, fmsub: `${z}-${x}*${y}`, fnmadd: `-${z}-${x}*${y}`, fnmsub: `${x}*${y}-${z}` }[m];
    L.e(`${a}=+(${e});`);
    return 0;
  }
  if (['fmax', 'fmin', 'fmaxnm', 'fminnm'].includes(m)) {
    const [a] = L.fpname(ops[0]), [x, y] = ops.slice(1, 3).map((o) => L.fpname(o)[0]);
    L.e(`${a}=Math.${m.slice(1, 4)}(${x},${y});`);
    return 0;
  }
  U('no rule');
}

function emit(L, alwaysSlow = true, cold = null) {
  const fn = L.fn, ins = fn.ins;
  const { cls, meta } = classify(fn, L.startsSet, L.isStub);
  const cfg = fn.cfg, { lead, bend, succ } = cfg, nb = lead.length;
  let dead = cfg.dead, cut = cfg.cut;
  if (!alwaysSlow) { dead = new Set(); cut = new Set(); }
  L.cls = cls;

  // block-entry sp/fp state
  const state = new Map([[0, [0, null]]]);
  const order = [0];
  for (let x = 0; x < order.length; x++) {
    const b = order[x];
    let [sp, fp] = state.get(b);
    for (let k = lead[b]; k <= bend[b]; k++) {
      const i = ins[k], r = L.spEffect(i, sp, fp);
      if (r) [sp, fp] = r;
      else if (i.writeback) {
        const mo = i.ops.find((o) => o.t === 'mem');
        if (mo && rinfo(mo.base)[0] === 'sp') sp += i.post ? Number(i.ops[i.ops.length - 1].v) : mo.disp;
      }
    }
    for (const s of succ[b]) {
      if (cut.has(b + ',' + s)) continue;
      if (!state.has(s)) { state.set(s, [sp, fp]); order.push(s); } else {
        const o = state.get(s);
        if (o[0] !== sp || o[1] !== fp) L.stats.sp_conflict = 1;
      }
    }
  }
  const cnt = new Map();
  for (const v of state.values()) { const key = JSON.stringify(v); cnt.set(key, (cnt.get(key) || 0) + 1); }
  let common = [0, null], best = -1;
  for (const [key, c] of cnt) if (c > best) { best = c; common = JSON.parse(key); }
  for (let b = 0; b < nb; b++) if (!state.has(b)) state.set(b, common);   // resume points / handlers run in the body frame
  L.state = state; L.blockOf = cfg.blockOf;
  let flAfter, syncedIn;
  if (L.opt) [flAfter, syncedIn] = optimizeInfo(L, cfg, dead, cut);
  let stubCalls = 0;
  const body = [];
  L.perIns = new Array(ins.length).fill(null);
  L.stats.cold_insns = 0;
  for (let b = 0; b < nb; b++) {
    if (dead.has(b)) continue;
    if (cold && b !== 0 && cold(ins[lead[b]].addr)) {
      // never ran in the trace: defer. rt.cold spills the live locals and
      // re-enters a full lift of this function at block b (compiled on demand)
      L.stats.cold_insns += bend[b] - lead[b] + 1;
      body.push(`case ${b}:return rt.cold(${b});`);
      continue;
    }
    L.out = [];
    [L.sp, L.fp] = state.get(b);
    if (L.opt) L.synced = new Set(syncedIn.get(b));
    for (let k = lead[b]; k <= bend[b]; k++) {
      const i = ins[k];
      L.ins = i;
      if (L.opt) L.flLive = flAfter[k];
      const mark = L.out.length;
      try {
        stubCalls += liftInsn(L, i, k, b, cfg, cut);
      } catch (e) {
        if (!(e instanceof Unsupported)) throw e;
        L.unimpl.push([i.mnemonic, e.message]);
        L.out.length = mark;
        L.e(`rt.unimpl(${i.addr});`);
      }
      L.perIns[k] = L.out.slice(mark).join('');
    }
    const last = ins[bend[b]].mnemonic;
    if (!['b', 'br', 'ret', 'udf', 'brk'].includes(last) && (b + 1 >= nb || dead.has(b + 1))) L.e('throw rt.fellOff();');
    body.push(`case ${b}:` + L.out.join(''));
  }
  const rl = [...L.regs].sort((a, b) => a - b);
  const slots = [...L.slots].sort((a, b) => a - b);
  const decl = [];
  if (L.P()) {
    if (rl.length) decl.push('var ' + rl.map((r) => `x${r}l=rt.R[${2 * r}]|0,x${r}h=rt.R[${2 * r + 1}]|0`).join(',') + ';');
    if (slots.length) decl.push('var ' + slots.map((s) => `${L.sname(s)}l=0,${L.sname(s)}h=0`).join(',') + ';');
  } else {
    if (rl.length) decl.push('var ' + rl.map((r) => `x${r}=rt.RB[${r}]`).join(',') + ';');
    if (slots.length) decl.push('var ' + slots.map((s) => `${L.sname(s)}=0n`).join(',') + ';');
  }
  if (L.fregs.size) decl.push('var ' + [...L.fregs].sort((a, b) => a - b).map((r) => `d${r}=rt.D[${r}]`).join(',') + ';');
  decl.push('var fN=false,fZ=false,fC=false,fV=false;');
  let src = `function f_${fn.start.toString(16)}(rt){` + decl.join('') + 'var pc=rt.pc0;rt.pc0=0;for(;;){switch(pc){' + body.join('') + 'default:throw rt.badPc(pc);}}}';
  const RET = L.P() ? 'rt.R[0]=x0l;rt.R[1]=x0h;rt.R[2]=x1l;rt.R[3]=x1h;return 0;' : 'rt.RB[0]=x0;rt.RB[1]=x1;return 0;';
  src = src.split('RET()').join(RET);
  Object.assign(L.stats, meta, { stub_calls: stubCalls, unimpl: L.unimpl.length, insns: ins.length });
  L.stats.dead_insns = [...dead].reduce((s, b) => s + bend[b] - lead[b] + 1, 0);
  return [src, L];
}

const STACKY = new Set(['sp-relative address escapes', 'indexed stack', 'unaligned slot', 'sub-word slot']);

/** lift one function [start, end) -> [source, lifter (stats, unimpl, state, blockOf, perIns, cls)] */
export function liftFunction(img, start, end, startsSet, isStub, mode = 'pair', { alwaysSlow = true, opt = false, cold = null } = {}) {
  const fn = new Fn(img, start, end);
  const L0 = new Lifter(img, fn, startsSet, isStub, mode);
  L0.opt = opt;
  let [src, L] = emit(L0, alwaysSlow, cold);
  if (L.unimpl.some((u) => STACKY.has(u[1]))) {
    // a stack address escapes (args array, out-param): keep the frame in rt memory
    const L2 = new Lifter(img, fn, startsSet, isStub, mode);
    L2.stackMem = true; L2.opt = opt;
    [src, L] = emit(L2, alwaysSlow, cold);
    L.stats.stack_mode = 'memory';
  }
  return [src, L];
}

/** pseudo-ops with the JS each one lifted to (for listings / lift preview) */
export function liftPreview(img, L) {
  const ops = pseudoOps(L.fn, L.cls, img);
  return ops.map((p) => ({ ...p, js: L.perIns.slice(p.k0, p.k1 + 1).filter((x) => x !== null).join('') }));
}
