// arm64 (A64) decoder for AOT lifting: word -> structured instruction.
//
// Covers the instruction classes compiler-generated integer / FP code uses
// (branches, load/store incl. pairs and register offsets, add/sub/logical in
// immediate, shifted and extended forms, bitfield, conditional select, mul /
// div, scalar FP, the few SIMD forms seen in practice). Anything else decodes
// to {mnemonic: '.unknown'}: callers must count it, never skip it.
//
// Output (no text parsing needed downstream):
//   {addr, word, mnemonic, ops: [...], cc, writeback, sem}
//   op  = {t:'reg', r:'x3', k:'x'|'w'|'sp'|'wsp'|'xzr'|'wzr'|'b'|'h'|'s'|'d'|'q'|'v', i, shift?, ext?, amt?, arr?, lane?}
//       | {t:'imm', v: BigInt, shift?: n}   | {t:'fp', v: number}
//       | {t:'mem', base: regop, index?: regop, disp: n, ext?, amt?, showAmt?}
//       | {t:'label', v: target address}    | {t:'sys', v: 'ishst'}
//   sem = {reads:[canon], writes:[canon], flagsR, flagsW,
//          mem?: {kind:'load'|'store', size, signed, pair, wb:'pre'|'post'|null, fp},
//          br?:  {kind:'cond'|'cbz'|'cbnz'|'tbz'|'tbnz'|'jump'|'call'|'ret'|'ijump'|'icall'|'trap', target?, cond?, bit?}}
//   canon register names: x0..x30, sp, zr, v0..v31 (w regs canonicalize to x).
//
// format(insn) renders Capstone-compatible text (used to validate the decoder).

const COND = ['eq', 'ne', 'hs', 'lo', 'mi', 'pl', 'vs', 'vc', 'hi', 'ls', 'ge', 'lt', 'gt', 'le', 'al', 'nv'];
const BARRIER = { 1: 'oshld', 2: 'oshst', 3: 'osh', 5: 'nshld', 6: 'nshst', 7: 'nsh', 9: 'ishld', 10: 'ishst', 11: 'ish', 13: 'ld', 14: 'st', 15: 'sy' };
const EXT = ['uxtb', 'uxth', 'uxtw', 'uxtx', 'sxtb', 'sxth', 'sxtw', 'sxtx'];
const SHIFT = ['lsl', 'lsr', 'asr', 'ror'];
export const M64 = (1n << 64n) - 1n;

const bits = (w, hi, lo) => (w >>> lo) & ((1 << (hi - lo + 1)) - 1) >>> 0;
const sext = (v, n) => (v << (32 - n)) >> (32 - n);

// register operands. sp=true: index 31 means sp (else zr)
function R(i, sf, sp = false) {
  if (i === 31) return sp ? { t: 'reg', k: sf ? 'sp' : 'wsp', i: 31, r: sf ? 'sp' : 'wsp' } : { t: 'reg', k: sf ? 'xzr' : 'wzr', i: 31, r: sf ? 'xzr' : 'wzr' };
  const k = sf ? 'x' : 'w';
  return { t: 'reg', k, i, r: k + i };
}
const V = (k, i) => ({ t: 'reg', k, i, r: k + i });
const VA = (i, arr) => ({ t: 'reg', k: 'v', i, r: 'v' + i, arr });
const VL = (i, el, lane) => ({ t: 'reg', k: 'v', i, r: 'v' + i, el, lane });
const IMM = (v, shift) => (shift ? { t: 'imm', v: BigInt(v), shift } : { t: 'imm', v: BigInt(v) });
const LBL = (v) => ({ t: 'label', v });

export function canon(op) {
  if (op.k === 'x' || op.k === 'w') return 'x' + op.i;
  if (op.k === 'sp' || op.k === 'wsp') return 'sp';
  if (op.k === 'xzr' || op.k === 'wzr') return 'zr';
  return 'v' + op.i;
}

function decodeBitMask(N, imms, immr, sf) {
  const len = 31 - Math.clz32((N << 6) | (~imms & 0x3f));
  if (len < 1) return null;
  const size = 1 << len;
  const levels = size - 1;
  const S = imms & levels, Rr = immr & levels;
  if (S === levels) return null;
  let welem = (1n << BigInt(S + 1)) - 1n;
  const sz = BigInt(size);
  if (Rr) welem = ((welem >> BigInt(Rr)) | (welem << (sz - BigInt(Rr)))) & ((1n << sz) - 1n);
  let v = 0n;
  const reg = sf ? 64 : 32;
  for (let p = 0; p < reg; p += size) v |= welem << BigInt(p);
  return v;
}

function vfpImm(imm8) {
  const sign = imm8 >> 7, exp = ((imm8 >> 4) & 7), frac = imm8 & 15;
  const e = (exp & 4) ? exp - 8 : exp;              // NOT(b):b:b... -> -3..4 after bias
  const v = (16 + frac) / 16 * Math.pow(2, (exp & 4) ? (exp & 3) - 3 : (exp & 3) + 1);
  void e;
  return sign ? -v : v;
}

function mk(addr, word, mnemonic, ops, extra) {
  return Object.assign({ addr, word, mnemonic, ops, cc: null, writeback: false }, extra || {});
}

export function decode(word, addr = 0) {
  word >>>= 0;
  const ins = decode0(word, addr);
  ins.sem = semantics(ins);
  return ins;
}

