// Name the shared stubs of a Bun AOT image that has no map file (format v5 images
// ship none) by matching their code against images we compiled ourselves with
// the public canary, whose map files name every stub entry.
//
//   node stubmatch.mjs refs OUT.json REF1 [REF2 ...]   named stub signatures of v6 images (REF + REF.map)
//   node stubmatch.mjs match BIN REFS.json OUT.map [--min exact|high|low]
//                                                    name the entries of BIN; write a T-record map
//                                                    (bunmap.mjs format) raise.mjs reads with --map
//   node stubmatch.mjs check BIN REFS.json [KEYREF]  precision: BIN mapped (not in REFS) -> its map is the
//                                                    truth; BIN unmapped -> its keyed stubs, named by the
//                                                    stub with the same key in KEYREF (a mapped image)
//   node stubmatch.mjs entries BIN                   entry points + static call counts (counts only)
//
// Confidence: exact = exact hash; high = shape / body hash, or fuzzy Jaccard >= 0.8 with a 0.1 margin
// over the next family; low = fuzzy >= 0.5, or a runtime-table slot thunk named by its slot alone.
// A name is the most specific one all candidates share: name, variant (#N and "with arguments"
// dropped: what raise.mjs rules key on), or family.
//
// Generic: nothing from any particular program is stored here. A signature is
// the instruction sequence a stub entry runs (followed through unconditional
// jumps into shared bodies, up to a fixed length), at two levels of masking:
//   exact  registers, immediates and field offsets kept; code addresses masked
//   shape  immediates and displacements masked too (they move when layouts change)
// plus a 3-gram set of the shape tokens for fuzzy matching. Matching runs
// exact -> shape -> unique fuzzy (Jaccard), then propagates names through
// thunks: an unnamed entry that jumps into a named body takes the body's family.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { Image } from './aotimage.mjs';
import { decode } from './arm64-decode.mjs';

const MAXI = 64;           // instructions per signature
const CHAIN = 4;           // unconditional jumps followed

const h = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

/** the stub region(s) of an image: [lo, hi) code offsets */
export function stubRegions(img) {
  const st = img.starts(), b = img.stubBlob(), r = [[0, st[0]]];
  if (b.index >= 0) r.push([b.lo, b.hi]);
  return r;
}

/**
 * every stub entry point the compiled functions reach (bl / b into a stub region),
 * with the number of static call sites; Map off -> count
 */
export function entries(img) {
  const regs = stubRegions(img), st = img.starts(), blob = img.stubBlob();
  const inStub = (t) => regs.some(([lo, hi]) => t >= lo && t < hi);
  const out = new Map();
  const n = img.codeSize >>> 2, base = img.codeFile, dv = img.dv;
  for (let f = 0; f < st.length; f++) {
    if (f === blob.index) continue;
    const lo = st[f], hi = img.functionEnd(f);
    for (let a = lo; a < hi; a += 4) {
      const w = dv.getUint32(base + a, true), op = (w & 0xfc000000) >>> 0;
      if (op !== 0x94000000 && op !== 0x14000000) continue;
      const t = a + (((w & 0x3ffffff) << 6) >> 4);
      if (t >= 0 && t < n * 4 && inStub(t)) out.set(t, (out.get(t) || 0) + 1);
    }
  }
  return out;
}

function tok(i, k, walk, mask) {
  const o = i.ops.map((op) => {
    if (op.t === 'reg') return op.r + (op.shift ? op.shift + (mask ? '' : op.amt) : '') + (op.ext ? op.ext : '');
    if (op.t === 'imm') return mask ? 'I' : 'I' + op.v + (op.shift ? '<<' + op.shift : '');
    if (op.t === 'fp') return mask ? 'F' : 'F' + op.v;
    if (op.t === 'mem') return `[${op.base.r}${op.index ? ',' + op.index.r + (op.ext || '') : ''}${mask ? '' : ',' + op.disp}]`;
    if (op.t === 'label') { const j = walk.get(op.v); return j !== undefined ? 'L' + (j - k) : 'X'; }
    if (op.t === 'sys') return op.v;
    return '?';
  });
  return i.mnemonic + ' ' + o.join(',');
}

