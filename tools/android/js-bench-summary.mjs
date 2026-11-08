#!/usr/bin/env node
// Summarize JSBENCH lines from tools/android/js-bench-android.sh: median over
// process runs of each run's per-workload median (ms), plus VmHWM peak.
//   node tools/android/js-bench-summary.mjs build/jsbench-android/<serial>.log
import fs from 'node:fs';

function median(xs) {
  if (!xs || !xs.length) throw new Error('no median for empty data');
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

// printf-style '%<w>.2f' with Python's round-half-even on exact ties.
function f2(x, w) {
  let t = x.toFixed(2);
  const exact = Math.abs(x).toFixed(30);
  const m = /^(\d+)\.(\d\d)50*$/.exec(exact);
  if (m) {
    let cents = BigInt(m[1] + m[2]);
    if (cents % 2n) cents += 1n;
    const s = cents.toString().padStart(3, '0');
    t = (x < 0 ? '-' : '') + s.slice(0, -2) + '.' + s.slice(-2);
  }
  return t.padStart(w);
}
const d = (x, w) => String(Math.trunc(x)).padStart(w);
const pad = (s, w) => String(s).padStart(w);
const ljust = (s, w) => String(s).padEnd(w);

const group = () => new Map();
const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
const med = group(), peak = group(), jit = group(), over = group();
const key = (l, w) => l + '\0' + w;

for (const line of fs.readFileSync(process.argv[2], 'utf8').split('\n')) {
  const f = line.trim().split('|');
  if (f[0] !== 'JSBENCH') continue;
  const label = f[1], wl = f[3];
  const kv = {};
  for (const x of f.slice(4)) {
    const i = x.indexOf('=');
    if (i >= 0) kv[x.slice(0, i)] = x.slice(i + 1);
  }
  push(med, key(label, wl), Number(kv.median));
  if (wl === 'gc_full') {
    push(peak, label, parseInt(kv.process_peak_kb, 10));
    push(jit, label, parseInt(kv.jit_exec_kb, 10));
    push(over, label, parseInt(kv.process_peak_over_start_kb, 10));
  }
}
const order = ['jsc-jit', 'jsc-nodfg', 'jsc-nojit', 'qjs-O2', 'qjs-Os'];
const rank = (l) => (order.includes(l) ? order.indexOf(l) : 99);
const labels = [...new Set([...med.keys()].map((k) => k.split('\0')[0]))]
  .sort((a, b) => rank(a) - rank(b));
const wls = ['cold_boot', 'render_2000_calls', 'json_200kb_roundtrip', 'compute_mix', 'jit_probe_loop2M'];
const out = [];
out.push(ljust('median ms', 22) + labels.map((l) => pad(l, 11)).join(''));
for (const w of wls) out.push(ljust(w, 22) + labels.map((l) => f2(median(med.get(key(l, w))), 11)).join(''));
out.push(ljust('peak VmHWM KB', 22) + labels.map((l) => d(median(peak.get(l)), 11)).join(''));
out.push(ljust('peak over start KB', 22) + labels.map((l) => d(median(over.get(l)), 11)).join(''));
out.push(ljust('anon exec map KB', 22) + labels.map((l) => d(median(jit.get(l)), 11)).join(''));
out.push('runs per config: ' + labels.map((l) => `${l}=${(peak.get(l) || []).length}`).join(' '));
console.log(out.join('\n'));
