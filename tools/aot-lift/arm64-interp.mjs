// arm64 (A64) interpreter over the structured form of arm64-decode.mjs.
//
// Used as the oracle of the differential test (difftest.mjs): correctness
// first, so x registers are BigInt, the 32 SIMD/FP registers are 128-bit
// BigInts, memory is sparse 4 KiB pages. No text is parsed: every rule reads
// the decoder's ops / cc / sem fields. An instruction without a rule throws
// Unsupported (the caller counts it; nothing is skipped).
//
//   const cpu = new Cpu(mem, hooks)
//   hooks.code(pc)              -> undefined (execute) | 'stop' | 'redirect' (pc was changed)
//   hooks.read(addr, size)      before a mapped data read
//   hooks.write(addr, size, v)  before a data write (also unmapped ones, like Unicorn)
//   unmapped access / fetch     -> throws Fault {addr, access}
import { decode } from './arm64-decode.mjs';

export const M64 = (1n << 64n) - 1n;
const M32 = 0xffffffffn;
const M128 = (1n << 128n) - 1n;
const PAGE = 4096;

export class Fault extends Error {
  constructor(addr, access) { super(`unmapped ${access} at 0x${BigInt(addr).toString(16)}`); this.addr = BigInt(addr); this.access = access; }
}
export class Unsupported extends Error {
  constructor(ins, why) { super(`unsupported ${ins.mnemonic} (0x${ins.word.toString(16).padStart(8, '0')}) at 0x${ins.addr.toString(16)}${why ? ': ' + why : ''}`); this.mnemonic = ins.mnemonic; }
}