/** the instructions a stub entry runs: linear, through unconditional jumps (thunk -> body) */
export function walkStub(img, off, limitHi = img.codeSize) {
  const ins = [], jumps = [];
  let a = off, chain = 0;
  const seen = new Set();
  while (ins.length < MAXI && a >= 0 && a < limitHi && !seen.has(a)) {
    seen.add(a);
    const i = decode(img.word(a), a);
    ins.push(i);
    const br = i.sem.br, m = i.mnemonic;
    if (m === 'ret' || m === 'br' || m === 'brk' || m === 'udf' || m === '.unknown') break;
    if (br && br.kind === 'jump') {
      if (chain++ >= CHAIN) break;
      jumps.push(br.target);
      a = br.target; continue;
    }
    a += 4;
  }
  return { ins, jumps };
}

/** signature of the entry at off */
export function signature(img, off) {
  const { ins, jumps } = walkStub(img, off);
  const walk = new Map(ins.map((i, k) => [i.addr, k]));
  const exact = ins.map((i, k) => tok(i, k, walk, false));
  const shape = ins.map((i, k) => tok(i, k, walk, true));
  // the immediate of the first `mov w9/x9,#imm` (site id / runtime-table slot)
  let w9 = null;
  for (const i of ins.slice(0, 4)) if ((i.mnemonic === 'mov' || i.mnemonic === 'movz') && i.ops[0].i === 9 && i.ops[1].t === 'imm') { w9 = Number(i.ops[1].v); break; }
  // the shared body: where the first jump goes (thunks), else the entry itself
  return { off, n: ins.length, exact: h(exact.join(';')), shape: h(shape.join(';')),
    // the same three without the thunk's leading `mov w9,#imm` (per-site thunks share a body)
    bodyShape: h(shape.filter((t, k) => !(k < 2 && /^mov(z)? [wx]9,I/.test(t))).join(';')),
    grams: grams(shape), w9, body: jumps.length ? jumps[0] : off, ends: ins.length ? ins[ins.length - 1].mnemonic : '' };
}

function grams(t) {
  const s = new Set();
  for (let k = 0; k + 2 < t.length; k++) s.add(h(t[k] + '|' + t[k + 1] + '|' + t[k + 2]).slice(0, 8));
  if (t.length < 3) s.add(h(t.join('|')).slice(0, 8));
  return [...s];
}

