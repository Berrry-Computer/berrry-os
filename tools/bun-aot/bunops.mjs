// Bun AOT function analysis: decode, CFG, idiom classes and pseudo-ops.
//
//   node bunops.mjs BIN CALLED.json TRACE_PREFIX     idiom table + coverage curve
//
// CALLED.json is tracestats.mjs --json output ({called: [function index]});
// TRACE_PREFIX.tbs gives dynamic weights. Every instruction of every called
// function is put in exactly one idiom class (first rule that matches), and
// runs of instructions are grouped into Bun pseudo-ops (CallStub, ShapeGuard,
// TagCheck, BoxDouble, LoadStatic, LoopPoll, Throw, ...) that keep the raw
// instruction range they came from. Aggregates only; nothing program-specific
// is stored here. Register roles and tag constants come from the image's
// descriptor (bun-<version>-v<format>.json).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { decode, format } from './arm64-decode.mjs';
import { Image } from './aotimage.mjs';

const COND = new Set(['b.eq', 'b.ne', 'b.hs', 'b.lo', 'b.mi', 'b.pl', 'b.vs', 'b.vc', 'b.hi', 'b.ls', 'b.ge', 'b.lt', 'b.gt', 'b.le', 'b.cs', 'b.cc', 'b.al', 'b.nv']);
export const CBR = new Set([...COND, 'cbz', 'cbnz', 'tbz', 'tbnz']);
const LOADS = new Set(['ldr', 'ldur', 'ldp', 'ldrb', 'ldrh', 'ldurb', 'ldurh', 'ldrsw', 'ldursw', 'ldrsb', 'ldrsh', 'ldursb', 'ldursh', 'ldpsw', 'ldnp']);
const STORES = new Set(['str', 'stur', 'stp', 'strb', 'strh', 'sturb', 'sturh', 'stnp']);
const ATOMIC = new Set(['ldar', 'ldarb', 'ldarh', 'stlr', 'stlrb', 'stlrh', 'ldaxr', 'stlxr', 'ldxr', 'stxr', 'dmb', 'dsb', 'isb',
  'casal', 'cas', 'casa', 'casl', 'ldadd', 'ldaddal', 'swp', 'swpal', 'ldset', 'ldclr', 'ldapr', 'ldaprb']);
const ALU = new Set(['mov', 'movz', 'movk', 'movn', 'add', 'adds', 'sub', 'subs', 'and', 'ands', 'orr', 'orn', 'eor', 'eon', 'bic',
  'bics', 'lsl', 'lsr', 'asr', 'ror', 'neg', 'negs', 'mvn', 'mul', 'madd', 'msub', 'mneg', 'smull', 'umull',
  'smulh', 'umulh', 'smaddl', 'umaddl', 'sdiv', 'udiv', 'sxtw', 'sxtb', 'sxth', 'uxtb', 'uxth', 'ubfx', 'sbfx',
  'ubfiz', 'sbfiz', 'bfi', 'bfxil', 'extr', 'clz', 'cls', 'rbit', 'rev', 'rev16', 'rev32', 'adc', 'adcs', 'sbc',
  'ngc', 'cnt']);
const CMP = new Set(['cmp', 'cmn', 'tst', 'ccmp', 'ccmn']);
const CSEL = new Set(['csel', 'csinc', 'csinv', 'csneg', 'cset', 'csetm', 'cinc', 'cinv', 'cneg']);
const NOVEC = new Set(['fadd', 'fsub', 'fmul', 'fdiv', 'fmov', 'fcmp', 'fcmpe', 'fcvtzs', 'fcvtzu', 'fcvtns', 'fcvtms', 'fcvtps',
  'fcvtas', 'scvtf', 'ucvtf', 'fabs', 'fneg', 'fsqrt', 'fmadd', 'fmsub', 'fnmul', 'fnmadd', 'fmax', 'fmin',
  'fmaxnm', 'fminnm', 'frintm', 'frintp', 'frintz', 'frinta', 'frintn', 'frintx', 'frinti', 'fcsel', 'fcvt',
  'fccmp', 'fjcvtzs', 'fnmsub']);
const SIMD_PREFIX = ['ld1', 'st1', 'ld2', 'st2', 'ld4', 'st4', 'dup', 'ins', 'umov', 'cmeq', 'addv', 'uminv', 'umaxv', 'tbl', 'ext', 'zip', 'uzp', 'xtn', 'uxtl', 'movi', 'cmhi', 'cmhs', 'bif', 'bit', 'bsl', 'orr', 'and'];