function decode0(w, pc) {
  const op0 = bits(w, 28, 25);
  // ---------------------------------------------------------------- udf
  if ((w >>> 16) === 0) return mk(pc, w, 'udf', [IMM(w & 0xffff)]);
  // ------------------------------------------------------- data proc imm
  if ((op0 & 0b1110) === 0b1000) return dpImm(w, pc);
  // ---------------------------------------------- branches / system
  if ((op0 & 0b1110) === 0b1010) return branch(w, pc);
  // ---------------------------------------------------- loads / stores
  if ((op0 & 0b0101) === 0b0100) return ldst(w, pc);
  // ---------------------------------------------------- data proc reg
  if ((op0 & 0b0111) === 0b0101) return dpReg(w, pc);
  // ------------------------------------------------------ fp / simd
  if ((op0 & 0b0111) === 0b0111) return fpSimd(w, pc);
  return mk(pc, w, '.unknown', []);
}

function dpImm(w, pc) {
  const sf = w >>> 31, k = bits(w, 25, 23);
  const rd = w & 31, rn = bits(w, 9, 5);
  if (k <= 1) { // adr / adrp
    const imm = sext((bits(w, 23, 5) << 2) | bits(w, 30, 29), 21);
    if (sf) return mk(pc, w, 'adrp', [R(rd, 1), LBL(Math.floor(pc / 4096) * 4096 + imm * 4096)]);
    return mk(pc, w, 'adr', [R(rd, 1), LBL(pc + imm)]);
  }
  if (k === 2) { // add/sub imm
    const op = bits(w, 30, 30), S = bits(w, 29, 29), sh = bits(w, 22, 22), imm = bits(w, 21, 10);
    const name = (op ? 'sub' : 'add') + (S ? 's' : '');
    const d = S ? R(rd, sf) : R(rd, sf, true), n = R(rn, sf, true);
    if (S && rd === 31) return mk(pc, w, op ? 'cmp' : 'cmn', [n, IMM(imm, sh ? 12 : 0)]);
    if (!op && !S && !sh && imm === 0 && (rd === 31 || rn === 31)) return mk(pc, w, 'mov', [d, n]);
    return mk(pc, w, name, [d, n, IMM(imm, sh ? 12 : 0)]);
  }
  if (k === 4) { // logical imm
    const opc = bits(w, 30, 29), N = bits(w, 22, 22);
    if (!sf && N) return mk(pc, w, '.unknown', []);
    const v = decodeBitMask(N, bits(w, 15, 10), bits(w, 21, 16), sf);
    if (v === null) return mk(pc, w, '.unknown', []);
    const name = ['and', 'orr', 'eor', 'ands'][opc];
    if (opc === 3 && rd === 31) return mk(pc, w, 'tst', [R(rn, sf), IMM(v)], { signedImm: !!sf });
    if (opc === 1 && rn === 31) return mk(pc, w, 'mov', [R(rd, sf, true), IMM(v)], { signedImm: true });
    return mk(pc, w, name, [opc === 3 ? R(rd, sf) : R(rd, sf, true), R(rn, sf), IMM(v)]);
  }
  if (k === 5) { // move wide
    const opc = bits(w, 30, 29), hw = bits(w, 22, 21), imm = bits(w, 20, 5);
    if (opc === 1 || (!sf && hw > 1)) return mk(pc, w, '.unknown', []);
    const sh = hw * 16;
    if (opc === 3) return mk(pc, w, 'movk', [R(rd, sf), IMM(imm, sh)]);
    const width = sf ? 64 : 32;
    if (opc === 2) {
      if (imm === 0 && hw !== 0) return mk(pc, w, 'movz', [R(rd, sf), IMM(imm, sh)]);
      return mk(pc, w, 'mov', [R(rd, sf), IMM(BigInt(imm) << BigInt(sh))], { signedImm: true, immWidth: width });
    }
    // movn
    if ((imm === 0 && hw !== 0) || (!sf && imm === 0xffff)) return mk(pc, w, 'movn', [R(rd, sf), IMM(imm, sh)]);
    const v = ~(BigInt(imm) << BigInt(sh)) & (sf ? M64 : 0xffffffffn);
    return mk(pc, w, 'mov', [R(rd, sf), IMM(v)], { signedImm: true, immWidth: width });
  }
  if (k === 6) return bitfield(w, pc);
  if (k === 7) { // extr
    const rm = bits(w, 20, 16), lsb = bits(w, 15, 10);
    if (bits(w, 22, 22) !== sf || bits(w, 30, 29) !== 0 || bits(w, 21, 21) || (!sf && lsb >= 32)) return mk(pc, w, '.unknown', []);   // reserved
    if (rn === rm) return mk(pc, w, 'ror', [R(rd, sf), R(rn, sf), IMM(lsb)]);
    return mk(pc, w, 'extr', [R(rd, sf), R(rn, sf), R(rm, sf), IMM(lsb)]);
  }
  return mk(pc, w, '.unknown', []);
}

function movWideOK(v, sf) {
  // orr-immediate is shown as mov only when movz/movn cannot make the value
  const width = sf ? 64 : 32, mask = sf ? M64 : 0xffffffffn;
  for (let s = 0; s < width; s += 16) {
    const m = 0xffffn << BigInt(s);
    if ((v & ~m & mask) === 0n) return true;
    if ((~v & ~m & mask) === 0n) return true;
  }
  return false;
}

