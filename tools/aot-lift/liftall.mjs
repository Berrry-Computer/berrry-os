// Lift every function in a trace's called set; aggregate numbers only.
//
//   node liftall.mjs BIN TRACE.json [--mode pair|big] [--opt] [--limit N] [--out DIR]
//                    [--cold TRACE_PREFIX]
//
// TRACE.json is `trace.mjs --json` output ('called': function indexes).
// Prints functions lifted / failed, instructions lifted / unimplemented by
// kind, dead fast-path instructions dropped, machine bytes vs JS bytes (raw
// and gzip). --out DIR writes each lifted function (local inspection only).
// --cold: blocks the trace never executed become rt.cold(b) deferrals
// (size of a lift-on-demand scheme).
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { Image } from './aotimage.mjs';
import { liftFunction } from './aotlift.mjs';
import { loadTrace, Overlay } from './trace.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const img = Image.open(args[0]);
const mode = opt('--mode', 'pair'), limit = +opt('--limit', 0), out = opt('--out', null), optimize = args.includes('--opt');
const ov = opt('--cold', null) ? new Overlay(loadTrace(opt('--cold'))) : null;
const cold = ov ? (a) => !ov.count(a) : null;
const starts = img.starts(), ss = new Set(starts), isStub = (t) => img.isStub(t);
const blob = img.stubBlob().index;
let called = JSON.parse(fs.readFileSync(args[1], 'utf8')).called.filter((f) => f !== blob && f < starts.length - 1).sort((a, b) => a - b);
if (limit) called = called.filter((_, i) => i % Math.max(1, Math.floor(called.length / limit)) === 0).slice(0, limit);
const tot = { fns: 0, mbytes: 0, insns: 0, dead: 0, unimpl: 0, fns_clean: 0, cold: 0, js: 0, fail: 0, jsz: 0 };
const unimpl = new Map(), fnUnimpl = new Map();
const inc = (m, k) => m.set(k, (m.get(k) || 0) + 1);
let zbuf = [];
const flush = () => { if (zbuf.length) tot.jsz += zlib.gzipSync(Buffer.from(zbuf.join('')), { level: 6 }).length; zbuf = []; };
const t0 = Date.now();
if (out) fs.mkdirSync(out, { recursive: true });
called.forEach((f, n) => {
  const a = starts[f], b = img.functionEnd(f);
  tot.fns++; tot.mbytes += b - a;
  let src, L;
  try { [src, L] = liftFunction(img, a, b, ss, isStub, mode, { opt: optimize, cold }); } catch (e) { tot.fail++; inc(fnUnimpl, 'crash:' + (e.constructor?.name || 'Error')); return; }
  const st = L.stats;
  tot.insns += st.insns; tot.dead += st.dead_insns; tot.cold += st.cold_insns || 0; tot.unimpl += st.unimpl; tot.fns_clean += st.unimpl === 0 ? 1 : 0; tot.js += src.length;
  for (const u of new Set(L.unimpl.map((u) => u[0] + ':' + u[1]))) inc(fnUnimpl, u);
  for (const u of L.unimpl) inc(unimpl, u[0] + ':' + u[1]);
  zbuf.push(src);
  if (zbuf.length >= 500) flush();
  if (out) fs.writeFileSync(path.join(out, a.toString(16) + '.js'), src);
  if (n % 2000 === 0) process.stderr.write(`.. ${n}/${called.length} ${Math.round((Date.now() - t0) / 1000)}s\n`);
});
flush();
const top = (m) => [...m].sort((x, y) => y[1] - x[1]).slice(0, 25);
const r = { ...tot, mode: mode + (optimize ? '+opt' : ''),
  js_per_mbyte: +(tot.js / Math.max(1, tot.mbytes)).toFixed(2), jsz_per_mbyte: +(tot.jsz / Math.max(1, tot.mbytes)).toFixed(2),
  unimpl_pct: +(100 * tot.unimpl / Math.max(1, tot.insns)).toFixed(3), dead_pct: +(100 * tot.dead / Math.max(1, tot.insns)).toFixed(2),
  seconds: Math.round((Date.now() - t0) / 1000), unimpl_top: top(unimpl), fn_unimpl_top: top(fnUnimpl) };
console.log(JSON.stringify(r, null, 1));