// ------------------------------------------------------------------ memory
export class Memory {
  constructor() { this.pages = new Map(); this.regions = []; }
  static key(addr) { return Number(BigInt(addr) >> 12n); }
  map(lo, hi) {   // [lo, hi) rounded to pages, zero-filled; existing pages kept
    lo = BigInt(lo) & ~4095n; hi = (BigInt(hi) + 4095n) & ~4095n;
    for (let a = lo; a < hi; a += 4096n) { const k = Memory.key(a); if (!this.pages.has(k)) this.pages.set(k, new Uint8Array(PAGE)); }
  }
  /** lazily materialized range: fill(pageAddr: bigint, bytes) runs on the first touch of each page */
  region(lo, hi, fill) {
    this.regions.push({ lo: Memory.key(BigInt(lo)), hi: Memory.key(BigInt(hi) + 4095n), fill });
  }
  regionOf(k) { for (const r of this.regions) if (k >= r.lo && k < r.hi) return r; return null; }
  mapped(addr) {
    if (addr < 0n || addr > M64) return false;
    const k = Memory.key(addr);
    return this.pages.has(k) || this.regionOf(k) !== null;
  }
  page(addr) {
    const k = Memory.key(addr);
    let p = this.pages.get(k);
    if (p) return p;
    const r = this.regionOf(k);
    if (!r) return undefined;
    p = new Uint8Array(PAGE);
    if (r.fill) r.fill(BigInt(k) << 12n, p);
    this.pages.set(k, p);
    return p;
  }
  writeBytes(addr, bytes) {
    addr = BigInt(addr);
    for (let i = 0; i < bytes.length;) {
      const a = addr + BigInt(i), p = this.page(a), o = Number(a & 4095n), n = Math.min(PAGE - o, bytes.length - i);
      if (!p) throw new Fault(a, 'write');
      p.set(bytes.subarray(i, i + n), o); i += n;
    }
  }
  readBytes(addr, n) {
    addr = BigInt(addr);
    const out = new Uint8Array(n);
    for (let i = 0; i < n;) {
      const a = addr + BigInt(i), p = this.page(a), o = Number(a & 4095n), k = Math.min(PAGE - o, n - i);
      if (!p) throw new Fault(a, 'read');
      out.set(p.subarray(o, o + k), i); i += k;
    }
    return out;
  }
  // little-endian unsigned load / store of 1..8 bytes (caller checked mapping)
  ld(addr, size) {
    const p = this.page(addr), o = Number(addr & 4095n);
    if (o + size <= PAGE) {
      let v = 0n;
      for (let i = size - 1; i >= 0; i--) v = (v << 8n) | BigInt(p[o + i]);
      return v;
    }
    const b = this.readBytes(addr, size);
    let v = 0n;
    for (let i = size - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    return v;
  }
  st(addr, size, v) {
    const b = new Uint8Array(size);
    for (let i = 0; i < size; i++) { b[i] = Number(v & 0xffn); v >>= 8n; }
    this.writeBytes(addr, b);
  }
}

// ------------------------------------------------------------- FP helpers
const fbuf = new DataView(new ArrayBuffer(8));
const f64bits = (d) => { fbuf.setFloat64(0, d, true); return fbuf.getBigUint64(0, true); };
const bitsf64 = (b) => { fbuf.setBigUint64(0, BigInt.asUintN(64, b), true); return fbuf.getFloat64(0, true); };
const f32bits = (f) => { fbuf.setFloat32(0, f, true); return BigInt(fbuf.getUint32(0, true)); };
const bitsf32 = (b) => { fbuf.setUint32(0, Number(b & M32), true); return fbuf.getFloat32(0, true); };

const FMT = {
  s: { bits: 32, mant: 23, exp: 8, bias: 127, qbit: 1n << 22n, defNaN: 0x7fc00000n, toF: bitsf32, toB: f32bits, prec: 24, emin: -126, emax: 127 },
  d: { bits: 64, mant: 52, exp: 11, bias: 1023, qbit: 1n << 51n, defNaN: 0x7ff8000000000000n, toF: bitsf64, toB: f64bits, prec: 53, emin: -1022, emax: 1023 },
};
FMT.h = { bits: 16, mant: 10, exp: 5, bias: 15, qbit: 1n << 9n, defNaN: 0x7e00n, prec: 11, emin: -14, emax: 15 };
FMT.h.toF = (b) => {
  const e = Number((b >> 10n) & 31n), m = Number(b & 1023n), s = (b >> 15n) & 1n ? -1 : 1;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (e ? (1024 + m) * 2 ** (e - 25) : m * 2 ** -24);
};
FMT.h.toB = (x) => {
  if (Number.isNaN(x)) return 0x7e00n;
  if (x === 0) return Object.is(x, -0) ? 0x8000n : 0n;
  if (!Number.isFinite(x)) return x < 0 ? 0xfc00n : 0x7c00n;
  const e = exact(FMT.d, f64bits(x));
  return roundTo(FMT.h, e.neg, e.m, e.e);
};
function isNaNb(F, b) { const e = (b >> BigInt(F.mant)) & ((1n << BigInt(F.exp)) - 1n); return e === (1n << BigInt(F.exp)) - 1n && (b & ((1n << BigInt(F.mant)) - 1n)) !== 0n; }
function isSNaNb(F, b) { return isNaNb(F, b) && !(b & F.qbit); }
// ARM FPProcessNaNs: first signalling NaN (quieted), else first quiet NaN, else null
function procNaNs(F, ...bs) {
  for (const b of bs) if (isSNaNb(F, b)) return b | F.qbit;
  for (const b of bs) if (isNaNb(F, b)) return b;
  return null;
}
const signBit = (F) => 1n << BigInt(F.bits - 1);

// exact value of a finite float as {neg, m (BigInt), e}: value = m * 2^e
function exact(F, b) {
  const neg = (b & signBit(F)) !== 0n;
  const E = Number((b >> BigInt(F.mant)) & ((1n << BigInt(F.exp)) - 1n));
  let m = b & ((1n << BigInt(F.mant)) - 1n), e;
  if (E === 0) e = F.emin - F.mant; else { m |= 1n << BigInt(F.mant); e = E - F.bias - F.mant; }
  return { neg, m, e };
}
// round neg * m * 2^e to format F, nearest-even (mode 'n'), or 'z'/'p'/'m'
function roundTo(F, neg, m, e, mode = 'n') {
  const sign = neg ? signBit(F) : 0n;
  if (m === 0n) return sign;
  const len = m.toString(2).length;
  // target exponent of the lsb: normal -> len-1+e is the exponent of the msb
  let msbExp = len - 1 + e;
  let lsbExp = Math.max(msbExp - (F.prec - 1), F.emin - F.mant);
  let q, rem = 0n, half = 0n, sh = lsbExp - e;
  if (sh > 0) { const S = BigInt(sh); q = m >> S; rem = m & ((1n << S) - 1n); half = 1n << (S - 1n); }
  else { q = m << BigInt(-sh); }
  let up = false;
  if (rem) {
    if (mode === 'n') up = rem > half || (rem === half && (q & 1n) === 1n);
    else if (mode === 'p') up = !neg; else if (mode === 'm') up = neg;
  }
  if (up) q += 1n;
  if (q >= (1n << BigInt(F.prec))) { q >>= 1n; lsbExp += 1; }
  // q has at most prec bits; build the encoding
  const maxE = F.emax;
  if (q >= (1n << BigInt(F.prec - 1))) {
    const E = lsbExp + F.mant + F.bias;            // biased exponent of the msb
    if (lsbExp + F.prec - 1 > maxE) {
      const inf = ((1n << BigInt(F.exp)) - 1n) << BigInt(F.mant);
      const toInf = mode === 'n' || (mode === 'p' && !neg) || (mode === 'm' && neg);
      return sign | (toInf ? inf : inf - 1n);
    }
    return sign | (BigInt(E) << BigInt(F.mant)) | (q & ((1n << BigInt(F.mant)) - 1n));
  }
  return sign | q;     // subnormal (lsbExp == emin - mant)
}
function fma(F, a, n, m) {      // a + n*m, single rounding, ARM NaN/inf rules
  const nan = procNaNs(F, a, n, m);
  const xa = F.toF(a), xn = F.toF(n), xm = F.toF(m);
  const infProd0 = (Math.abs(xn) === Infinity && xm === 0) || (xn === 0 && Math.abs(xm) === Infinity);
  if (isNaNb(F, a) && !isSNaNb(F, a) && infProd0) return F.defNaN;
  if (nan !== null) return nan;
  if (infProd0) return F.defNaN;
  const p = xn * xm;
  if (!Number.isFinite(xn) || !Number.isFinite(xm) || !Number.isFinite(xa)) {
    const pinf = !Number.isFinite(xn) || !Number.isFinite(xm);
    if (pinf && !Number.isFinite(xa) && Math.sign(p) !== Math.sign(xa)) return F.defNaN;
    return F.toB(pinf ? p : xa);
  }
  const en = exact(F, n), em = exact(F, m), ea = exact(F, a);
  const pn = en.neg !== em.neg, pm = en.m * em.m, pe = en.e + em.e;
  if (pm === 0n && ea.m === 0n) return (pn && ea.neg) ? signBit(F) : 0n;
  const e0 = Math.min(pe, ea.e);
  const sp = (pn ? -pm : pm) << BigInt(pe - e0), sa = (ea.neg ? -ea.m : ea.m) << BigInt(ea.e - e0);
  const s = sp + sa;
  if (s === 0n) return 0n;
  return roundTo(F, s < 0n, s < 0n ? -s : s, e0);
}

function popcount(v) { let c = 0; while (v) { c += Number(v & 1n); v >>= 1n; } return c; }

// ------------------------------------------------------------------ CPU
export class Cpu {
  constructor(mem, hooks = {}) {
    this.mem = mem;
    this.hooks = hooks;
    this.X = new Array(31).fill(0n);
    this.SP = 0n;
    this.pc = 0;
    this.N = this.Z = this.C = this.V = false;
    this.Vr = new Array(32).fill(0n);
    this.cache = new Map();
    this.icount = 0;
  }