export const EXPLAINED = ['frame', 'stub_call', 'call_args', 'fn_call', 'dead_fast_path', 'shape_guard', 'branch', 'compare',
  'alu64', 'alu32', 'stack_slot', 'nanbox_tag', 'statics', 'const_data', 'select', 'cell_header', 'trap',
  'fp_scalar', 'closure_call', 'call_inner', 'nop', 'atomic_barrier', 'heap_fixed_offset', 'indirect_jump',
  'heap_indexed', 'simd_vector', 'system'];

/** operand text after the mnemonic (Capstone-compatible; used only by text heuristics) */
export function opStr(i) {
  if (i._ops === undefined) {
    const t = format(i);
    const sp = t.indexOf(' ');
    i._ops = sp < 0 ? '' : t.slice(sp + 1);
  }
  return i._ops;
}

export const branchTarget = (i) => {
  for (let k = i.ops.length - 1; k >= 0; k--) {
    const o = i.ops[k];
    if (o.t === 'label') return o.v;
    if (o.t === 'imm' && (i.mnemonic === 'tbz' || i.mnemonic === 'tbnz')) continue;
  }
  return null;
};

const regi = (o) => (o && o.t === 'reg' ? o.i + (o.k === 'sp' || o.k === 'wsp' ? 100 : o.k === 'xzr' || o.k === 'wzr' ? 200 : 'bhsdqv'.includes(o.k) ? 300 : 0) : null);
const isW = (o) => o && o.t === 'reg' && (o.k === 'w' || o.k === 'wsp' || o.k === 'wzr');

/** one function: decoded instructions at code offsets */
export class Fn {
  constructor(img, start, end, opts = {}) {
    this.start = start; this.end = end;
    this.ins = [];
    this.idx = new Map();
    for (let a = start; a < end; a += 4) {
      const i = decode(img.word(a), a);
      // stopAtUnknown: what a linear disassembler that halts on data does (comparison only)
      if (opts.stopAtUnknown && i.mnemonic === '.unknown') break;
      this.idx.set(a, this.ins.length);
      this.ins.push(i);
    }
    this.unknown = this.ins.filter((i) => i.mnemonic === '.unknown').length;
  }
}

const kIsNoreturn = (ins, k, n) => k + 1 < n && (ins[k + 1].mnemonic === 'udf' || ins[k + 1].mnemonic === 'brk');

/**
 * CFG + idiom class per instruction. isStub(target) -> bool, starts: Set of
 * function starts. Returns {cls, meta}; fn.cfg gets lead/bend/succ/block_of/
 * dead/cut/reached/guardIns.
 */
