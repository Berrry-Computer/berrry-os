// aotcalltrace.c output: loader, per-instruction overlay, aggregate stats.
//
//   node trace.mjs BIN TRACE_PREFIX [--json OUT]
//
// Prints only aggregate numbers: functions called, call edges, call counts,
// stub families hit, hot-function distribution, code bytes covered. Function
// identities are indices, never names. --json OUT also writes the called set
// (input for bunops.mjs / liftall.mjs).
//
// Files (see aotcalltrace.c): PREFIX.calls "site target kind count x9",
// PREFIX.tbs "tb_off n_insns count", PREFIX.entries "fid count",
// PREFIX.seq u32 events (fid = entry, 0x80000000|fid = return).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Image } from './aotimage.mjs';

export function loadTrace(prefix) {
  const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
  const calls = lines(prefix + '.calls').map((ln) => {
    const [a, b, k, n, x9] = ln.split(/\s+/);
    return { site: parseInt(a, 16), target: BigInt('0x' + b), kind: k, count: +n, x9: BigInt('0x' + x9) };
  });
  const tbs = lines(prefix + '.tbs').map((ln) => { const [o, ni, c] = ln.split(/\s+/); return [parseInt(o, 16), +ni, +c]; });
  const entries = new Map(lines(prefix + '.entries').map((ln) => { const [a, b] = ln.split(/\s+/); return [+a, +b]; }));
  let seq = new Uint32Array(0);
  if (fs.existsSync(prefix + '.seq')) { const raw = fs.readFileSync(prefix + '.seq'); seq = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2); }
  return { calls, tbs, entries, seq };
}

/** overlay for listings: execution count per instruction offset, call-site counts, re-entry targets */
export class Overlay {
  constructor(tr) {
    this.ins = new Map();
    for (const [o, ni, c] of tr.tbs) for (let k = 0; k < ni; k++) this.ins.set(o + 4 * k, (this.ins.get(o + 4 * k) || 0) + c);
    this.sites = new Map();
    this.into = new Map();
    for (const c of tr.calls) {
      if (c.target >> 63n) continue;
      const t = Number(c.target);
      if (!this.sites.has(c.site)) this.sites.set(c.site, []);
      this.sites.get(c.site).push({ target: t, kind: c.kind, count: c.count, x9: c.x9 });
      this.into.set(t, (this.into.get(t) || 0) + c.count);
    }
  }
  count(off) { return this.ins.get(off) || 0; }
  /** mid-function offsets entered by a call or jump (resume points, handlers) */
  entriesInside(start, end) {
    const out = [];
    for (const [t, c] of this.into) if (t > start && t < end) out.push([t, c]);
    return out.sort((a, b) => a[0] - b[0]);
  }
}