function bitfield(w, pc) {
  const sf = w >>> 31, opc = bits(w, 30, 29), N = bits(w, 22, 22);
  const immr = bits(w, 21, 16), imms = bits(w, 15, 10), rd = w & 31, rn = bits(w, 9, 5);
  const top = sf ? 63 : 31, d = R(rd, sf), n = R(rn, sf);
  if (N !== sf || opc === 3 || (!sf && (immr >= 32 || imms >= 32))) return mk(pc, w, '.unknown', []);   // reserved
  if (opc === 0) { // sbfm
    if (imms === top) return mk(pc, w, 'asr', [d, n, IMM(immr)]);
    if (immr === 0 && imms === 7) return mk(pc, w, 'sxtb', [d, R(rn, 0)]);
    if (immr === 0 && imms === 15) return mk(pc, w, 'sxth', [d, R(rn, 0)]);
    if (immr === 0 && imms === 31 && sf) return mk(pc, w, 'sxtw', [d, R(rn, 0)]);
    if (imms < immr) return mk(pc, w, 'sbfiz', [d, n, IMM(top + 1 - immr), IMM(imms + 1)]);
    return mk(pc, w, 'sbfx', [d, n, IMM(immr), IMM(imms - immr + 1)]);
  }
  if (opc === 2) { // ubfm
    if (imms !== top && imms + 1 === immr) return mk(pc, w, 'lsl', [d, n, IMM(top - imms)]);
    if (imms === top) return mk(pc, w, 'lsr', [d, n, IMM(immr)]);
    if (!sf && immr === 0 && imms === 7) return mk(pc, w, 'uxtb', [d, R(rn, 0)]);
    if (!sf && immr === 0 && imms === 15) return mk(pc, w, 'uxth', [d, R(rn, 0)]);
    if (imms < immr) return mk(pc, w, 'ubfiz', [d, n, IMM(top + 1 - immr), IMM(imms + 1)]);
    return mk(pc, w, 'ubfx', [d, n, IMM(immr), IMM(imms - immr + 1)]);
  }
  // bfm
  if (imms < immr) {
    if (rn === 31) return mk(pc, w, 'bfc', [d, IMM(top + 1 - immr), IMM(imms + 1)]);
    return mk(pc, w, 'bfi', [d, n, IMM(top + 1 - immr), IMM(imms + 1)]);
  }
  return mk(pc, w, 'bfxil', [d, n, IMM(immr), IMM(imms - immr + 1)]);
}

function branch(w, pc) {
  const top6 = w >>> 26;
  if ((top6 & 0x1f) === 0b00101) { // b / bl
    const t = pc + sext(w & 0x3ffffff, 26) * 4;
    return mk(pc, w, top6 >>> 5 ? 'bl' : 'b', [LBL(t)]);
  }
  if ((w >>> 24) === 0x54 && !(w & 0x10)) {
    const c = COND[w & 15];
    return mk(pc, w, 'b.' + c, [LBL(pc + sext(bits(w, 23, 5), 19) * 4)], { cc: c });
  }
  if (bits(w, 30, 25) === 0b011010) {
    const sf = w >>> 31, op = bits(w, 24, 24);
    return mk(pc, w, op ? 'cbnz' : 'cbz', [R(w & 31, sf), LBL(pc + sext(bits(w, 23, 5), 19) * 4)]);
  }
  if (bits(w, 30, 25) === 0b011011) {
    const b5 = w >>> 31, op = bits(w, 24, 24), bit = (b5 << 5) | bits(w, 23, 19);
    return mk(pc, w, op ? 'tbnz' : 'tbz', [R(w & 31, b5), IMM(bit), LBL(pc + sext(bits(w, 18, 5), 14) * 4)]);
  }
  if ((w >>> 25) === 0b1101011 && bits(w, 20, 10) === 0b11111000000 && (w & 31) === 0) {
    const opc = bits(w, 24, 21), rn = bits(w, 9, 5);
    if (opc === 0) return mk(pc, w, 'br', [R(rn, 1)]);
    if (opc === 1) return mk(pc, w, 'blr', [R(rn, 1)]);
    if (opc === 2) return mk(pc, w, 'ret', rn === 30 ? [] : [R(rn, 1)]);
  }
  if (w === 0xd503201f) return mk(pc, w, 'nop', []);
  if (((w & 0xfffff0ff) >>> 0) === 0xd50330bf) return mk(pc, w, 'dmb', [{ t: 'sys', v: BARRIER[bits(w, 11, 8)] || '#' + bits(w, 11, 8) }]);
  if (((w & 0xfffff0ff) >>> 0) === 0xd503309f) return mk(pc, w, 'dsb', [{ t: 'sys', v: BARRIER[bits(w, 11, 8)] || '#' + bits(w, 11, 8) }]);
  if (w === 0xd50330df || ((w & 0xfffff0ff) >>> 0) === 0xd50330df) return mk(pc, w, 'isb', []);
  if (((w & 0xffe0001f) >>> 0) === 0xd4200000) return mk(pc, w, 'brk', [IMM(bits(w, 20, 5))]);
  return mk(pc, w, '.unknown', []);
}

const LDNAME = { // [size][opc] for V=0, register / unsigned forms
  0: ['strb', 'ldrb', 'ldrsb', 'ldrsb'], 1: ['strh', 'ldrh', 'ldrsh', 'ldrsh'], 2: ['str', 'ldr', 'ldrsw', null], 3: ['str', 'ldr', 'prfm', null] };