  get nzcv() { return (this.N << 3) | (this.Z << 2) | (this.C << 1) | (this.V << 0); }
  set nzcv(v) { this.N = !!(v & 8); this.Z = !!(v & 4); this.C = !!(v & 2); this.V = !!(v & 1); }

  fetch(pc) {
    let ins = this.cache.get(pc);
    if (ins) return ins;
    const a = BigInt(pc);
    if (!this.mem.mapped(a) || !this.mem.mapped(a + 3n)) throw new Fault(a, 'fetch');
    ins = decode(Number(this.mem.ld(a, 4)), pc);
    this.cache.set(pc, ins);
    return ins;
  }

  /** run until a code hook says stop; Fault / Unsupported propagate */
  run() {
    const code = this.hooks.code;
    for (;;) {
      const r = code ? code(this.pc) : undefined;
      if (r === 'stop') return;
      if (r === 'redirect') continue;
      this.step(this.fetch(this.pc));
    }
  }

  // ---------------------------------------------------------- registers
  rget(o) {
    switch (o.k) {
      case 'x': return this.X[o.i];
      case 'w': return this.X[o.i] & M32;
      case 'sp': return this.SP;
      case 'wsp': return this.SP & M32;
      case 'xzr': case 'wzr': return 0n;
    }
    throw new Error('not a general register: ' + o.r);
  }
  rset(o, v) {
    switch (o.k) {
      case 'x': this.X[o.i] = v & M64; return;
      case 'w': this.X[o.i] = v & M32; return;
      case 'sp': this.SP = v & M64; return;
      case 'wsp': this.SP = v & M32; return;
      case 'xzr': case 'wzr': return;
    }
    throw new Error('not a general register: ' + o.r);
  }
  width(o) { return (o.k === 'w' || o.k === 'wsp' || o.k === 'wzr') ? 32 : 64; }

  // operand value incl. shift / extend, masked to width w
  val(o, w) {
    const mask = w === 32 ? M32 : M64;
    if (o.t === 'imm') return (o.v << BigInt(o.shift || 0)) & mask;
    let v = this.rget(o);
    if (o.shift) {
      const n = BigInt(o.amt), W = BigInt(w);
      if (o.shift === 'lsl') v = v << n;
      else if (o.shift === 'lsr') v = v >> n;
      else if (o.shift === 'asr') v = BigInt.asIntN(w, v) >> n;
      else v = n ? (v >> n) | (v << (W - n)) : v;
    } else if (o.ext) {
      v = this.ext(v, o.ext) << BigInt(o.amt || 0);
    }
    return v & mask;
  }
  ext(v, e) {
    switch (e) {
      case 'uxtb': return v & 0xffn; case 'uxth': return v & 0xffffn; case 'uxtw': return v & M32; case 'uxtx': case 'lsl': return v;
      case 'sxtb': return BigInt.asUintN(64, BigInt.asIntN(8, v)); case 'sxth': return BigInt.asUintN(64, BigInt.asIntN(16, v));
      case 'sxtw': return BigInt.asUintN(64, BigInt.asIntN(32, v)); case 'sxtx': return v;
    }
    throw new Error('ext ' + e);
  }

  cond(c) {
    switch (c) {
      case 'eq': return this.Z; case 'ne': return !this.Z;
      case 'hs': case 'cs': return this.C; case 'lo': case 'cc': return !this.C;
      case 'mi': return this.N; case 'pl': return !this.N;
      case 'vs': return this.V; case 'vc': return !this.V;
      case 'hi': return this.C && !this.Z; case 'ls': return !this.C || this.Z;
      case 'ge': return this.N === this.V; case 'lt': return this.N !== this.V;
      case 'gt': return !this.Z && this.N === this.V; case 'le': return this.Z || this.N !== this.V;
      case 'al': case 'nv': return true;
    }
    throw new Error('cond ' + c);
  }

  addc(a, b, cin, w, setf) {
    const mask = w === 32 ? M32 : M64;
    a &= mask; b &= mask;
    const sum = a + b + cin, res = sum & mask;
    if (setf) {
      this.N = (res >> BigInt(w - 1)) === 1n;
      this.Z = res === 0n;
      this.C = sum > mask;
      this.V = BigInt.asIntN(w, a) + BigInt.asIntN(w, b) + cin !== BigInt.asIntN(w, res);
    }
    return res;
  }
  logicFlags(res, w) { this.N = (res >> BigInt(w - 1)) === 1n; this.Z = res === 0n; this.C = false; this.V = false; }