/** the family part of a map name: `GetById with arguments` -> GetById, `ThrowAtSite#3` -> ThrowAtSite */
/** `PutSlotOrAdd.InCell.n0#12 with arguments` -> `PutSlotOrAdd.InCell.n0#N` (what a raise rule keys on) */
export const variant = (name) => name.replace(/ with arguments$/, '').replace(/#\d+/, '#N');
export const family = (name) => name.replace(/ with arguments$/, '').replace(/ to operationAOT\w+$/, '').replace(/#(\d+|N)$/, '').split('.')[0];

// ------------------------------------------------------------------ refs
function refSigs(file) {
  const img = Image.open(file);
  if (!img.map) throw new Error(file + ': no map file');
  const out = [];
  for (const [off, t] of img.map.targets) {
    const full = t.name + (t.operation ? ' to operationAOT' + t.operation : '') + (t.withArguments ? ' with arguments' : '');
    const s = signature(img, off);
    delete s.off; delete s.body;
    out.push({ name: full, ...s });
  }
  return out;
}

// ------------------------------------------------------------------ match
export function matchImage(img, refs, extra = []) {
  const idx = (k) => { const m = new Map(); for (const r of refs) { if (!m.has(r[k])) m.set(r[k], new Set()); m.get(r[k]).add(r.name); } return m; };
  const byExact = idx('exact'), byShape = idx('shape'), byBody = idx('bodyShape');
  // slot thunks: runtime-table slot -> operation (names "... to operationAOTX" whose w9 is the slot*8)
  const slotOp = new Map();
  for (const r of refs) if (/ to operationAOT/.test(r.name) && r.w9 !== null) { if (!slotOp.has(r.w9)) slotOp.set(r.w9, new Set()); slotOp.get(r.w9).add(r.name); }
  // fuzzy index: gram -> ref names (distinct shapes only)
  const shapes = new Map();
  for (const r of refs) if (!shapes.has(r.shape)) shapes.set(r.shape, r);
  const gidx = new Map();
  for (const r of shapes.values()) for (const g of r.grams) { if (!gidx.has(g)) gidx.set(g, []); gidx.get(g).push(r); }

  const ents = entries(img);
  for (const o of extra) if (!ents.has(o)) ents.set(o, 0);
  const res = new Map();   // off -> {name, conf, how, calls}
  const sigs = new Map();
  for (const [off] of ents) sigs.set(off, signature(img, off));
  for (const [off, calls] of ents) {
    const s = sigs.get(off);
    let r = null;
    // the most specific name every candidate agrees on: full name, variant (no #N / with arguments), family
    const tryset = (set, how, conf) => {
      if (r || !set || !set.size) return;
      const names = [...set], vs = new Set(names.map(variant)), fs_ = new Set(names.map(family));
      if (vs.size === 1) r = { name: [...vs][0], level: set.size === 1 ? 'name' : 'variant', conf, how };
      else if (fs_.size === 1) r = { name: [...fs_][0], level: 'family', conf, how };
      if (r) r.fam = family(r.name);
    };
    tryset(byExact.get(s.exact), 'exact', 'exact');
    tryset(byShape.get(s.shape), 'shape', 'high');
    tryset(byBody.get(s.bodyShape), 'body', 'high');
    if (!r && s.w9 !== null && slotOp.has(s.w9) && s.n <= 3) tryset(slotOp.get(s.w9), 'slot', 'low');
    // a CallOperation thunk named only by its family (the operations share one body): the operation is
    // the runtime-table slot its `mov w9,#slot` picks, when the slot's names are of the same family
    if (r && r.level === 'family' && /^CallOperation/.test(r.fam) && s.w9 !== null && slotOp.has(s.w9)) {
      const prev = r, cands = new Set([...slotOp.get(s.w9)].filter((nm) => family(nm) === prev.fam));
      r = null; tryset(cands, 'slot', 'low');
      if (!r || r.level === 'family') r = prev;
    }
    if (!r) {   // fuzzy: best Jaccard over shared 3-grams; the variant (else family) must beat the runner-up
      const cnt = new Map();
      for (const g of s.grams) for (const ref of gidx.get(g) || []) cnt.set(ref, (cnt.get(ref) || 0) + 1);
      const scored = [...cnt].map(([ref, c]) => ({ ref, j: c / (s.grams.length + ref.grams.length - c) })).sort((a, b) => b.j - a.j);
      if (scored.length) {
        const best = scored[0], bv = variant(best.ref.name), bf = family(best.ref.name);
        const ov = scored.find((x) => variant(x.ref.name) !== bv), of = scored.find((x) => family(x.ref.name) !== bf);
        const conf = (o, hi, lo) => (best.j >= 0.8 && (!o || o.j < best.j - hi) ? 'high' : best.j >= 0.5 && (!o || o.j < best.j - lo) ? 'low' : null);
        const cv = conf(ov, 0.1, 0.05), cf = conf(of, 0.1, 0.05);
        if (cv && cf) r = { name: bv, fam: bf, level: 'variant', conf: cv, how: 'fuzzy' };
        else if (cf) r = { name: bf, fam: bf, level: 'family', conf: cf, how: 'fuzzy' };
      }
    }
    res.set(off, { ...(r || { name: null, fam: null, level: null, conf: 'none', how: 'none' }), calls, body: s.body, n: s.n, w9: s.w9 });
  }
  // propagate: a thunk whose body entry got a name inherits the body's family
  for (let pass = 0; pass < 3; pass++) {
    for (const [off, e] of res) {
      if (e.name || e.body === off) continue;
      const b = res.get(e.body);
      if (b && b.fam) Object.assign(e, { name: b.fam, fam: b.fam, level: 'family', conf: b.conf === 'exact' ? 'high' : 'low', how: 'propagated' });
    }
  }
  return res;
}

export function summary(res) {
  const by = {}, calls = {};
  let N = 0, C = 0;
  for (const e of res.values()) { by[e.conf] = (by[e.conf] || 0) + 1; calls[e.conf] = (calls[e.conf] || 0) + e.calls; N++; C += e.calls; }
  const pct = (o, t) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, +(100 * v / t).toFixed(1)]));
  const how = {}, lv = {}, lvCalls = {};
  for (const e of res.values()) {
    how[e.how] = (how[e.how] || 0) + 1;
    const k = e.conf + ':' + (e.level || '-');
    lv[k] = (lv[k] || 0) + 1; lvCalls[k] = (lvCalls[k] || 0) + e.calls;
  }
  return { entries: N, callSites: C, entriesPct: pct(by, N), callsPct: pct(calls, C), levelPct: pct(lv, N), levelCallsPct: pct(lvCalls, C), how };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === 'refs') {
    const all = [];
    for (const f of a.slice(1)) { const s = refSigs(f); console.error(f, s.length); all.push(...s); }
    // keep one record per (name, exact)
    const seen = new Set(), out = all.filter((r) => { const k = r.name + '\t' + r.exact; if (seen.has(k)) return false; seen.add(k); return true; });
    fs.writeFileSync(a[0], JSON.stringify(out));
    console.error('wrote', out.length, 'signatures,', new Set(out.map((r) => r.name)).size, 'names');
  } else if (cmd === 'match') {
    const img = Image.open(a[0], a[0] + '.no-map');
    const res = matchImage(img, JSON.parse(fs.readFileSync(a[1], 'utf8')));
    const lines = [];
    const min = a.includes('--min') ? a[a.indexOf('--min') + 1] : 'low', rank = { exact: 3, high: 2, low: 1, none: 0 };
    for (const [off, e] of [...res].sort((x, y) => x[0] - y[0])) if (e.name && rank[e.conf] >= rank[min]) lines.push(`T\t${off}\t${e.name}`);
    fs.writeFileSync(a[2], lines.join('\n') + '\n');
    console.log(JSON.stringify(summary(res)));
  } else if (cmd === 'check') {
    // precision against ground truth: a mapped image (its map names every entry; REFS must not
    // include it), or the keyed stubs of any image (StubAddresses keys carry the family)
    const img = Image.open(a[0]);
    const truth = new Map();
    if (img.map) for (const [off, t] of img.map.targets) truth.set(off, t.name + (t.operation ? ' to operationAOT' + t.operation : '') + (t.withArguments ? ' with arguments' : ''));
    else {
      // keyed stubs: the name a mapped image (KEYREF, same stub key) gives the stub with the same key;
      // the descriptor's family table is not trusted for this (it is off for a few families)
      const kr = a[2] ? Image.open(a[2]) : null, byKey = new Map();
      const key = (s) => `${s.familyIndex}/${s.form}/${s.imm}/${s.count}`;
      if (kr) for (const s of kr.stubs()) { const t = kr.map.target(s.off); if (t) byKey.set(key(s), t.name + (t.operation ? ' to operationAOT' + t.operation : '') + (t.withArguments ? ' with arguments' : '')); }
      for (const s of img.stubs()) truth.set(s.off, kr ? byKey.get(key(s)) : s.family);
      for (const [o, t] of truth) if (t === undefined) truth.delete(o);
    }
    const res = matchImage(img, JSON.parse(fs.readFileSync(a[1], 'utf8')), img.map ? [] : [...truth.keys()]);
    const tally = {}, confusion = new Map();
    for (const [off, e] of res) {
      const t = truth.get(off);
      if (t === undefined) continue;
      const k = e.conf, r = tally[k] || (tally[k] = { n: 0, calls: 0, name: 0, variant: 0, variantCalls: 0, fam: 0, famCalls: 0 });
      r.n++; r.calls += e.calls;
      if (e.name === t) r.name++;
      if (e.level !== 'family' && e.name && variant(e.name) === variant(t)) { r.variant++; r.variantCalls += e.calls; }
      if (e.fam && e.fam === family(t)) { r.fam++; r.famCalls += e.calls; }
      else if (process.env.STUBMATCH_CONFUSION) { const k2 = `${k}\t${family(t)}\t${e.fam}`; confusion.set(k2, (confusion.get(k2) || 0) + 1); }
    }
    if (confusion.size) console.error([...confusion].sort((x, y) => y[1] - x[1]).slice(0, 40).map(([k, v]) => v + '\t' + k).join('\n'));
    console.log(JSON.stringify({ entries: res.size, withTruth: [...res.keys()].filter((o) => truth.has(o)).length, tally }));
  } else if (cmd === 'entries') {
    const img = Image.open(a[0], a[0] + '.no-map');
    const e = entries(img);
    let c = 0; for (const v of e.values()) c += v;
    console.log(JSON.stringify({ entries: e.size, callSites: c, regions: stubRegions(img) }));
  } else {
    console.error('usage: stubmatch.mjs refs OUT.json REF... | match BIN REFS.json OUT.map | entries BIN');
    process.exit(2);
  }
}