function ldst(w, pc) {
  const V_ = bits(w, 26, 26), rt = w & 31, rn = bits(w, 9, 5);
  const b2927 = bits(w, 29, 27);
  if (b2927 === 0b011 && bits(w, 25, 24) === 0) { // literal
    const opc = w >>> 30, t = pc + sext(bits(w, 23, 5), 19) * 4;
    let d, name = 'ldr', size;
    if (V_) { d = V(['s', 'd', 'q'][opc], rt); size = [4, 8, 16][opc]; if (opc === 3) return mk(pc, w, '.unknown', []); }
    else if (opc === 3) return mk(pc, w, '.unknown', []);
    else if (opc === 2) { name = 'ldrsw'; d = R(rt, 1); size = 4; }
    else { d = R(rt, opc); size = opc ? 8 : 4; }
    return mk(pc, w, name, [d, LBL(t)], { lit: { size } });
  }
  if (b2927 === 0b101) { // pair
    const opc = w >>> 30, mode = bits(w, 24, 23), L = bits(w, 22, 22), imm7 = sext(bits(w, 21, 15), 7);
    const rt2 = bits(w, 14, 10);
    let k, scale, name = (L ? 'ldp' : 'stp');
    if (V_) { if (opc === 3) return mk(pc, w, '.unknown', []); k = ['s', 'd', 'q'][opc]; scale = [4, 8, 16][opc]; }
    else if (opc === 0) { k = 'w'; scale = 4; }
    else if (opc === 2) { k = 'x'; scale = 8; }
    else if (opc === 1 && L && mode !== 0) { k = 'x'; scale = 4; name = 'ldpsw'; }   // no ldnpsw
    else return mk(pc, w, '.unknown', []);
    if (mode === 0) name = L ? 'ldnp' : 'stnp';
    const rr = (i) => (V_ ? V(k, i) : R(i, k === 'x'));
    const disp = imm7 * scale, base = R(rn, 1, true);
    const ex = { pair: true, esize: scale };
    if (mode === 1) return mk(pc, w, name, [rr(rt), rr(rt2), { t: 'mem', base, disp: 0 }, IMM(disp)], Object.assign(ex, { writeback: true, post: true }));
    if (mode === 3) return mk(pc, w, name, [rr(rt), rr(rt2), { t: 'mem', base, disp }], Object.assign(ex, { writeback: true, pre: true }));
    return mk(pc, w, name, [rr(rt), rr(rt2), { t: 'mem', base, disp }], ex);
  }
  if (b2927 !== 0b111) return mk(pc, w, '.unknown', []);
  const size = w >>> 30, opc = bits(w, 23, 22), base = R(rn, 1, true);
  let name, d, esize, signed = false;
  if (V_) {
    const q = size === 0 && (opc & 2);
    if (!q && (opc & 2)) return mk(pc, w, '.unknown', []);
    const k = q ? 'q' : ['b', 'h', 's', 'd'][size];
    d = V(k, rt); esize = q ? 16 : 1 << size; name = (opc & 1) ? 'ldr' : 'str';
  } else {
    name = LDNAME[size][opc];
    if (!name || name === 'prfm') return mk(pc, w, '.unknown', []);
    esize = 1 << size;
    signed = opc >= 2;
    const xdst = size === 3 || (opc === 2) || name === 'ldrsw';
    d = R(rt, xdst ? 1 : 0);
    if (name === 'ldrsw') d = R(rt, 1);
  }
  const ex = { esize, signed };
  if (bits(w, 25, 24) === 1) { // unsigned offset
    const disp = bits(w, 21, 10) * esize;
    return mk(pc, w, name, [d, { t: 'mem', base, disp }], ex);
  }
  if (bits(w, 25, 24) !== 0) return mk(pc, w, '.unknown', []);
  if (bits(w, 21, 21) === 0) {
    const imm9 = sext(bits(w, 20, 12), 9), m = bits(w, 11, 10);
    if (m === 0) return mk(pc, w, name.replace(/^(ld|st)r/, '$1ur'), [d, { t: 'mem', base, disp: imm9 }], ex);
    if (m === 1) return mk(pc, w, name, [d, { t: 'mem', base, disp: 0 }, IMM(imm9)], Object.assign(ex, { writeback: true, post: true }));
    if (m === 3) return mk(pc, w, name, [d, { t: 'mem', base, disp: imm9 }], Object.assign(ex, { writeback: true, pre: true }));
    return mk(pc, w, '.unknown', []);
  }
  if (bits(w, 11, 10) !== 2) return mk(pc, w, '.unknown', []);
  const option = bits(w, 15, 13), S = bits(w, 12, 12), rm = bits(w, 20, 16);
  if (!(option & 2)) return mk(pc, w, '.unknown', []);
  const index = R(rm, option & 1);
  const amt = S ? Math.log2(esize) : 0;
  const mem = { t: 'mem', base, index, disp: 0, ext: option === 3 ? 'lsl' : EXT[option], amt, showAmt: !!S };
  return mk(pc, w, name, [d, mem], ex);
}