  // ---------------------------------------------------------- memory
  addr(mem) {
    let a = this.rget(mem.base);
    if (mem.index) a += this.ext(this.rget(mem.index), mem.ext) << BigInt(mem.amt || 0);
    else a += BigInt(mem.disp);
    return a & M64;
  }
  load(a, size) {
    if (size === 16) { const lo = this.load(a, 8), hi = this.load((a + 8n) & M64, 8); return lo | (hi << 64n); }
    if (!this.mem.mapped(a) || !this.mem.mapped((a + BigInt(size - 1)) & M64)) throw new Fault(a, 'read');
    if (this.hooks.read) this.hooks.read(a, size);
    return this.mem.ld(a, size);
  }
  store(a, size, v) {
    if (size === 16) { this.store(a, 8, v & M64); this.store((a + 8n) & M64, 8, v >> 64n); return; }
    v &= (1n << BigInt(8 * size)) - 1n;
    if (this.hooks.write) this.hooks.write(a, size, v);
    if (!this.mem.mapped(a) || !this.mem.mapped((a + BigInt(size - 1)) & M64)) throw new Fault(a, 'write');
    this.mem.st(a, size, v);
  }

  // ---------------------------------------------------------- FP regs
  static fsize(k) { return { b: 1, h: 2, s: 4, d: 8, q: 16 }[k]; }
  vget(o) { const n = Cpu.fsize(o.k); return n === 16 ? this.Vr[o.i] : this.Vr[o.i] & ((1n << BigInt(8 * n)) - 1n); }
  vset(o, v) { const n = Cpu.fsize(o.k); this.Vr[o.i] = v & ((1n << BigInt(8 * n)) - 1n); }   // scalar writes zero the rest

  // ---------------------------------------------------------- execute
  step(ins) {
    this.icount++;
    const m = ins.mnemonic, o = ins.ops;
    let next = ins.addr + 4;
    const br = ins.sem.br;
    if (br) {
      switch (br.kind) {
        case 'jump': next = br.target; break;
        case 'call': this.X[30] = BigInt(ins.addr + 4); next = br.target; break;
        case 'cond': if (this.cond(br.cond)) next = br.target; break;
        case 'cbz': if (this.rget(o[0]) === 0n) next = br.target; break;
        case 'cbnz': if (this.rget(o[0]) !== 0n) next = br.target; break;
        case 'tbz': if (!((this.rget(o[0]) >> BigInt(br.bit)) & 1n)) next = br.target; break;
        case 'tbnz': if ((this.rget(o[0]) >> BigInt(br.bit)) & 1n) next = br.target; break;
        case 'ijump': next = this.rget(o[0]); break;
        case 'icall': { const t = this.rget(o[0]); this.X[30] = BigInt(ins.addr + 4); next = t; break; }
        case 'ret': next = o.length ? this.rget(o[0]) : this.X[30]; break;
        case 'trap': throw new Unsupported(ins, 'trap executed');
        default: throw new Unsupported(ins, 'branch kind ' + br.kind);
      }
      this.pc = typeof next === 'bigint' ? Number(next) : next;
      if (typeof next === 'bigint' && next > BigInt(Number.MAX_SAFE_INTEGER)) throw new Fault(next, 'fetch');
      return;
    }
    if (ins.sem.unknown) throw new Unsupported(ins, 'unknown encoding');
    if (ins.sem.mem) this.ldst(ins);
    else if (ins.simd) this.simd(ins);
    else if (o.length && 'bhsdq'.includes(o[0].k) || m.startsWith('f') || m === 'scvtf' || m === 'ucvtf') this.fp(ins);
    else this.alu(ins);
    this.pc = next;
  }

  ldst(ins) {
    const m = ins.mnemonic, o = ins.ops, sm = ins.sem.mem;
    if (sm.literal !== undefined) {
      const a = BigInt(sm.literal), d = o[0];
      if ('bhsdq'.includes(d.k)) { this.vset(d, this.load(a, sm.size)); return; }
      let v = this.load(a, sm.size);
      if (m === 'ldrsw') v = BigInt.asUintN(64, BigInt.asIntN(32, v));
      this.rset(d, v);
      return;
    }
    const mi = o.findIndex((x) => x.t === 'mem'), mem = o[mi];
    const base = this.rget(mem.base);
    let a = ins.post ? base : this.addr(mem);
    const isLd = sm.kind === 'load';
    const regs = o.slice(0, mi);
    const sz = sm.size;
    // writeback target computed up front (Unicorn/QEMU write the base after the accesses)
    const wb = ins.post ? (base + o[mi + 1].v) & M64 : ins.pre ? a : null;
    const vals = [];
    if (isLd) {
      for (let k = 0; k < regs.length; k++) vals.push(this.load((a + BigInt(k * sz)) & M64, sz));
      regs.forEach((r, k) => {
        let v = vals[k];
        if ('bhsdq'.includes(r.k)) { this.vset(r, v); return; }
        if (sm.signed) v = BigInt.asUintN(this.width(r), BigInt.asIntN(8 * sz, v));
        this.rset(r, v);
      });
    } else {
      const sv = regs.map((r) => ('bhsdq'.includes(r.k) ? this.vget(r) : this.rget(r)));
      sv.forEach((v, k) => this.store((a + BigInt(k * sz)) & M64, sz, v));
    }
    if (wb !== null) this.rset(mem.base, wb);
    void m;
  }