export function classify(fn, starts, isStub) {
  const ins = fn.ins, n = ins.length;
  const names = ins.map((i) => i.mnemonic);
  const cls = new Array(n).fill(null);
  const leaders = new Set([0]);
  ins.forEach((i, k) => {
    const m = i.mnemonic;
    if (CBR.has(m) || ['b', 'br', 'ret', 'udf', 'brk', 'bl', 'blr'].includes(m)) {
      if (k + 1 < n) leaders.add(k + 1);
      const t = m !== 'br' && m !== 'ret' ? branchTarget(i) : null;
      if (t !== null && fn.idx.has(t)) leaders.add(fn.idx.get(t));
    }
  });
  const lead = [...leaders].sort((a, b) => a - b);
  const nb = lead.length;
  const blockOf = new Int32Array(n);
  for (let b = 0; b < nb; b++) for (let k = lead[b], e = b + 1 < nb ? lead[b + 1] : n; k < e; k++) blockOf[k] = b;
  const bend = lead.map((_, b) => (b + 1 < nb ? lead[b + 1] : n) - 1);
  const succ = lead.map(() => []);
  for (let b = 0; b < nb; b++) {
    const i = ins[bend[b]], m = i.mnemonic;
    const t = m !== 'br' && m !== 'ret' ? branchTarget(i) : null;
    const inF = t !== null && fn.idx.has(t);
    if (CBR.has(m)) {
      if (inF) succ[b].push(blockOf[fn.idx.get(t)]);
      if (b + 1 < nb) succ[b].push(b + 1);
    } else if (m === 'b') {
      if (inF) succ[b].push(blockOf[fn.idx.get(t)]);
    } else if (['ret', 'udf', 'brk', 'br'].includes(m)) {
      // none
    } else if (m === 'bl' || m === 'blr') {
      if (t !== null && m === 'bl' && kIsNoreturn(ins, bend[b], n)) { /* noreturn */ } else if (b + 1 < nb) succ[b].push(b + 1);
    } else if (b + 1 < nb) succ[b].push(b + 1);
  }

  function endsInTrap(b, depth = 0) {
    for (let k = lead[b]; k <= bend[b]; k++) {
      if (names[k] === 'udf' || names[k] === 'brk') return true;
      if (names[k] === 'bl' && k + 1 < n && (names[k + 1] === 'udf' || names[k + 1] === 'brk')) return true;
      if (names[k] === 'bl') return false;
    }
    if (depth < 3 && succ[b].length === 1) return endsInTrap(succ[b][0], depth + 1);
    return false;
  }

  // shape guards: ldur/ldr w?, [x, #0xc] then a conditional branch on a derived reg
  const cut = new Set();          // "b,s" guard success edges cut under always-slow-path
  const guardIns = new Set();
  const guardSites = [];          // {k0, kBr, obj, failBlock, proved}
  let guards = 0, proved = 0;
  for (let k = 0; k < n; k++) {
    const i = ins[k];
    if (!['ldur', 'ldr', 'ldursw'].includes(names[k]) || i.ops.length !== 2) continue;
    const mem = i.ops[1];
    if (mem.t !== 'mem' || mem.disp !== 0xc || mem.index) continue;
    const bk = mem.base;
    if (bk.k === 'sp' || bk.i === 29 || bk.i === 26) continue;
    if (!isW(i.ops[0]) && names[k] !== 'ldursw') continue;
    const derived = new Set([regi(i.ops[0])]);
    const chain = [k];
    for (let j = k + 1; j < Math.min(n, k + 10); j++) {
      const ij = ins[j], m = names[j];
      if (CBR.has(m) || CMP.has(m)) {
        if ((m === 'cbz' || m === 'cbnz') && !derived.has(regi(ij.ops[0]))) break;
        chain.push(j);
        if (CBR.has(m)) {
          guards++;
          const b = blockOf[j], t = branchTarget(ij);
          const tb = fn.idx.has(t) ? blockOf[fn.idx.get(t)] : null;
          const ft = b + 1 < nb ? b + 1 : null;
          let sb, fb;
          if (['b.ne', 'cbnz', 'b.hs', 'b.hi', 'b.cs'].includes(m)) { sb = ft; fb = tb; } else { sb = tb; fb = ft; }
          let pr = false;
          if (fb !== null && endsInTrap(fb)) { proved++; pr = true; } else if (sb !== null) cut.add(b + ',' + sb);
          chain.forEach((c) => guardIns.add(c));
          guardSites.push({ k0: k, kBr: j, obj: 'x' + bk.i, failBlock: fb, proved: pr });
          break;
        }
        continue;
      }
      const rr = regsRW(ij);
      if (rr.reads.some((r) => derived.has(r))) {
        chain.push(j);
        rr.writes.forEach((r) => derived.add(r));
        continue;
      }
      if (CBR.has(m) || m === 'b' || m === 'bl' || m === 'ret') break;
    }
  }

  // dead fast paths: blocks unreachable once guard success edges are cut
  const reach = (useCut) => {
    const seen = new Set(), st = [0];
    while (st.length) {
      const b = st.pop();
      if (seen.has(b)) continue;
      seen.add(b);
      for (const s of succ[b]) if (!useCut || !cut.has(b + ',' + s)) st.push(s);
    }
    return seen;
  };
  const live = reach(true), full = reach(false);
  const dead = new Set([...full].filter((b) => !live.has(b)));
  const unreached = nb - full.size;

  for (let b = 0; b < nb; b++) {
    const origin = new Map();
    for (let k = lead[b]; k <= bend[b]; k++) {
      const i = ins[k], m = names[k], ops = i.ops;
      let c = null;
      if (dead.has(b)) c = 'dead_fast_path';
      else if (guardIns.has(k)) c = 'shape_guard';
      else if (m === 'bl') {
        const t = branchTarget(i);
        c = isStub(t) ? 'stub_call' : (starts.has(t) ? 'fn_call' : 'call_inner');
      } else if (m === 'blr') c = 'closure_call';
      else if (m === 'br') c = 'indirect_jump';
      else if (m === 'udf' || m === 'brk' || m === 'hlt') c = 'trap';
      else if (m === 'ret') c = 'frame';
      else if (ATOMIC.has(m)) c = 'atomic_barrier';
      else if (m === 'adrp' || m === 'adr') { origin.set(regi(ops[0]), 'const'); c = 'const_data'; }
      else if (LOADS.has(m) || STORES.has(m)) {
        const mem = ops[ops.length - 1];
        const base = mem.t === 'mem' ? mem.base : null;
        const baseR = base ? regi(base) : null;
        const pairFp = ops.slice(0, -1).some((o) => o.t === 'reg' && (o.k === 'x' || o.k === 'w') && (o.i === 29 || o.i === 30));
        // post-index forms carry the increment as the last operand
        const memo = ops.find((o) => o.t === 'mem');
        const bReg = memo ? memo.base : null;
        const bR = memo ? regi(bReg) : baseR;
        if (bReg && (bReg.k === 'sp' || (bReg.k === 'x' && bReg.i === 29))) {
          c = pairFp || ((m === 'stp' || m === 'ldp') && i.writeback) ? 'frame' : 'stack_slot';
        } else if ((bReg && bReg.k === 'x' && bReg.i === 26) || origin.get(bR) === 'statics') c = 'statics';
        else if (origin.get(bR) === 'const') c = 'const_data';
        else if (memo && memo.index) c = 'heap_indexed';
        else if (LOADS.has(m) && memo && memo.disp >= 0 && memo.disp < 8 && ['ldrb', 'ldurb', 'ldrh', 'ldurh', 'ldur', 'ldr'].includes(m) && opStr(i).startsWith('w')) c = 'cell_header';
        else c = 'heap_fixed_offset';
        if (LOADS.has(m)) for (const o of ops.slice(0, -1)) if (o.t === 'reg') origin.delete(regi(o));
      } else if (CMP.has(m)) {
        const s = opStr(i);
        c = (s.includes('x28') || s.includes('x27') || s.includes('0xfffe') || s.includes('-0x2000000000000')) ? 'nanbox_tag' : 'compare';
      } else if (CBR.has(m) || m === 'b') c = 'branch';
      else if (CSEL.has(m)) c = 'select';
      else if (ALU.has(m)) {
        const s = opStr(i);
        const rd = ops.length ? ops[0] : null;
        if ((rd && rd.t === 'reg' && (rd.k === 'sp' || rd.k === 'wsp' || (rd.k === 'x' && rd.i === 29))) || (m === 'mov' && s.includes('x29'))) c = 'frame';
        else if (s.includes('x27') || s.includes('x28')) c = 'nanbox_tag';
        else if (ops.length > 1 && ops[1].t === 'reg' && ops[1].k === 'x' && ops[1].i === 26) { origin.set(regi(rd), 'statics'); c = 'statics'; }
        else if (ops.length > 1 && origin.get(regi(ops[1])) === 'const' && m === 'add') { origin.set(regi(rd), 'const'); c = 'const_data'; }
        else {
          c = s.startsWith('w') ? 'alu32' : 'alu64';
          if (rd) origin.delete(regi(rd));
        }
      } else if (NOVEC.has(m)) c = (opStr(i).includes('.') || opStr(i).split(',')[0].includes('v')) ? 'simd_vector' : 'fp_scalar';
      else if (opStr(i).includes('.') || SIMD_PREFIX.some((p) => m.startsWith(p))) c = 'simd_vector';
      else if (['nop', 'hint', 'bti', 'paciasp', 'autiasp', 'prfm', 'prfum'].includes(m)) c = 'nop';
      else if (['mrs', 'msr', 'svc', 'yield'].includes(m)) c = 'system';
      else c = 'other:' + m;
      cls[k] = c;
    }
  }

  // stub-call argument setup: movs right before a call
  for (let k = 0; k < n; k++) {
    if (names[k] === 'bl' && cls[k] === 'stub_call') {
      for (let j = k - 1; j > Math.max(-1, k - 4); j--) {
        if ((cls[j] === 'alu64' || cls[j] === 'alu32') && ['mov', 'movk', 'movz', 'movn'].includes(names[j])) cls[j] = 'call_args';
        else break;
      }
    }
    if (names[k] === 'bl' && (cls[k] === 'fn_call' || cls[k] === 'call_inner')) {
      for (let j = k - 1; j > Math.max(-1, k - 8); j--) {
        if ((cls[j] === 'alu64' || cls[j] === 'alu32') && names[j] === 'mov') cls[j] = 'call_args';
        else break;
      }
    }
  }
  fn.cfg = { lead, bend, succ, blockOf, dead, cut, reached: full, guardIns, guardSites };
  return { cls, meta: { guards, proved_shape_guards: proved, dead_blocks: dead.size, blocks: nb, unreached_blocks: unreached } };
}