function dpReg(w, pc) {
  const sf = w >>> 31, rd = w & 31, rn = bits(w, 9, 5), rm = bits(w, 20, 16);
  const b2824 = bits(w, 28, 24);
  if (b2824 === 0b01010) { // logical shifted
    const opc = bits(w, 30, 29), N = bits(w, 21, 21), sh = bits(w, 23, 22), imm6 = bits(w, 15, 10);
    if (!sf && imm6 >= 32) return mk(pc, w, '.unknown', []);
    const name = [['and', 'bic'], ['orr', 'orn'], ['eor', 'eon'], ['ands', 'bics']][opc][N];
    const m = Object.assign(R(rm, sf), imm6 ? { shift: SHIFT[sh], amt: imm6 } : {});
    if (name === 'orr' && rn === 31 && !imm6) return mk(pc, w, 'mov', [R(rd, sf), R(rm, sf)]);
    if (name === 'orn' && rn === 31) return mk(pc, w, 'mvn', [R(rd, sf), m]);
    if (name === 'ands' && rd === 31) return mk(pc, w, 'tst', [R(rn, sf), m]);
    return mk(pc, w, name, [R(rd, sf), R(rn, sf), m]);
  }
  if (b2824 === 0b01011) { // add/sub shifted / extended
    const op = bits(w, 30, 30), S = bits(w, 29, 29);
    const name = (op ? 'sub' : 'add') + (S ? 's' : '');
    if (bits(w, 21, 21) === 0) {
      const sh = bits(w, 23, 22), imm6 = bits(w, 15, 10);
      if (sh === 3 || (!sf && imm6 >= 32)) return mk(pc, w, '.unknown', []);
      const m = Object.assign(R(rm, sf), imm6 ? { shift: SHIFT[sh], amt: imm6 } : {});
      if (S && rd === 31) return mk(pc, w, op ? 'cmp' : 'cmn', [R(rn, sf), m]);
      if (op && rn === 31) return mk(pc, w, S ? 'negs' : 'neg', [R(rd, sf), m]);
      return mk(pc, w, name, [R(rd, sf), R(rn, sf), m]);
    }
    if (bits(w, 23, 22) !== 0) return mk(pc, w, '.unknown', []);
    const option = bits(w, 15, 13), imm3 = bits(w, 12, 10);
    if (imm3 > 4) return mk(pc, w, '.unknown', []);
    const m = R(rm, (option & 3) === 3 ? 1 : 0);
    const d = S ? R(rd, sf) : R(rd, sf, true), n = R(rn, sf, true);
    const lslForm = (option === (sf ? 3 : 2)) && (rd === 31 || rn === 31);
    if (lslForm) { if (imm3) Object.assign(m, { shift: 'lsl', amt: imm3 }); if (!sf) m.r = m.r; }
    else Object.assign(m, { ext: EXT[option], amt: imm3 });
    if (lslForm && !sf) Object.assign(m, R(rm, 0), imm3 ? { shift: 'lsl', amt: imm3 } : {});
    if (S && rd === 31) return mk(pc, w, op ? 'cmp' : 'cmn', [n, m]);
    return mk(pc, w, name, [d, n, m]);
  }
  if (bits(w, 28, 21) === 0b11010100) { // cond select
    const op = bits(w, 30, 30), S = bits(w, 29, 29), op2 = bits(w, 11, 10), c = bits(w, 15, 12);
    if (S || op2 > 1) return mk(pc, w, '.unknown', []);
    const name = [['csel', 'csinc'], ['csinv', 'csneg']][op][op2];
    const inv = COND[c ^ 1];
    if (name !== 'csel' && c < 14 && rm === rn) {
      if (rn === 31 && name !== 'csneg') return mk(pc, w, name === 'csinc' ? 'cset' : 'csetm', [R(rd, sf)], { cc: inv });
      if (rn !== 31) return mk(pc, w, { csinc: 'cinc', csinv: 'cinv', csneg: 'cneg' }[name], [R(rd, sf), R(rn, sf)], { cc: inv });
    }
    return mk(pc, w, name, [R(rd, sf), R(rn, sf), R(rm, sf)], { cc: COND[c] });
  }
  if (bits(w, 28, 21) === 0b11010010 && bits(w, 29, 29) && !bits(w, 10, 10) && !bits(w, 4, 4)) { // ccmp/ccmn
    const op = bits(w, 30, 30), c = COND[bits(w, 15, 12)], imm = bits(w, 11, 11);
    const b = imm ? IMM(rm) : R(rm, sf);
    return mk(pc, w, op ? 'ccmp' : 'ccmn', [R(rn, sf), b, IMM(w & 15)], { cc: c });
  }
  if (bits(w, 30, 21) === 0b0011010110) { // 2-source
    const o = bits(w, 15, 10);
    const name = { 2: 'udiv', 3: 'sdiv', 8: 'lsl', 9: 'lsr', 10: 'asr', 11: 'ror' }[o];
    if (!name) return mk(pc, w, '.unknown', []);
    return mk(pc, w, name, [R(rd, sf), R(rn, sf), R(rm, sf)]);
  }
  if (bits(w, 30, 21) === 0b1011010110 && rm === 0) { // 1-source
    const o = bits(w, 15, 10);
    let name = ['rbit', 'rev16', 'rev', 'rev', 'clz', 'cls'][o];
    if (o === 2 && sf) name = 'rev32';
    if (o === 3 && !sf) name = null;
    if (!name) return mk(pc, w, '.unknown', []);
    return mk(pc, w, name, [R(rd, sf), R(rn, sf)]);
  }
  if (b2824 === 0b11011 && bits(w, 30, 29) === 0) { // 3-source
    const op31 = bits(w, 23, 21), o0 = bits(w, 15, 15), ra = bits(w, 14, 10);
    const W = (i) => R(i, 0);
    if (op31 === 0) {
      if (ra === 31) return mk(pc, w, o0 ? 'mneg' : 'mul', [R(rd, sf), R(rn, sf), R(rm, sf)]);
      return mk(pc, w, o0 ? 'msub' : 'madd', [R(rd, sf), R(rn, sf), R(rm, sf), R(ra, sf)]);
    }
    if (!sf) return mk(pc, w, '.unknown', []);
    if (op31 === 2 && !o0) return mk(pc, w, 'smulh', [R(rd, 1), R(rn, 1), R(rm, 1)]);
    if (op31 === 6 && !o0) return mk(pc, w, 'umulh', [R(rd, 1), R(rn, 1), R(rm, 1)]);
    if (op31 === 1 || op31 === 5) {
      const u = op31 === 5;
      if (ra === 31) return mk(pc, w, (u ? 'u' : 's') + (o0 ? 'mnegl' : 'mull'), [R(rd, 1), W(rn), W(rm)]);
      return mk(pc, w, (u ? 'u' : 's') + (o0 ? 'msubl' : 'maddl'), [R(rd, 1), W(rn), W(rm), R(ra, 1)]);
    }
  }
  return mk(pc, w, '.unknown', []);
}