  alu(ins) {
    const m = ins.mnemonic, o = ins.ops;
    const w = o.length ? this.width(o[0]) : 64, W = BigInt(w), mask = w === 32 ? M32 : M64;
    const d = o[0];
    switch (m) {
      case 'nop': case 'dmb': case 'dsb': case 'isb': return;
      case 'adr': case 'adrp': this.rset(d, BigInt(o[1].v) & M64); return;
      case 'add': case 'adds': this.rset(d, this.addc(this.val(o[1], w), this.val(o[2], w), 0n, w, m === 'adds')); return;
      case 'sub': case 'subs': this.rset(d, this.addc(this.val(o[1], w), ~this.val(o[2], w) & mask, 1n, w, m === 'subs')); return;
      case 'cmp': this.addc(this.val(o[0], w), ~this.val(o[1], w) & mask, 1n, w, true); return;
      case 'cmn': this.addc(this.val(o[0], w), this.val(o[1], w), 0n, w, true); return;
      case 'neg': case 'negs': this.rset(d, this.addc(0n, ~this.val(o[1], w) & mask, 1n, w, m === 'negs')); return;
      case 'mov':
        if (o[1].t === 'imm') { this.rset(d, o[1].v & mask); return; }
        this.rset(d, this.rget(o[1])); return;
      case 'movz': this.rset(d, (o[1].v << BigInt(o[1].shift || 0)) & mask); return;
      case 'movn': this.rset(d, ~(o[1].v << BigInt(o[1].shift || 0)) & mask); return;
      case 'movk': { const s = BigInt(o[1].shift || 0); this.rset(d, (this.rget(d) & ~(0xffffn << s)) | (o[1].v << s)); return; }
      case 'and': case 'ands': case 'orr': case 'eor': case 'bic': case 'bics': case 'orn': case 'eon': {
        const a = this.val(o[1], w), b = this.val(o[2], w);
        let r;
        if (m === 'and' || m === 'ands') r = a & b; else if (m === 'orr') r = a | b; else if (m === 'eor') r = a ^ b;
        else if (m === 'bic' || m === 'bics') r = a & ~b & mask; else if (m === 'orn') r = a | (~b & mask); else r = a ^ (~b & mask);
        if (m === 'ands' || m === 'bics') this.logicFlags(r, w);
        this.rset(d, r); return;
      }
      case 'tst': this.logicFlags(this.val(o[0], w) & this.val(o[1], w), w); return;
      case 'mvn': this.rset(d, ~this.val(o[1], w) & mask); return;
      case 'lsl': case 'lsr': case 'asr': case 'ror': {
        const v = this.rget(o[1]);
        const n = o[2].t === 'imm' ? o[2].v : this.rget(o[2]) % W;
        let r;
        if (m === 'lsl') r = v << n; else if (m === 'lsr') r = v >> n;
        else if (m === 'asr') r = BigInt.asIntN(w, v) >> n; else r = n ? (v >> n) | (v << (W - n)) : v;
        this.rset(d, r & mask); return;
      }
      case 'sxtb': this.rset(d, BigInt.asUintN(w, BigInt.asIntN(8, this.rget(o[1])))); return;
      case 'sxth': this.rset(d, BigInt.asUintN(w, BigInt.asIntN(16, this.rget(o[1])))); return;
      case 'sxtw': this.rset(d, BigInt.asUintN(64, BigInt.asIntN(32, this.rget(o[1])))); return;
      case 'uxtb': this.rset(d, this.rget(o[1]) & 0xffn); return;
      case 'uxth': this.rset(d, this.rget(o[1]) & 0xffffn); return;
      case 'ubfx': case 'sbfx': {
        const lsb = o[2].v, wd = Number(o[3].v), f = (this.rget(o[1]) >> lsb) & ((1n << BigInt(wd)) - 1n);
        this.rset(d, m === 'sbfx' ? BigInt.asUintN(w, BigInt.asIntN(wd, f)) : f); return;
      }
      case 'ubfiz': case 'sbfiz': {
        const lsb = o[2].v, wd = Number(o[3].v), f = this.rget(o[1]) & ((1n << BigInt(wd)) - 1n);
        const v = m === 'sbfiz' ? BigInt.asUintN(w, BigInt.asIntN(wd, f)) : f;
        this.rset(d, (v << lsb) & mask); return;
      }
      case 'bfi': case 'bfc': {
        const [lo, wo] = m === 'bfc' ? [o[1], o[2]] : [o[2], o[3]];
        const lsb = lo.v, fm = ((1n << wo.v) - 1n) << lsb;
        const src = m === 'bfc' ? 0n : this.rget(o[1]);
        this.rset(d, (this.rget(d) & ~fm & mask) | ((src << lsb) & fm)); return;
      }
      case 'bfxil': {
        const lsb = o[2].v, wd = o[3].v, fm = (1n << wd) - 1n;
        this.rset(d, (this.rget(d) & ~fm & mask) | ((this.rget(o[1]) >> lsb) & fm)); return;
      }
      case 'extr': {
        const lsb = o[3].v, hi = this.rget(o[1]), lo = this.rget(o[2]);
        this.rset(d, (((hi << W) | lo) >> lsb) & mask); return;
      }
      case 'csel': case 'csinc': case 'csinv': case 'csneg': {
        if (this.cond(ins.cc)) { this.rset(d, this.rget(o[1])); return; }
        const b = this.rget(o[2]);
        this.rset(d, m === 'csel' ? b : m === 'csinc' ? (b + 1n) & mask : m === 'csinv' ? ~b & mask : (0n - b) & mask); return;
      }
      case 'cset': this.rset(d, this.cond(ins.cc) ? 1n : 0n); return;
      case 'csetm': this.rset(d, this.cond(ins.cc) ? mask : 0n); return;
      case 'cinc': { const a = this.rget(o[1]); this.rset(d, this.cond(ins.cc) ? (a + 1n) & mask : a); return; }
      case 'cinv': { const a = this.rget(o[1]); this.rset(d, this.cond(ins.cc) ? ~a & mask : a); return; }
      case 'cneg': { const a = this.rget(o[1]); this.rset(d, this.cond(ins.cc) ? (0n - a) & mask : a); return; }
      case 'ccmp': case 'ccmn': {
        if (!this.cond(ins.cc)) { this.nzcv = Number(o[2].v); return; }
        const a = this.val(o[0], w), b = o[1].t === 'imm' ? o[1].v : this.rget(o[1]);
        if (m === 'ccmp') this.addc(a, ~b & mask, 1n, w, true); else this.addc(a, b, 0n, w, true);
        return;
      }
      case 'udiv': { const b = this.rget(o[2]); this.rset(d, b === 0n ? 0n : this.rget(o[1]) / b); return; }
      case 'sdiv': {
        const a = BigInt.asIntN(w, this.rget(o[1])), b = BigInt.asIntN(w, this.rget(o[2]));
        this.rset(d, b === 0n ? 0n : BigInt.asUintN(w, a / b)); return;
      }
      case 'mul': this.rset(d, (this.rget(o[1]) * this.rget(o[2])) & mask); return;
      case 'mneg': this.rset(d, (0n - this.rget(o[1]) * this.rget(o[2])) & mask); return;
      case 'madd': this.rset(d, (this.rget(o[3]) + this.rget(o[1]) * this.rget(o[2])) & mask); return;
      case 'msub': this.rset(d, (this.rget(o[3]) - this.rget(o[1]) * this.rget(o[2])) & mask); return;
      case 'smull': case 'smnegl': case 'smaddl': case 'smsubl': case 'umull': case 'umnegl': case 'umaddl': case 'umsubl': {
        const s = m[0] === 's';
        const a = s ? BigInt.asIntN(32, this.rget(o[1])) : this.rget(o[1]), b = s ? BigInt.asIntN(32, this.rget(o[2])) : this.rget(o[2]);
        const p = a * b, sub = m.endsWith('negl') || m.endsWith('subl');
        const acc = m.endsWith('addl') || m.endsWith('subl') ? this.rget(o[3]) : 0n;
        this.rset(d, BigInt.asUintN(64, sub ? acc - p : acc + p)); return;
      }
      case 'smulh': this.rset(d, BigInt.asUintN(64, (BigInt.asIntN(64, this.rget(o[1])) * BigInt.asIntN(64, this.rget(o[2]))) >> 64n)); return;
      case 'umulh': this.rset(d, (this.rget(o[1]) * this.rget(o[2])) >> 64n); return;
      case 'clz': { const v = this.rget(o[1]); this.rset(d, BigInt(v === 0n ? w : w - v.toString(2).length)); return; }
      case 'cls': {
        const v = this.rget(o[1]), top = (v >> (W - 1n)) & 1n, x = (top ? ~v & mask : v) & ((1n << (W - 1n)) - 1n);
        this.rset(d, BigInt(x === 0n ? w - 1 : w - 1 - x.toString(2).length)); return;
      }
      case 'rbit': { let v = this.rget(o[1]), r = 0n; for (let i = 0; i < w; i++) { r = (r << 1n) | (v & 1n); v >>= 1n; } this.rset(d, r); return; }
      case 'rev': case 'rev16': case 'rev32': {
        const v = this.rget(o[1]), cw = m === 'rev16' ? 16 : m === 'rev32' ? 32 : w;
        let r = 0n;
        for (let c = 0; c < w; c += cw) {
          const chunk = (v >> BigInt(c)) & ((1n << BigInt(cw)) - 1n);
          let rc = 0n;
          for (let b = 0; b < cw; b += 8) rc |= ((chunk >> BigInt(b)) & 0xffn) << BigInt(cw - 8 - b);
          r |= rc << BigInt(c);
        }
        this.rset(d, r); return;
      }
    }
    throw new Unsupported(ins, 'no integer rule');
  }