/** register ids read / written (Capstone regs_access equivalent, flags excluded) */
function regsRW(i) {
  const id = (c) => {
    if (c === 'sp') return 131;
    if (c === 'zr') return 231;
    if (c[0] === 'v') return 300 + +c.slice(1);
    return +c.slice(1);
  };
  return { reads: i.sem.reads.map(id), writes: i.sem.writes.map(id) };
}

// ------------------------------------------------------------ CFG extras
/** predecessors, immediate dominators (Cooper-Harvey-Kennedy), natural loops */
export function cfgExtras(cfg) {
  const nb = cfg.lead.length, succ = cfg.succ;
  const preds = Array.from({ length: nb }, () => []);
  succ.forEach((ss, b) => ss.forEach((s) => preds[s].push(b)));
  // reverse postorder from block 0
  const rpo = [], seen = new Uint8Array(nb);
  const st = [[0, 0]];
  seen[0] = 1;
  while (st.length) {
    const top = st[st.length - 1];
    if (top[1] < succ[top[0]].length) {
      const s = succ[top[0]][top[1]++];
      if (!seen[s]) { seen[s] = 1; st.push([s, 0]); }
    } else { rpo.push(top[0]); st.pop(); }
  }
  rpo.reverse();
  const order = new Int32Array(nb).fill(-1);
  rpo.forEach((b, k) => (order[b] = k));
  const idom = new Int32Array(nb).fill(-1);
  idom[0] = 0;
  const inter = (a, b) => {
    while (a !== b) {
      while (order[a] > order[b]) a = idom[a];
      while (order[b] > order[a]) b = idom[b];
    }
    return a;
  };
  let changed = true;
  while (changed) {
    changed = false;
    for (const b of rpo) {
      if (b === 0) continue;
      let nd = -1;
      for (const p of preds[b]) if (idom[p] >= 0) nd = nd < 0 ? p : inter(p, nd);
      if (nd >= 0 && idom[b] !== nd) { idom[b] = nd; changed = true; }
    }
  }
  const dominates = (a, b) => {
    if (idom[b] < 0) return false;
    for (let x = b; ; x = idom[x]) {
      if (x === a) return true;
      if (x === 0) return a === 0;
    }
  };
  const loops = [];
  for (let b = 0; b < nb; b++) for (const s of succ[b]) if (order[b] >= 0 && dominates(s, b)) {
    const body = new Set([s, b]), wl = [b];
    while (wl.length) { const x = wl.pop(); if (x === s) continue; for (const p of preds[x]) if (!body.has(p)) { body.add(p); wl.push(p); } }
    loops.push({ head: s, latch: b, blocks: [...body].sort((x, y) => x - y) });
  }
  return { preds, idom, rpo, loops, dominates };
}