const FTYPE = { 0: 's', 1: 'd' };
function fpSimd(w, pc) {
  const rd = w & 31, rn = bits(w, 9, 5), rm = bits(w, 20, 16);
  if (((w & 0x5f200000) >>> 0) === 0x1e200000 && !bits(w, 29, 29) && !bits(w, 31, 31) || ((w & 0x7f200000) >>> 0) === 0x1e200000 && bits(w, 15, 10) === 0 && true) {
    // scalar FP (and the int<->fp conversions, sf in bit 31)
  }
  const sf = w >>> 31;
  if (bits(w, 30, 24) === 0b0011110 && bits(w, 21, 21)) {
    const type = bits(w, 23, 22), k = FTYPE[type];
    const b1510 = bits(w, 15, 10);
    if (b1510 === 0) { // conversion
      const rmode = bits(w, 20, 19), opcode = bits(w, 18, 16);
      const key = rmode * 8 + opcode;
      if (k && key === 6 && sf === (type === 1 ? 1 : 0)) return mk(pc, w, 'fmov', [R(rd, sf), V(k, rn)]);
      if (k && key === 7 && sf === (type === 1 ? 1 : 0)) return mk(pc, w, 'fmov', [V(k, rd), R(rn, sf)]);
      if (type === 1 && key === 30 && sf === 0) return mk(pc, w, 'fjcvtzs', [R(rd, 0), V('d', rn)]);   // JS ToInt32 (sets Z when exact)
      const cv = { 2: 'scvtf', 3: 'ucvtf' }[key];
      if (k && cv) return mk(pc, w, cv, [V(k, rd), R(rn, sf)]);
      const ci = { 24: 'fcvtzs', 25: 'fcvtzu', 0: 'fcvtns', 1: 'fcvtnu', 8: 'fcvtps', 9: 'fcvtpu', 16: 'fcvtms', 17: 'fcvtmu', 4: 'fcvtas', 5: 'fcvtau' }[key];
      if (k && ci) return mk(pc, w, ci, [R(rd, sf), V(k, rn)]);
      return mk(pc, w, '.unknown', []);
    }
    if (sf || bits(w, 29, 29)) return mk(pc, w, '.unknown', []);
    if ((b1510 & 0x1f) === 0x10) { // 1-source
      const o = bits(w, 20, 15);
      if (o === 4 || o === 5 || o === 7) {
        const to = { 4: 's', 5: 'd', 7: 'h' }[o];
        const from = { 0: 's', 1: 'd', 3: 'h' }[type];
        if (!from || from === to) return mk(pc, w, '.unknown', []);
        return mk(pc, w, 'fcvt', [V(to, rd), V(from, rn)]);
      }
      const name = { 0: 'fmov', 1: 'fabs', 2: 'fneg', 3: 'fsqrt', 8: 'frintn', 9: 'frintp', 10: 'frintm', 11: 'frintz', 12: 'frinta', 14: 'frintx', 15: 'frinti' }[o];
      if (!name || !k) return mk(pc, w, '.unknown', []);
      return mk(pc, w, name, [V(k, rd), V(k, rn)]);
    }
    if ((b1510 & 0xf) === 0x8 && bits(w, 15, 14) === 0) { // compare
      const o2 = w & 31;
      if (!k || (o2 & 7)) return mk(pc, w, '.unknown', []);
      const name = (o2 & 16) ? 'fcmpe' : 'fcmp';
      return mk(pc, w, name, [V(k, rn), (o2 & 8) ? { t: 'fp', v: 0 } : V(k, rm)]);
    }
    if ((b1510 & 0x7) === 0x4 && bits(w, 9, 5) === 0) { // fmov imm
      if (!k) return mk(pc, w, '.unknown', []);
      return mk(pc, w, 'fmov', [V(k, rd), { t: 'fp', v: vfpImm(bits(w, 20, 13)) }]);
    }
    if ((b1510 & 0x3) === 0x2) { // 2-source
      const o = bits(w, 15, 12);
      const name = ['fmul', 'fdiv', 'fadd', 'fsub', 'fmax', 'fmin', 'fmaxnm', 'fminnm', 'fnmul'][o];
      if (!name || !k) return mk(pc, w, '.unknown', []);
      return mk(pc, w, name, [V(k, rd), V(k, rn), V(k, rm)]);
    }
    if ((b1510 & 0x3) === 0x3) { // fcsel
      if (!k) return mk(pc, w, '.unknown', []);
      const c = COND[bits(w, 15, 12)];
      return mk(pc, w, 'fcsel', [V(k, rd), V(k, rn), V(k, rm)], { cc: c });
    }
    return mk(pc, w, '.unknown', []);
  }
  if (bits(w, 31, 24) === 0b00011111) { // fmadd family
    const type = bits(w, 23, 22), k = FTYPE[type], o1 = bits(w, 21, 21), o0 = bits(w, 15, 15), ra = bits(w, 14, 10);
    if (!k) return mk(pc, w, '.unknown', []);
    const name = [['fmadd', 'fmsub'], ['fnmadd', 'fnmsub']][o1][o0];
    return mk(pc, w, name, [V(k, rd), V(k, rn), V(k, rm), V(k, ra)]);
  }
  // ---- the few Advanced SIMD forms seen in compiled code
  const Q = bits(w, 30, 30);
  const arrB = Q ? '16b' : '8b';
  if (((w & 0x9ff80c00) >>> 0) === 0x0f000400 && bits(w, 29, 29) === 0 && bits(w, 15, 12) === 0xe) { // movi 8-bit
    const imm8 = (bits(w, 18, 16) << 5) | bits(w, 9, 5);
    return mk(pc, w, 'movi', [VA(rd, arrB), IMM(imm8)], { simd: true });
  }
  if (((w & 0xbff8fc00) >>> 0) === 0x2f00e400) { // movi 64-bit mask
    const abc = (bits(w, 18, 16) << 5) | bits(w, 9, 5);
    let v = 0n;
    for (let i = 0; i < 8; i++) if (abc & (1 << i)) v |= 0xffn << BigInt(8 * i);
    return mk(pc, w, 'movi', [Q ? VA(rd, '2d') : V('d', rd), IMM(v)], { simd: true });
  }
  if (((w & 0xbfe0fc00) >>> 0) === 0x0e000400 || ((w & 0xbfe0fc00) >>> 0) === 0x0e000c00) { // dup element / general
    const imm5 = bits(w, 20, 16), sz = imm5 & -imm5;
    const el = { 1: 'b', 2: 'h', 4: 's', 8: 'd' }[sz];
    if (!el || (el === 'd' && !Q)) return mk(pc, w, '.unknown', []);
    const arr = { b: Q ? '16b' : '8b', h: Q ? '8h' : '4h', s: Q ? '4s' : '2s', d: '2d' }[el];
    const lane = imm5 >> (Math.log2(sz) + 1);
    if (bits(w, 15, 10) === 1) return mk(pc, w, 'dup', [VA(rd, arr), VL(rn, el, lane)], { simd: true });
    return mk(pc, w, 'dup', [VA(rd, arr), R(rn, el === 'd' ? 1 : 0)], { simd: true });
  }
  if (((w & 0xffe08400) >>> 0) === 0x6e000400) { // ins element
    const imm5 = bits(w, 20, 16), sz = imm5 & -imm5, el = { 1: 'b', 2: 'h', 4: 's', 8: 'd' }[sz];
    if (!el) return mk(pc, w, '.unknown', []);
    const sh = Math.log2(sz);
    return mk(pc, w, 'mov', [VL(rd, el, imm5 >> (sh + 1)), VL(rn, el, bits(w, 14, 11) >> sh)], { simd: true });
  }
  if (((w & 0xbffffc00) >>> 0) === 0x0e205800) return mk(pc, w, 'cnt', [VA(rd, arrB), VA(rn, arrB)], { simd: true });
  if (((w & 0xbffffc00) >>> 0) === 0x0e31b800) return mk(pc, w, 'addv', [V('b', rd), VA(rn, arrB)], { simd: true });
  if (((w & 0xbfe0fc00) >>> 0) === 0x0ea01c00 && rm === rn) return mk(pc, w, 'mov', [VA(rd, arrB), VA(rn, arrB)], { simd: true });
  if (((w & 0xbfa0fc00) >>> 0) === 0x0e20d400) { // fadd vector
    const arr = bits(w, 22, 22) ? (Q ? '2d' : null) : (Q ? '4s' : '2s');
    if (!arr) return mk(pc, w, '.unknown', []);
    return mk(pc, w, 'fadd', [VA(rd, arr), VA(rn, arr), VA(rm, arr)], { simd: true });
  }
  return mk(pc, w, '.unknown', []);
}