export function traceStats(img, tr) {
  const starts = img.starts(), n = starts.length;
  const ends = (f) => img.functionEnd(f);
  const size = (f) => ends(f) - starts[f];
  const blob = img.stubBlob().index;
  const out = {};
  const called = [...tr.entries.keys()].filter((f) => f !== blob).sort((a, b) => a - b);
  out.functions_called = called.length;
  out.function_entries_total = called.reduce((s, f) => s + tr.entries.get(f), 0);
  out.code_bytes_called = called.reduce((s, f) => s + size(f), 0);
  let all = 0;
  for (let f = 0; f < n; f++) if (f !== blob) all += size(f);
  out.code_bytes_all_functions = all;
  const sz = called.map(size).sort((a, b) => a - b);
  out.called_size_median_p90_p99 = [sz[sz.length >> 1], sz[Math.floor(sz.length * 0.9)], sz[Math.floor(sz.length * 0.99)]];
  const st = { blob: 0, fn: 0 }, dy = { blob: 0, fn: 0 }, seen = new Set();
  for (const [o, ni, c] of tr.tbs) {
    const kind = img.functionAt(o) === blob ? 'blob' : 'fn';
    dy[kind] += ni * c;
    for (let k = 0; k < ni; k++) if (!seen.has(o + 4 * k)) { seen.add(o + 4 * k); st[kind]++; }
  }
  out.executed_insns_distinct = st;
  out.executed_insns_dynamic = dy;
  const edges = new Map(), stubT = new Map(), kinds = new Map(), slots = new Map();
  const add = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
  const { lo, hi } = img.stubBlob();
  for (const c of tr.calls) {
    const src = img.functionAt(c.site), from = src === blob ? 'from blob' : 'from fn';
    if (c.target >> 63n) {
      add(kinds, `${c.kind} ${from} -> runtime`, c.count);
      if (src === blob && c.kind === 'r') add(slots, c.x9.toString(), c.count);
      continue;
    }
    const t = Number(c.target);
    if ((t >= lo && t < hi) || img.stubAt(t)) {
      add(kinds, `${c.kind} ${from} -> stub`, c.count);
      if (src !== blob) add(stubT, t, c.count);
      continue;
    }
    const dst = img.functionAt(t);
    if (starts[dst] === t) {
      if (src !== blob) add(edges, src + ',' + dst, c.count);
      add(kinds, `${c.kind} ${from} -> fn entry`, c.count);
    } else add(kinds, `${c.kind} ${from} -> inside fn`, c.count);
  }
  out.call_kinds = Object.fromEntries([...kinds].sort((a, b) => b[1] - a[1]));
  out.distinct_fn_edges = edges.size;
  out.fn_to_fn_calls = [...edges.values()].reduce((a, b) => a + b, 0);
  out.distinct_stub_entry_points_hit = stubT.size;
  out.stub_calls_from_fns = [...stubT.values()].reduce((a, b) => a + b, 0);
  const sv = [...stubT.values()].sort((a, b) => b - a), tot = sv.reduce((a, b) => a + b, 0);
  const share = (arr, k, t) => Math.round(1000 * arr.slice(0, k).reduce((a, b) => a + b, 0) / t) / 10;
  out.stub_entry_cover = Object.fromEntries([10, 100, 300, 1000].map((k) => [k, share(sv, k, tot)]));
  const fam = new Map();
  for (const t of stubT.keys()) { const s = img.stubAt(t); if (s) add(fam, s.family, 1); }
  out.keyed_stub_families_hit = Object.fromEntries(fam);
  out.runtime_slots_hit_from_blob = slots.size;
  out.runtime_slot_calls = [...slots.values()].reduce((a, b) => a + b, 0);
  const ent = called.map((f) => tr.entries.get(f)).sort((a, b) => b - a), et = ent.reduce((a, b) => a + b, 0);
  out.entries_top_share = Object.fromEntries([10, 100, 1000].map((k) => [k, share(ent, k, et)]));
  out.called_once = ent.filter((c) => c === 1).length;
  let depth = 0, maxd = 0;
  const first = [], seenf = new Set();
  for (const ev of tr.seq) {
    if (ev & 0x80000000) depth = Math.max(0, depth - 1);
    else { depth++; maxd = Math.max(maxd, depth); if (!seenf.has(ev)) { seenf.add(ev); first.push(ev); } }
  }
  out.seq_events = tr.seq.length;
  out.seq_max_depth = maxd;
  out.first_entry_order_len = first.length;
  return { out, called, stubTargets: stubT, slots, first };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const ji = args.indexOf('--json');
  const img = Image.open(args[0]);
  const tr = loadTrace(args[1]);
  const r = traceStats(img, tr);
  console.log(JSON.stringify(r.out, null, 1));
  if (ji >= 0) {
    fs.writeFileSync(args[ji + 1], JSON.stringify({ called: r.called, entries: Object.fromEntries(tr.entries),
      stub_targets: Object.fromEntries(r.stubTargets), first: r.first, slots: Object.fromEntries(r.slots) }));
  }
}