// --------------------------------------------------------------- pseudo-ops
/**
 * Group a classified function into Bun pseudo-ops. Each op: {op, k0, k1 (raw
 * instruction range, inclusive), args, text}. desc = image descriptor.
 */
export function pseudoOps(fn, cls, img, opts = {}) {
  const ins = fn.ins, n = ins.length, cfg = fn.cfg, desc = img.desc;
  const R = desc.registers, J = desc.jsvalue;
  const numTag = BigInt(J.numberTag), notCell = BigInt(J.notCellMask);
  const regNo = (name) => +name.slice(1);
  const STAT = regNo(R.statics), NT = regNo(R.numberTag), NC = regNo(R.notCellMask), SITE = regNo(R.siteId);
  const resume = opts.resume || new Set();
  const out = [];
  const consts = J.constants;
  const guardAt = new Map(cfg.guardSites.map((g) => [g.k0, g]));
  const jsConst = (v) => consts['0x' + v.toString(16)];
  for (let k = 0; k < n; k++) {
    const i = ins[k], m = i.mnemonic, c = cls[k], ops = i.ops;
    const push = (op, k1, args, text) => { out.push({ op, k0: k, k1, cls: c, args: args || {}, text }); return k1; };
    if (resume.has(i.addr) && cfg.lead.includes(k)) out.push({ op: 'ResumePoint', k0: k, k1: k - 1, args: {}, text: 'ResumePoint (entered from a stub)' });
    if (c === 'dead_fast_path') {
      let e = k; while (e + 1 < n && cls[e + 1] === 'dead_fast_path') e++;
      k = push('FastPath', e, {}, `FastPath (dead under always-slow, ${e - k + 1} insns)`);
      continue;
    }
    if (guardAt.has(k)) {
      const g = guardAt.get(k);
      k = push('ShapeGuard', g.kBr, { obj: g.obj, proved: g.proved }, `ShapeGuard(${g.obj}.shape)${g.proved ? ' [proved: fail traps]' : ' -> slow path'}`);
      continue;
    }
    if (c === 'call_args' || c === 'stub_call' || c === 'fn_call' || c === 'call_inner') {
      // call_args* then bl
      let e = k; while (e < n && cls[e] === 'call_args') e++;
      if (e < n && ins[e].mnemonic === 'bl') {
        let site = null;
        for (let j = k; j < e; j++) if (ins[j].ops[0] && ins[j].ops[0].t === 'reg' && ins[j].ops[0].i === SITE && ins[j].ops[1] && ins[j].ops[1].t === 'imm') site = Number(ins[j].ops[1].v);
        const t = branchTarget(ins[e]);
        const noret = kIsNoreturn(ins, e, n);
        if (cls[e] === 'stub_call') {
          const sk = stubKind(img, t);
          const fam = sk.kind === 'keyed' ? sk.family : sk.kind === 'slot' ? `RuntimeSlot#${sk.slot}` : 'blob+0x' + (t - img.stubBlob().lo).toString(16);
          const id = site !== null ? img.siteIdentifier(site) : null;
          const prop = /ById|ByName|Property/.test(fam) && id !== null ? `, "id#${id}"` : '';
          push(noret ? 'Throw' : 'CallStub', e, { family: fam, site, target: t, noreturn: noret },
            `${noret ? 'Throw/noreturn ' : ''}CallStub<${fam}>(${site !== null ? 'site ' + site : ''}${prop})`);
        } else push('Call', e, { target: t, noreturn: noret }, `Call(fn@0x${t.toString(16)})${noret ? ' noreturn' : ''}`);
        k = e;
        continue;
      }
    }
    if (c === 'nanbox_tag') {
      const s = opStr(i);
      let what = 'TagOp';
      if (m === 'tst' && ops[1].t === 'reg' && ops[1].i === NC) what = 'TagCheck(IsCell)';
      else if (m === 'tst' && ops[1].t === 'reg' && ops[1].i === NT) what = 'TagCheck(IsNumber)';
      else if (m === 'tst' && ops[1].t === 'imm' && BigInt.asUintN(64, ops[1].v) === numTag) what = 'TagCheck(IsNumber)';
      else if (m === 'cmp' && ops[1].t === 'reg' && ops[1].i === NT) what = 'TagCheck(IsInt32)';
      else if ((m === 'sub') && ops[2] && ops[2].t === 'reg' && ops[2].i === NT) what = 'BoxDouble';
      else if ((m === 'add') && ops[2] && ops[2].t === 'reg' && ops[2].i === NT) what = 'UnboxDouble';
      else if (m === 'orr' && ops[2] && ops[2].t === 'reg' && ops[2].i === NT) what = 'BoxInt32';
      else if ((m === 'and' || m === 'bic') && s.includes('x28')) what = 'TagMask(NotCell)';
      push(what.replace(/\(.*/, ''), k, {}, what + ' ' + s);
      continue;
    }
    if (c === 'statics') {
      const mo = ops.find((o) => o.t === 'mem');
      if (mo && mo.base.i === STAT) { push(LOADS.has(m) ? 'LoadStatic' : 'StoreStatic', k, { off: mo.disp }, `${LOADS.has(m) ? 'LoadStatic' : 'StoreStatic'}[x${STAT}+0x${mo.disp.toString(16)}]`); continue; }
    }
    if (LOADS.has(m) && ops[0].t === 'reg' && (ops[0].k === 'xzr' || ops[0].k === 'wzr')) { push('LoopPoll', k, {}, 'LoopPoll/FaultProbe ' + opStr(i)); continue; }
    if (c === 'trap') { push('Trap', k, {}, 'Trap (unreachable)'); continue; }
    if (m === 'cmp' && ops[0].t === 'reg' && ops[0].k === 'sp') { push('StackCheck', k + 1 < n && CBR.has(ins[k + 1].mnemonic) ? k + 1 : k, {}, 'StackCheck(sp vs limit)'); k = out[out.length - 1].k1; continue; }
    if (c === 'frame') {
      let e = k; while (e + 1 < n && cls[e + 1] === 'frame' && ins[e + 1].mnemonic !== 'ret' && m !== 'ret') e++;
      k = push(m === 'ret' ? 'Return' : 'Frame', e, {}, m === 'ret' ? 'Return(x0)' : `Frame (${e - k + 1} insns)`);
      continue;
    }
    if ((m === 'mov' || m === 'movz') && ops[1] && ops[1].t === 'imm' && ops[0].k === 'x') {
      const v = BigInt.asUintN(64, ops[1].v);
      const name = jsConst(v);
      if (name && v !== 0n) { push('JSConst', k, { value: name }, `JSConst(${name})`); continue; }
      if ((v & numTag) === numTag) { push('JSConst', k, { value: 'int32' }, `JSConst(int32 ${Number(BigInt.asIntN(32, v & 0xffffffffn))})`); continue; }
    }
    if (c === 'heap_fixed_offset' || c === 'cell_header') {
      const mo = ops.find((o) => o.t === 'mem');
      push(LOADS.has(m) ? 'LoadField' : 'StoreField', k, { off: mo ? mo.disp : 0 }, `${LOADS.has(m) ? 'LoadField' : 'StoreField'}(${mo ? mo.base.r : '?'}+0x${(mo ? mo.disp : 0).toString(16)})`);
      continue;
    }
    push('Raw', k, {}, null);
  }
  return out;
}

/**
 * What a stub entry point is: a keyed shared stub (family from the descriptor),
 * a runtime-table thunk (`mov w9, #slot*8; b trampoline` -> ldr [[x26], x9]; blr),
 * or an inline stub body in the blob. Memoized per image.
 */
export function stubKind(img, t) {
  if (!img._stubKinds) img._stubKinds = new Map();
  if (img._stubKinds.has(t)) return img._stubKinds.get(t);
  let r = { kind: 'inline' };
  const st = img.stubAt(t), mt = img.map && img.map.target(t);
  if (mt) {
    // a matched (not compiled-with) map can name a slot thunk's operation from a look-alike: the runtime-table slot
    // it ends in (descriptor runtimeSlots) is authoritative (2.1.339: ModuleBuiltinCell thunks matched as RequireModule)
    // only below descriptor runtimeSlotsCheckedBelow: past it the v5 list is off (2.1.339 slot 451 is
    // NewArrayWithIndexingType by its arguments, list index 447)
    // past it, runtimeSlotsShift corrects the list (slotName)
    const rs = img.desc && img.desc.runtimeSlots, sl = rs && /^CallOperation/.test(mt.name) ? slotOfThunk(img, t) : null;
    const op = (sl !== null && slotName(img.desc, sl)) || mt.operation;
    r = { kind: 'keyed', family: mt.name + (op ? '->' + op : ''), map: mt };
  }
  else if (st) r = { kind: 'keyed', family: st.family };
  else {
    // a register-preserving trampoline (v5: saves x0-x15, passes x10, x11, x13, x14 as x1-x4, returns the result
    // in x10) is 18 instructions before its blr; it is told apart by its `mov x1, x10`
    let a = t, slot = null, preserving = false;
    for (let n = 0; n < 24 && a >= 0 && a + 4 <= img.codeSize; n++) {   // targets outside the image: runtime code
      const i = decode(img.word(a), a), m = i.mnemonic;
      if ((m === 'mov' || m === 'movz') && i.ops[0].i === 9 && i.ops[1].t === 'imm') slot = Number(i.ops[1].v);
      if (m === 'mov' && i.ops[0].r === 'x1' && i.ops[1].r === 'x10') preserving = true;
      const br = i.sem.br;
      if (br && br.kind === 'jump') { a = br.target; continue; }
      if (br && (br.kind === 'icall' || br.kind === 'ijump')) { if (slot !== null) r = preserving ? { kind: 'slot', slot: slot >> 3, preserving } : { kind: 'slot', slot: slot >> 3 }; break; }
      if (br) break;
      a += 4;
    }
  }
  img._stubKinds.set(t, r);
  return r;
}

/** a runtime-table slot's operation by the descriptor: runtimeSlots[slot], corrected by runtimeSlotsShift
 *  ({from, by, unknownFrom}: slots >= from are list index slot - by; slots in [unknownFrom, from) are not
 *  known), else null */
export function slotName(desc, slot) {
  const rs = desc && desc.runtimeSlots, sh = desc && desc.runtimeSlotsShift;
  if (!rs) return null;
  if (sh && slot >= sh.from) return rs[slot - sh.by] || null;
  if (sh && slot >= sh.unknownFrom) return null;
  return rs[slot] || null;
}

/** the runtime-table slot a CallOperation thunk ends in: register moves, at most 3 jumps, then
 *  `mov w9, #slot * 8; b trampoline`, else null */
export function slotOfThunk(img, t) {
  let a = t, slot = null;
  for (let n = 0, j = 0; n < 12 && a >= 0 && a + 4 <= img.codeSize; n++) {
    const i = decode(img.word(a), a), m = i.mnemonic, br = i.sem.br;
    if ((m === 'mov' || m === 'movz') && i.ops[0].r === 'w9' && i.ops[1].t === 'imm' && Number(i.ops[1].v) % 8 === 0) slot = Number(i.ops[1].v);
    else if (br && br.kind === 'jump') { if (slot !== null) return slot >> 3; if (++j > 3) return null; a = br.target; continue; }
    // a thunk that reloads arguments from the caller's frame first (2.1.339: the map's bare `CallOperation`,
    // `ldur x3, [x29, #-8]; ldur x4, [x29, #-0x10]; b <mov w9, #NewClass*8>`)
    else if (!(m === 'mov' || m === 'movz' || m === 'movk' || ((m === 'ldur' || m === 'ldr') && i.ops[1] && i.ops[1].t === 'mem' && !i.ops[1].index && !i.writeback && i.ops[1].base && i.ops[1].base.r === 'x29'))) return null;
    a += 4;
  }
  return null;
}

export function stubPredicate(img) {
  return (t) => img.isStub(t);
}

// ------------------------------------------------------------------- CLI
function main() {
  const [binp, calledp, prefix] = process.argv.slice(2);
  const img = Image.open(binp);
  const starts = img.starts();
  const startsSet = new Set(starts);
  const isStub = stubPredicate(img);
  const called = JSON.parse(fs.readFileSync(calledp, 'utf8')).called;
  const dyn = new Map();
  for (const ln of fs.readFileSync(prefix + '.tbs', 'utf8').split('\n')) {
    if (!ln) continue;
    const [o, ni, cnt] = ln.split(/\s+/);
    const off = parseInt(o, 16), c = +cnt;
    for (let k = 0; k < +ni; k++) dyn.set(off + 4 * k, (dyn.get(off + 4 * k) || 0) + c);
  }
  const st = new Map(), dy = new Map(), meta = {}, pops = new Map();
  let unknown = 0;
  for (const f of called) {
    const fn = new Fn(img, starts[f], img.functionEnd(f), { stopAtUnknown: process.argv.includes('--stop-at-unknown') });
    unknown += fn.unknown;
    const { cls, meta: m } = classify(fn, startsSet, isStub);
    for (const [k, v] of Object.entries(m)) meta[k] = (meta[k] || 0) + v;
    fn.ins.forEach((i, k) => {
      st.set(cls[k], (st.get(cls[k]) || 0) + 1);
      dy.set(cls[k], (dy.get(cls[k]) || 0) + (dyn.get(i.addr) || 0));
    });
    if (process.argv.includes('--pseudo')) for (const p of pseudoOps(fn, cls, img)) pops.set(p.op, (pops.get(p.op) || 0) + (p.k1 - p.k0 + 1));
  }
  const sum = (mp) => [...mp.values()].reduce((a, b) => a + b, 0);
  const ts = sum(st), td = sum(dy);
  console.log(`instructions: static ${ts}, dynamic ${td}, undecoded ${unknown}`);
  console.log('meta', JSON.stringify(meta));
  console.log(`${'class'.padEnd(24)} ${'static%'.padStart(8)} ${'dynamic%'.padStart(9)}`);
  for (const [c, v] of [...st.entries()].sort((a, b) => b[1] - a[1])) console.log(`${c.padEnd(24)} ${(100 * v / ts).toFixed(2).padStart(8)} ${(100 * (dy.get(c) || 0) / Math.max(1, td)).toFixed(2).padStart(9)}`);
  console.log('coverage curve (rules added in lifter order):');
  let as = 0, ad = 0;
  for (const c of EXPLAINED) {
    as += st.get(c) || 0; ad += dy.get(c) || 0;
    console.log(`  + ${c.padEnd(22)} ${(100 * as / ts).toFixed(2).padStart(6)}% static ${(100 * ad / Math.max(1, td)).toFixed(2).padStart(6)}% dynamic`);
  }
  if (pops.size) {
    console.log('pseudo-ops (instructions covered):');
    for (const [p, v] of [...pops.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${p.padEnd(14)} ${(100 * v / ts).toFixed(2).padStart(6)}%`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