  fp(ins) {
    const m = ins.mnemonic, o = ins.ops;
    const isV = (x) => x && x.t === 'reg' && 'bhsdq'.includes(x.k);
    // moves and conversions between register files
    if (m === 'fmov') {
      if (o[1].t === 'fp') { const F = FMT[o[0].k]; this.vset(o[0], F.toB(o[1].v)); return; }
      if (isV(o[0]) && isV(o[1])) { this.vset(o[0], this.vget(o[1])); return; }
      if (isV(o[0])) { this.vset(o[0], this.rget(o[1])); return; }
      this.rset(o[0], this.vget(o[1])); return;
    }
    if (m === 'scvtf' || m === 'ucvtf') {
      const F = FMT[o[0].k];
      if (!F) throw new Unsupported(ins, 'format ' + o[0].k);
      const w = this.width(o[1]);
      let v = this.rget(o[1]);
      if (m === 'scvtf') v = BigInt.asIntN(w, v);
      const neg = v < 0n;
      this.vset(o[0], roundTo(F, neg, neg ? -v : v, 0));
      return;
    }
    if (/^fcvt[znpma][su]$/.test(m)) {
      const F = FMT[o[1].k];
      if (!F) throw new Unsupported(ins, 'format ' + o[1].k);
      const x = F.toF(this.vget(o[1])), w = this.width(o[0]), signed = m[5] === 's', mode = m[4];
      let r;
      if (Number.isNaN(x)) r = 0n;
      else if (!Number.isFinite(x)) r = x > 0 ? (signed ? (1n << BigInt(w - 1)) - 1n : (1n << BigInt(w)) - 1n) : (signed ? -(1n << BigInt(w - 1)) : 0n);
      else {
        let y;
        if (mode === 'z') y = Math.trunc(x); else if (mode === 'p') y = Math.ceil(x); else if (mode === 'm') y = Math.floor(x);
        else if (mode === 'a') y = Math.sign(x) * Math.floor(Math.abs(x) + 0.5);
        else { y = Math.round(x); if (Math.abs(x % 1) === 0.5 && y % 2 !== 0) y -= 1; }
        r = BigInt(y);
        const lo = signed ? -(1n << BigInt(w - 1)) : 0n, hi = signed ? (1n << BigInt(w - 1)) - 1n : (1n << BigInt(w)) - 1n;
        if (r < lo) r = lo; if (r > hi) r = hi;
      }
      this.rset(o[0], BigInt.asUintN(w, r));
      return;
    }
    if (m === 'fcvt') {
      const Ft = FMT[o[0].k], Fs = FMT[o[1].k];
      if (!Ft || !Fs) throw new Unsupported(ins, 'half precision');
      const b = this.vget(o[1]);
      if (isNaNb(Fs, b)) {
        const sign = (b >> BigInt(Fs.bits - 1)) & 1n;
        const pay = b & ((1n << BigInt(Fs.mant)) - 1n) | Fs.qbit;
        const p = Ft.mant >= Fs.mant ? pay << BigInt(Ft.mant - Fs.mant) : pay >> BigInt(Fs.mant - Ft.mant);
        this.vset(o[0], (sign << BigInt(Ft.bits - 1)) | (((1n << BigInt(Ft.exp)) - 1n) << BigInt(Ft.mant)) | p | Ft.qbit);
        return;
      }
      const x = Fs.toF(b);
      if (!Number.isFinite(x) || x === 0) { this.vset(o[0], Ft.toB(x)); return; }
      const e = exact(Fs, b);
      this.vset(o[0], roundTo(Ft, e.neg, e.m, e.e));
      return;
    }
    const F = FMT[o[0].k];
    if (!F) throw new Unsupported(ins, 'format ' + o[0].k);
    const get = (x) => this.vget(x);
    if (m === 'fcmp' || m === 'fcmpe') {
      const a = F.toF(get(o[0])), b = o[1].t === 'fp' ? 0 : F.toF(get(o[1]));
      if (Number.isNaN(a) || Number.isNaN(b)) this.nzcv = 0b0011;
      else if (a === b) this.nzcv = 0b0110; else if (a < b) this.nzcv = 0b1000; else this.nzcv = 0b0010;
      return;
    }
    if (m === 'fcsel') { this.vset(o[0], this.cond(ins.cc) ? get(o[1]) : get(o[2])); return; }
    const sb = signBit(F);
    if (m === 'fabs') { this.vset(o[0], get(o[1]) & ~sb); return; }
    if (m === 'fneg') { this.vset(o[0], get(o[1]) ^ sb); return; }
    if (m === 'fmadd' || m === 'fmsub' || m === 'fnmadd' || m === 'fnmsub') {
      let n = get(o[1]), a = get(o[3]);
      const mm = get(o[2]);
      if (m === 'fmsub' || m === 'fnmadd') n ^= sb;
      if (m === 'fnmadd' || m === 'fnmsub') a ^= sb;
      this.vset(o[0], fma(F, a, n, mm));
      return;
    }
    if (m === 'fsqrt' || m.startsWith('frint')) {
      const b = get(o[1]);
      if (isNaNb(F, b)) { this.vset(o[0], procNaNs(F, b)); return; }
      const x = F.toF(b);
      let y;
      if (m === 'fsqrt') {
        if (x < 0) { this.vset(o[0], F.defNaN); return; }
        y = Math.sqrt(x);
        if (F.bits === 32) y = Math.fround(y);
      } else {
        const md = m[5];
        if (!Number.isFinite(x)) y = x;
        else if (md === 'p') y = Math.ceil(x); else if (md === 'm') y = Math.floor(x); else if (md === 'z') y = Math.trunc(x);
        else if (md === 'a') y = Math.sign(x) * Math.floor(Math.abs(x) + 0.5) || (x < 0 ? -0 : 0);
        else { y = Math.round(x); if (Math.abs(x % 1) === 0.5 && y % 2 !== 0) y -= 1; if (y === 0 && (x < 0 || Object.is(x, -0))) y = -0; }
        if (y === 0 && x < 0) y = -0;
      }
      this.vset(o[0], F.toB(y));
      return;
    }
    const OPS2 = { fadd: 1, fsub: 1, fmul: 1, fdiv: 1, fnmul: 1, fmax: 1, fmin: 1, fmaxnm: 1, fminnm: 1 };
    if (OPS2[m]) {
      const bn = get(o[1]), bm = get(o[2]);
      if (m === 'fmaxnm' || m === 'fminnm') {
        const qn = isNaNb(F, bn) && !isSNaNb(F, bn), qm = isNaNb(F, bm) && !isSNaNb(F, bm);
        if (qn && !isNaNb(F, bm)) { this.vset(o[0], bm); return; }
        if (qm && !isNaNb(F, bn)) { this.vset(o[0], bn); return; }
      }
      const nan = procNaNs(F, bn, bm);
      if (nan !== null) { this.vset(o[0], m === 'fnmul' ? nan ^ sb : nan); return; }
      const a = F.toF(bn), b = F.toF(bm);
      let y;
      switch (m) {
        case 'fadd': y = a + b; break; case 'fsub': y = a - b; break;
        case 'fmul': case 'fnmul': y = a * b; break; case 'fdiv': y = a / b; break;
        case 'fmax': case 'fmaxnm': y = (a === 0 && b === 0) ? (Object.is(a, -0) && Object.is(b, -0) ? -0 : 0) : Math.max(a, b); break;
        case 'fmin': case 'fminnm': y = (a === 0 && b === 0) ? (Object.is(a, -0) || Object.is(b, -0) ? -0 : 0) : Math.min(a, b); break;
      }
      if (Number.isNaN(y)) { this.vset(o[0], F.defNaN); return; }
      if (F.bits === 32) y = Math.fround(y);
      let r = F.toB(y);
      if (m === 'fnmul') r ^= sb;
      this.vset(o[0], r);
      return;
    }
    throw new Unsupported(ins, 'no fp rule');
  }