// ------------------------------------------------------------- semantics
const FLAG_W = new Set(['fjcvtzs', 'cmp', 'cmn', 'tst', 'adds', 'subs', 'ands', 'bics', 'negs', 'ccmp', 'ccmn', 'fcmp', 'fcmpe']);
const FLAG_R = new Set(['csel', 'csinc', 'csinv', 'csneg', 'cset', 'csetm', 'cinc', 'cinv', 'cneg', 'fcsel', 'ccmp', 'ccmn', 'adc', 'adcs', 'sbc', 'sbcs']);
const NO_DEST = new Set(['cmp', 'cmn', 'tst', 'ccmp', 'ccmn', 'fcmp', 'fcmpe', 'cbz', 'cbnz', 'tbz', 'tbnz', 'br', 'blr', 'ret', 'b', 'bl', 'udf', 'brk', 'nop', 'dmb', 'dsb', 'isb']);

function semantics(ins) {
  const m = ins.mnemonic, ops = ins.ops;
  const reads = new Set(), writes = new Set();
  const regOf = (op) => canon(op);
  const sem = { reads: [], writes: [], flagsR: m.startsWith('b.') || FLAG_R.has(m), flagsW: FLAG_W.has(m) };
  if (m === '.unknown') { sem.unknown = true; return sem; }
  const memi = ops.findIndex((o) => o.t === 'mem');
  const isLd = /^ld/.test(m), isSt = /^st/.test(m);
  if (memi >= 0 || ins.lit) {
    const regs = ops.slice(0, memi >= 0 ? memi : 1).filter((o) => o.t === 'reg');
    const mo = ops[memi];
    if (mo) { reads.add(regOf(mo.base)); if (mo.index) reads.add(regOf(mo.index)); if (ins.writeback) writes.add(regOf(mo.base)); }
    for (const r of regs) (isLd ? writes : reads).add(regOf(r));
    sem.mem = { kind: isLd ? 'load' : 'store', size: ins.pair ? ins.esize : (ins.lit ? ins.lit.size : ins.esize), signed: !!ins.signed || m === 'ldpsw' || m === 'ldrsw',
      pair: !!ins.pair, wb: ins.post ? 'post' : ins.pre ? 'pre' : null, fp: regs.length > 0 && 'bhsdqv'.includes(regs[0].k), literal: ins.lit ? ops[1].v : undefined };
  } else {
    ops.forEach((o, n) => {
      if (o.t !== 'reg') return;
      const dest = n === 0 && !NO_DEST.has(m);
      (dest ? writes : reads).add(regOf(o));
    });
    if (['movk', 'bfi', 'bfxil', 'bfc'].includes(m) || (ins.simd && m === 'mov' && ops[0].lane !== undefined)) reads.add(regOf(ops[0]));
  }
  // branches
  const lbl = ops.find((o) => o.t === 'label');
  if (m === 'b') sem.br = { kind: 'jump', target: lbl.v };
  else if (m === 'bl') { sem.br = { kind: 'call', target: lbl.v }; writes.add('x30'); }
  else if (m.startsWith('b.')) sem.br = { kind: 'cond', target: lbl.v, cond: ins.cc };
  else if (m === 'cbz' || m === 'cbnz') sem.br = { kind: m, target: lbl.v };
  else if (m === 'tbz' || m === 'tbnz') sem.br = { kind: m, target: lbl.v, bit: Number(ops[1].v) };
  else if (m === 'br') sem.br = { kind: 'ijump' };
  else if (m === 'blr') { sem.br = { kind: 'icall' }; writes.add('x30'); }
  else if (m === 'ret') { sem.br = { kind: 'ret' }; reads.add(ops.length ? regOf(ops[0]) : 'x30'); }
  else if (m === 'udf' || m === 'brk') sem.br = { kind: 'trap' };
  reads.delete('zr'); writes.delete('zr');
  sem.reads = [...reads]; sem.writes = [...writes];
  return sem;
}