  simd(ins) {
    const m = ins.mnemonic, o = ins.ops, d = o[0];
    const regBytes = (x) => (x.arr ? (/^(16b|8h|4s|2d)$/.test(x.arr) ? 16 : 8) : Cpu.fsize(x.k));
    const setV = (x, v) => { const n = regBytes(x); this.Vr[x.i] = v & ((1n << BigInt(8 * n)) - 1n); };
    const elBits = (x) => ({ b: 8, h: 16, s: 32, d: 64 })[x.el || x.arr.replace(/^\d+/, '')];
    const lanes = (v, eb, n) => { const out = []; for (let i = 0; i < n; i++) out.push((v >> BigInt(i * eb)) & ((1n << BigInt(eb)) - 1n)); return out; };
    const join = (ls, eb) => ls.reduce((acc, x, i) => acc | (x << BigInt(i * eb)), 0n);
    switch (m) {
      case 'movi': {
        if (d.arr === '8b' || d.arr === '16b') { const n = regBytes(d); setV(d, join(new Array(n).fill(o[1].v & 0xffn), 8)); return; }
        if (d.arr === '2d') { setV(d, o[1].v | (o[1].v << 64n)); return; }
        setV(d, o[1].v); return;
      }
      case 'dup': {
        const eb = elBits(d), n = regBytes(d) * 8 / eb;
        const e = o[1].k === 'v' ? (this.Vr[o[1].i] >> BigInt(o[1].lane * eb)) & ((1n << BigInt(eb)) - 1n) : this.rget(o[1]) & ((1n << BigInt(eb)) - 1n);
        setV(d, join(new Array(n).fill(e), eb)); return;
      }
      case 'mov': {
        if (d.lane !== undefined) {   // ins element
          const eb = elBits(d), em = (1n << BigInt(eb)) - 1n;
          const e = (this.Vr[o[1].i] >> BigInt(o[1].lane * eb)) & em;
          const sh = BigInt(d.lane * eb);
          this.Vr[d.i] = (this.Vr[d.i] & ~(em << sh) & M128) | (e << sh);
          return;
        }
        setV(d, this.Vr[o[1].i]); return;
      }
      case 'cnt': { const n = regBytes(d); setV(d, join(lanes(this.Vr[o[1].i], 8, n).map((b) => BigInt(popcount(b))), 8)); return; }
      case 'addv': { const n = regBytes(o[1]); setV(d, BigInt(lanes(this.Vr[o[1].i], 8, n).reduce((a, b) => a + Number(b), 0) & 0xff)); return; }
      case 'fadd': {
        const eb = elBits(d), n = regBytes(d) * 8 / eb, F = eb === 32 ? FMT.s : FMT.d;
        const a = lanes(this.Vr[o[1].i], eb, n), b = lanes(this.Vr[o[2].i], eb, n);
        setV(d, join(a.map((x, i) => {
          const nan = procNaNs(F, x, b[i]);
          if (nan !== null) return nan;
          let y = F.toF(x) + F.toF(b[i]);
          if (Number.isNaN(y)) return F.defNaN;
          if (eb === 32) y = Math.fround(y);
          return F.toB(y);
        }), eb));
        return;
      }
    }
    throw new Unsupported(ins, 'no simd rule');
  }
}