// ------------------------------------------------------- Capstone-style text
function hexImm(v, signed) {
  v = BigInt(v);
  if (signed && v < 0n) return v < -9n ? '#-0x' + (-v).toString(16) : '#' + v.toString();
  return v > 9n ? '#0x' + v.toString(16) : '#' + v.toString();
}
function sImm(n) { return hexImm(BigInt(n), true); }
const asSigned = (v, w) => (v >= (1n << BigInt(w - 1)) ? v - (1n << BigInt(w)) : v);

function fmtReg(o) {
  let s = o.r;
  if (o.arr) s += '.' + o.arr;
  if (o.lane !== undefined) s += '.' + o.el + '[' + o.lane + ']';
  if (o.shift) s += ', ' + o.shift + ' #' + o.amt;
  else if (o.ext) s += ', ' + o.ext + (o.amt ? ' #' + o.amt : '');
  return s;
}

export function format(ins) {
  const m = ins.mnemonic;
  if (m === '.unknown') return '.unknown';
  const parts = [];
  ins.ops.forEach((o, n) => {
    if (o.t === 'reg') parts.push(fmtReg(o));
    else if (o.t === 'imm') {
      let v = o.v;
      if (ins.signedImm && m !== 'movk') v = asSigned(v, ins.immWidth || (ins.ops[0].k === 'w' || ins.ops[0].k === 'wsp' || ins.ops[0].k === 'wzr' ? 32 : 64));
      if (ins.simd && m === 'movi') { parts.push(hexImm(v, false)); return; }
      parts.push(hexImm(v, true) + (o.shift ? ', lsl #' + o.shift : ''));
    } else if (o.t === 'fp') parts.push(o.v === 0 && (m === 'fcmp' || m === 'fcmpe') ? '#0.0' : '#' + o.v.toFixed(8));
    else if (o.t === 'label') parts.push('#0x' + BigInt.asUintN(64, BigInt(o.v)).toString(16));
    else if (o.t === 'sys') parts.push(o.v);
    else if (o.t === 'mem') {
      let s = '[' + o.base.r;
      if (o.index) s += ', ' + o.index.r + (o.ext === 'lsl' ? (o.showAmt ? ', lsl #' + o.amt : '') : ', ' + o.ext + (o.showAmt ? ' #' + o.amt : ''));
      else if (o.disp) s += ', ' + sImm(o.disp);
      s += ']';
      if (ins.pre) s += '!';
      parts.push(s);
    }
  });
  if (ins.cc && !m.startsWith('b.')) parts.push(ins.cc);
  return parts.length ? m + ' ' + parts.join(', ') : m;
}

export function disasm(bytes, addr, n) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  const cnt = n === undefined ? bytes.byteLength >> 2 : n;
  for (let k = 0; k < cnt; k++) out.push(decode(dv.getUint32(4 * k, true), addr + 4 * k));
  return out;
}
